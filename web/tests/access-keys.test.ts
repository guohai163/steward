import assert from "node:assert/strict";
import test from "node:test";
import { createSeed } from "../src/seed.ts";
import { service, storageKey } from "../src/service.ts";
import {
  evaluateKeyRequest,
  keyStatus,
  normalizeKeyDraft,
  ownKeys,
  ownKeyEvents,
  type KeyDraft,
  type KeyRequest,
  type AccessKey,
} from "../src/access-keys.ts";

const draft: KeyDraft = {
  bucketId: "assets",
  prefix: "images/2026/",
  mode: "write",
  protocol: "post",
  note: "官网图片表单",
  expiresAt: new Date(Date.now() + 86400000).toISOString(),
  policy: { kind: "header", ruleIds: ["header-png", "header-jpeg"] },
};
const upload: KeyRequest = {
  operation: "upload",
  protocol: "post",
  objectKey: "images/2026/item.png",
  headerHex: "89 50 4E 47 0D 0A 1A 0A",
};

test("key scope is one relative directory, constrained by enabled bucket, rules and owner grants", () => {
  const db = createSeed();
  const owner = db.users.find((item) => item.id === "member")!;
  const normalized = normalizeKeyDraft(db, owner, draft);
  assert.equal(normalized.prefix, "images/2026");
  for (const invalid of [
    { bucketId: "sandbox" },
    { bucketId: "backup" },
    { bucketId: "documents" },
    { bucketId: "media", mode: "readwrite" as const },
    { expiresAt: "yesterday" },
    { expiresAt: "2000-01-01" },
    { note: "  " },
    { prefix: "images/../denied" },
    { prefix: "/images" },
    { prefix: "/" },
    { policy: null },
    { policy: { kind: "header" as const, ruleIds: ["missing"] } },
  ])
    assert.throws(() => normalizeKeyDraft(db, owner, { ...draft, ...invalid }));
  const key: AccessKey = {
    ...normalized,
    id: "test-key",
    ownerId: owner.id,
    createdAt: new Date().toISOString(),
  };
  const attempt = (
    fields: Partial<KeyRequest>,
    overrides: Partial<AccessKey> = {},
  ) =>
    evaluateKeyRequest(
      db,
      owner,
      { ...key, ...overrides },
      { ...upload, ...fields },
    ).result;
  assert.equal(attempt({}), "success");
  assert.equal(attempt({ headerHex: "FF D8 FF AA" }), "success");
  for (const request of [
    { protocol: "s3" as const },
    { operation: "download" as const },
    { objectKey: "images/20260/item.png" },
    { objectKey: "images/2026/../item.png" },
    { objectKey: "images/2026" },
    { objectKey: "images/2026/" },
    { headerHex: "895" },
    { headerHex: "00 00 00 00" },
  ])
    assert.equal(attempt(request), "blocked");
  assert.equal(
    attempt({}, { expiresAt: new Date(0).toISOString() }),
    "blocked",
  );
  assert.equal(attempt({}, { revokedAt: new Date().toISOString() }), "blocked");
  assert.equal(keyStatus(key, Date.parse(key.expiresAt)), "expired");
  const file = db.files.find(
    (item) => item.bucketId === "assets" && item.inspection === "passed",
  )!;
  assert.equal(
    attempt(
      { operation: "download", objectKey: file.key },
      { prefix: "", mode: "read" },
    ),
    "success",
  );
  assert.equal(attempt({}, { mode: "read" }), "blocked");
  assert.equal(
    attempt(
      { operation: "download", objectKey: "missing" },
      { prefix: "", mode: "read" },
    ),
    "blocked",
  );
});

