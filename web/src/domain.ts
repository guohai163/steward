import type {
  AccessMode,
  Bucket,
  Database,
  Grant,
  Permission,
  User,
} from "./types.ts";
export const GiB = 1024 ** 3;
export const permissionLabels: Record<Permission, string> = {
  overview: "平台概览",
  buckets: "桶管理",
  users: "用户管理",
  groups: "用户组管理",
  monitor: "整体监控",
  audit: "审计日志",
  models: "模型配置",
  inspection: "审核规则",
  notifications: "SMTP 与告警",
};
export function hasPermission(
  db: Database,
  user: User,
  permission: Permission,
) {
  return (
    user.enabled &&
    (user.role === "admin" ||
      db.groups.some(
        (group) =>
          user.groupIds.includes(group.id) &&
          group.permissions.includes(permission),
      ))
  );
}
export const accessModes: readonly AccessMode[] = [
  "read",
  "write",
  "readwrite",
];
export const accessModeLabels: Record<AccessMode, string> = {
  read: "只读",
  write: "只写",
  readwrite: "读写",
};

export function grantCapabilities(mode?: Grant["mode"]) {
  const read = mode === "read" || mode === "readwrite";
  return {
    read,
    write: mode === "write" || mode === "readwrite",
    browse: read || mode === "list",
  };
}

export function grantFor(db: Database, user: User, bucketId: string) {
  if (!user.enabled) return { bucketId, ...grantCapabilities() };
  if (user.role === "admin")
    return { bucketId, ...grantCapabilities("readwrite") };
  const grants = [
    ...user.grants,
    ...db.groups
      .filter((group) => user.groupIds.includes(group.id))
      .flatMap((group) => group.grants),
  ]
    .filter((grant) => grant.bucketId === bucketId)
    .map((grant) => grantCapabilities(grant.mode));
  return {
    bucketId,
    browse: grants.some((grant) => grant.browse),
    read: grants.some((grant) => grant.read),
    write: grants.some((grant) => grant.write),
  };
}

export function grantLabel(grant: ReturnType<typeof grantFor>) {
  if (grant.read)
    return grant.write ? accessModeLabels.readwrite : accessModeLabels.read;
  if (grant.write)
    return grant.browse ? "可写及浏览目录" : accessModeLabels.write;
  return grant.browse ? "仅浏览目录（旧授权）" : "未授权";
}

export function migrateBucketGrants(db: Database) {
  for (const principal of [...db.users, ...db.groups]) {
    principal.grants = principal.grants.flatMap(
      (
        grant: Grant | { bucketId: string; browse: boolean; download: boolean },
      ): Grant[] => {
        if ("mode" in grant) return [grant];
        if (grant.browse !== true) return [];
        return [
          {
            bucketId: grant.bucketId,
            mode: grant.download === true ? "read" : "list",
          },
        ];
      },
    );
  }
}

export function bucketUsage(db: Database, bucket: Bucket) {
  const files = db.files.filter((file) => file.bucketId === bucket.id);
  return {
    count: files.length,
    bytes: files.reduce((sum, file) => sum + file.size, 0),
    files,
  };
}
export function diskUsage(db: Database, diskId: string) {
  const disk = db.disks.find((item) => item.id === diskId);
  if (!disk) return { used: 0, free: 0, capacity: 0 };
  const bytes = db.buckets
    .filter((bucket) => bucket.diskId === diskId)
    .reduce((sum, bucket) => sum + bucketUsage(db, bucket).bytes, 0);
  return {
    used: bytes + disk.otherUsed,
    free: Math.max(0, disk.capacity - bytes - disk.otherUsed),
    capacity: disk.capacity,
  };
}
export function formatBytes(bytes: number) {
  if (!bytes) return "0 B";
  const exponent = Math.min(
    4,
    Math.floor(Math.log(Math.max(1, bytes)) / Math.log(1024)),
  );
  return `${(bytes / 1024 ** exponent).toLocaleString("en-US", { maximumFractionDigits: exponent ? 1 : 0 })} ${["B", "KB", "MB", "GB", "TB"][exponent]}`;
}
export function formatDate(date?: string) {
  return date
    ? new Date(date).toLocaleString("zh-CN", {
        hour12: false,
        timeZone: "Asia/Shanghai",
        month: "2-digit",
        day: "2-digit",
        hour: "2-digit",
        minute: "2-digit",
      })
    : "尚未索引";
}
export function dayKey(date: string | Date) {
  return new Date(date).toLocaleDateString("en-CA", {
    timeZone: "Asia/Shanghai",
  });
}
export function dailyStats(db: Database, buckets: Bucket[], days: number) {
  const ids = new Set(buckets.map((bucket) => bucket.id));
  const mode = new Map(buckets.map((bucket) => [bucket.id, bucket.mode]));
  const files = db.files.filter((file) => ids.has(file.bucketId));
  return Array.from({ length: days }, (_, index) => {
    const date = new Date(Date.now() - (days - index - 1) * 86400000);
    const key = dayKey(date);
    const added = files.filter(
      (file) =>
        dayKey(
          mode.get(file.bucketId) === "remote"
            ? file.discoveredAt
            : file.modifiedAt,
        ) === key,
    );
    const cumulative = files.filter(
      (file) =>
        dayKey(
          mode.get(file.bucketId) === "remote"
            ? file.discoveredAt
            : file.modifiedAt,
        ) <= key,
    );
    return {
      date: key,
      count: added.length,
      bytes: added.reduce((sum, file) => sum + file.size, 0),
      totalBytes: cumulative.reduce((sum, file) => sum + file.size, 0),
    };
  });
}
export function validPassword(password: string) {
  return (
    password.length === 32 &&
    /[a-z]/.test(password) &&
    /[A-Z]/.test(password) &&
    /[0-9]/.test(password) &&
    /[^a-zA-Z0-9\s]/.test(password) &&
    !/\s/.test(password)
  );
}
export const DEMO_PASSWORD = "Steward!2026#DemoPassword$123456";
export const DEMO_OTP = "123456";
