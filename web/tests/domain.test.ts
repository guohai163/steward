import test from "node:test";
import assert from "node:assert/strict";
import { createSeed } from "../src/seed.ts";
import {
  bucketUsage,
  DEMO_PASSWORD,
  diskUsage,
  grantFor,
  hasPermission,
  migrateBucketGrants,
  validPassword,
} from "../src/domain.ts";
import { service } from "../src/service.ts";

const storage = new Map<string, string>();
Object.defineProperty(globalThis, "localStorage", {
  value: {
    getItem: (key: string) => storage.get(key) ?? null,
    setItem: (key: string, value: string) => storage.set(key, value),
  },
});

test("demo password obeys the actual 32 character login policy", () => {
  assert.equal(DEMO_PASSWORD.length, 32);
  assert.equal(validPassword(DEMO_PASSWORD), true);
  assert.equal(validPassword("a".repeat(32)), false);
  assert.equal(validPassword(DEMO_PASSWORD + "1"), false);
});

test("effective grants merge direct and group grants and respect disabled users", () => {
  const db = createSeed();
  const member = db.users.find((user) => user.id === "member")!;
  assert.deepEqual(grantFor(db, member, "documents"), {
    bucketId: "documents",
    browse: true,
    read: true,
    write: false,
  });
  member.grants = [{ bucketId: "documents", mode: "write" }];
  assert.deepEqual(grantFor(db, member, "documents"), {
    bucketId: "documents",
    browse: true,
    read: true,
    write: true,
  });
  assert.equal(grantFor(db, member, "media").browse, false);
  assert.equal(grantFor(db, member, "media").write, true);
  member.grants = [];
  assert.equal(grantFor(db, member, "documents").write, false);
  member.enabled = false;
  assert.equal(grantFor(db, member, "assets").browse, false);
  assert.equal(hasPermission(db, member, "audit"), false);
});

test("legacy directory grants stay browse-only and downloaded files stay readable", () => {
  const db = createSeed();
  const member = db.users.find((user) => user.id === "member")!;
  db.groups[0].grants = JSON.parse(
    JSON.stringify([
      { bucketId: "documents", browse: true, download: false },
      { bucketId: "assets", browse: true, download: true },
      { bucketId: "media", browse: false, download: false },
    ]),
  );
  migrateBucketGrants(db);
  migrateBucketGrants(db);
  assert.deepEqual(grantFor(db, member, "documents"), {
    bucketId: "documents",
    read: false,
    write: false,
    browse: true,
  });
  assert.deepEqual(grantFor(db, member, "assets"), {
    bucketId: "assets",
    read: true,
    write: false,
    browse: true,
  });
  assert.equal(db.groups[0].grants.length, 2);
});

test("audit role cannot manage buckets, shared disk use is counted once per file", () => {
  const db = createSeed();
  const auditor = db.users.find((user) => user.id === "auditor")!;
  assert.equal(hasPermission(db, auditor, "audit"), true);
  assert.equal(hasPermission(db, auditor, "buckets"), false);
  const disk = db.disks[0];
  const expected =
    disk.otherUsed +
    db.buckets
      .filter((bucket) => bucket.diskId === disk.id)
      .reduce((sum, bucket) => sum + bucketUsage(db, bucket).bytes, 0);
  assert.equal(diskUsage(db, disk.id).used, expected);
  assert.ok(
    bucketUsage(
      db,
      db.buckets.find((bucket) => bucket.id === "backup")!,
    ).bytes /
      db.buckets.find((bucket) => bucket.id === "backup")!.quota >
      0.85,
  );
});

test("mutations serialize, denied downloads stay blocked, failed indexes preserve the snapshot", async () => {
  const db = await service.load();
  await assert.rejects(service.saveBucket("auditor", db.buckets[0]), /权限/);
  const target = { ...db.buckets[0], id: "test", name: "test-bucket" };
  await Promise.all([
    service.saveBucket("admin", target),
    service.saveUser("admin", { ...db.users[2], name: "并发修改用户" }),
  ]);
  let updated = await service.load();
  assert.ok(updated.buckets.some((bucket) => bucket.id === "test"));
  assert.equal(updated.users[2].name, "并发修改用户");
  await assert.rejects(service.download("member", "media-0"), /下载权限/);
  await assert.rejects(service.download("member", "assets-5"), /尚未放行/);
  const before = updated.buckets.find(
    (bucket) => bucket.id === "archive",
  )!.indexedAt;
  await service.startIndex("admin", "archive", "test-job");
  await service.finishIndex("admin", "archive", "test-job", false);
  updated = await service.load();
  assert.equal(
    updated.buckets.find((bucket) => bucket.id === "archive")!.indexedAt,
    before,
  );
  assert.equal(
    updated.buckets.find((bucket) => bucket.id === "archive")!.indexStatus,
    "failed",
  );
  const stored = JSON.parse([...storage.values()][0]);
  assert.equal("password" in stored.users[0], false);
  assert.equal("secretKey" in stored.buckets[0], false);
  assert.equal("apiKey" in stored.models[0], false);
  await service.startIndex("admin", "archive", "old-job");
  await service.reset();
  await service.startIndex("admin", "archive", "new-job");
  await service.finishIndex("admin", "archive", "old-job", true);
  updated = await service.load();
  assert.equal(
    updated.buckets.find((bucket) => bucket.id === "archive")!.indexJobId,
    "new-job",
  );
  assert.equal(
    updated.buckets.find((bucket) => bucket.id === "archive")!.indexStatus,
    "running",
  );
  await service.finishIndex("admin", "archive", "new-job", true);
  updated = await service.download("member", "assets-0");
  assert.equal(updated.audits[0].kind, "文件访问");
  await service.reset();
});

test("delegated managers cannot add read or write beyond their own grants", async () => {
  const db = await service.reset();
  const auditor = db.users.find((user) => user.id === "auditor")!;
  const member = db.users.find((user) => user.id === "member")!;
  const group = db.groups.find((item) => item.id === "auditors")!;
  await service.saveGroup(
    "admin",
    { ...group, permissions: ["users", "groups"] },
    [auditor.id],
  );
  await assert.rejects(
    service.saveUser(auditor.id, {
      ...member,
      grants: [{ bucketId: "documents", mode: "readwrite" }],
    }),
    /超出/,
  );
  await assert.rejects(
    service.saveGroup(
      auditor.id,
      {
        ...group,
        grants: [{ bucketId: "documents", mode: "write" }],
      },
      [auditor.id],
    ),
    /超出/,
  );
  await service.reset();
});