test("AI upload evaluates all selected keyword lists and model availability at request time", () => {
  const db = createSeed();
  const owner = db.users[0];
  const key: AccessKey = {
    ...draft,
    prefix: "",
    policy: {
      kind: "ai",
      ruleIds: ["prompt-adult", "prompt-leaders", "prompt-violence"],
    },
    id: "test-key",
    ownerId: owner.id,
    createdAt: new Date().toISOString(),
  };
  const attempt = (fields: Partial<KeyRequest>) =>
    evaluateKeyRequest(db, owner, key, {
      ...upload,
      text: "项目介绍",
      modelVerdict: "pass",
      ...fields,
    });
  assert.equal(attempt({}).result, "success");
  assert.match(attempt({ text: "文件涉及暴力威胁" }).detail, /关键词/);
  assert.match(attempt({ modelVerdict: "flag" }).detail, /模型未放行/);
  db.models.find((item) => item.kind === "multimodal")!.enabled = false;
  assert.match(attempt({}).detail, /模型不可用/);
});

test("issued keys and audit events survive migration and enforce ownership, revocation and current permissions", async () => {
  const legacy = createSeed();
  const snapshot = {
    ...legacy,
    accessKeys: undefined,
    headerRules: undefined,
    promptRules: undefined,
    models: legacy.models.filter((model) => !model.id.endsWith("-demo")),
  };
  snapshot.buckets[0].description = "保留用户数据";
  const data = new Map([[storageKey, JSON.stringify(snapshot)]]);
  Object.defineProperty(globalThis, "localStorage", {
    value: {
      getItem: (key: string) => data.get(key) ?? null,
      setItem: (key: string, value: string) => data.set(key, value),
    },
  });
  const loaded = await service.load();
  assert.equal(loaded.buckets[0].description, "保留用户数据");
  assert.ok(loaded.promptRules.length && loaded.headerRules.length);
  assert.equal(
    loaded.models.filter((model) => model.kind === "multimodal").length,
    1,
  );
  const { key, secret } = await service.issueKey("member", draft);
  assert.ok(secret && !data.get(storageKey)!.includes(secret));
  await assert.rejects(service.revokeKey("admin", key.id), /无法访问/);
  await assert.rejects(
    service.saveHeaderRule("member", loaded.headerRules[0]),
    /权限/,
  );
  await assert.rejects(
    service.simulateKey("auditor", key.id, upload),
    /无法访问/,
  );
  const updated = await service.updateKey("member", key.id, {
    note: "新备注",
    expiresAt: key.expiresAt,
    policy: { kind: "header", ruleIds: ["header-png"] },
  });
  assert.equal(ownKeys(updated, "member")[0].note, "新备注");
  assert.equal(ownKeys(updated, "admin").length, 0);
  assert.equal(ownKeyEvents(updated, "admin", key.id).length, 0);

  const success = await service.simulateKey("member", key.id, upload);
  assert.equal(ownKeyEvents(success, "member", key.id)[0].result, "success");
  await service.saveHeaderRule("admin", {
    ...loaded.headerRules[0],
    enabled: false,
  });
  const disabled = await service.simulateKey("member", key.id, upload);
  assert.match(disabled.audits[0].detail, /文件头规则不可用/);

  // Another open tab commits a narrower grant while this workspace is still open.
  const other = JSON.parse(data.get(storageKey)!);
  other.groups[0].grants = [{ bucketId: "assets", mode: "read" }];
  data.set(storageKey, JSON.stringify(other));
  const denied = await service.simulateKey("member", key.id, upload);
  assert.match(ownKeyEvents(denied, "member", key.id)[0].detail, /写入权限/);
  assert.equal(denied.groups[0].grants[0].mode, "read");

  await service.revokeKey("member", key.id);
  const revoked = await service.simulateKey("member", key.id, upload);
  assert.match(ownKeyEvents(revoked, "member", key.id)[0].detail, /已撤销/);
  assert.ok(
    revoked.audits.some(
      (event) => event.keyId === key.id && event.result === "success",
    ),
  );
  assert.equal(revoked.files.length, loaded.files.length);
});
