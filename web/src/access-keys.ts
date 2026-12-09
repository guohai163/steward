import { accessModes, grantFor } from "./domain.ts";
import { matchesHeader, promptAvailable } from "./inspection.ts";
import type { AccessMode, AuditEvent, Database, User } from "./types.ts";

export type KeyProtocol = "s3" | "post";
export interface UploadPolicy {
  kind: "header" | "ai";
  ruleIds: string[];
}
export interface KeyDraft {
  bucketId: string;
  prefix: string;
  mode: AccessMode;
  protocol: KeyProtocol;
  expiresAt: string;
  note: string;
  policy: UploadPolicy | null;
}
export interface AccessKey extends KeyDraft {
  id: string;
  ownerId: string;
  createdAt: string;
  revokedAt?: string;
}
export interface KeyRequest {
  operation: "upload" | "download";
  objectKey: string;
  protocol: KeyProtocol;
  headerHex?: string;
  text?: string;
  modelVerdict?: "pass" | "flag";
}

export function ownKeys(db: Database, ownerId: string) {
  return db.accessKeys.filter((key) => key.ownerId === ownerId);
}

export function ownKeyEvents(db: Database, ownerId: string, keyId?: string) {
  return db.audits.filter(
    (event) =>
      event.ownerId === ownerId &&
      event.keyId &&
      (!keyId || event.keyId === keyId),
  );
}

export function keyStatus(key: AccessKey, now = Date.now()) {
  if (key.revokedAt) return "revoked";
  return Date.parse(key.expiresAt) > now ? "active" : "expired";
}

export function requireKeyOwner(db: Database, actorId: string, keyId: string) {
  const key = db.accessKeys.find(
    (item) => item.id === keyId && item.ownerId === actorId,
  );
  const owner = db.users.find((user) => user.id === actorId && user.enabled);
  if (!key || !owner) throw new Error("无法访问此 Key。");
  return { key, owner };
}

// The prototype accepts decoded, bucket-relative paths. Compare whole directory segments.
function validObjectPath(path: string) {
  return (
    !/[\\\x00-\x1f\x7f]/u.test(path) &&
    !path
      .split("/")
      .some((segment) => !segment || segment === "." || segment === "..")
  );
}

function selectedRules(db: Database, policy: UploadPolicy | null) {
  if (!policy?.ruleIds?.length)
    throw new Error("请为上传选择至少一条审核规则。");
  const ids = [...new Set(policy.ruleIds)];
  if (policy.kind === "header") {
    const headers = ids.map((id) => {
      const rule = db.headerRules.find(
        (item) => item.id === id && item.enabled,
      );
      if (!rule)
        throw new Error("所选文件头规则不可用，请更新 Key 的审核配置。");
      return rule;
    });
    return { kind: "header" as const, headers };
  }
  if (policy.kind !== "ai") throw new Error("请选择有效的上传审核机制。");
  const prompts = ids.map((id) => {
    const rule = db.promptRules.find((item) => item.id === id);
    if (!rule || !promptAvailable(rule, db.models))
      throw new Error("所选提示词或关联模型不可用，请检查审核配置。");
    return rule;
  });
  return { kind: "ai" as const, prompts };
}

export function normalizeKeyDraft(
  db: Database,
  user: User,
  draft: KeyDraft,
): KeyDraft {
  const bucket = db.buckets.find(
    (item) => item.id === draft.bucketId && item.enabled,
  );
  if (!bucket || !user.enabled) throw new Error("账户或目标桶不可用。");
  const access = grantFor(db, user, bucket.id);
  if (
    !accessModes.includes(draft.mode) ||
    (draft.mode !== "write" && !access.read) ||
    (draft.mode !== "read" && !access.write)
  )
    throw new Error("Key 权限超出当前账户的桶授权。");
  if (!["s3", "post"].includes(draft.protocol))
    throw new Error("请选择接入协议。");
  const prefix = draft.prefix.trim().replace(/\/$/, "");
  if ((draft.prefix.trim() && !prefix) || (prefix && !validObjectPath(prefix)))
    throw new Error("请填写桶内的相对子目录，如 images/2026。");
  if (!(Date.parse(draft.expiresAt) > Date.now()))
    throw new Error("过期时间必须晚于当前时间。");
  const note = draft.note.trim();
  if (!note) throw new Error("请填写 Key 的用途备注。");
  let policy: UploadPolicy | null = null;
  if (draft.mode !== "read") {
    selectedRules(db, draft.policy);
    policy = {
      kind: draft.policy!.kind,
      ruleIds: [...new Set(draft.policy!.ruleIds)],
    };
  }
  return {
    bucketId: bucket.id,
    prefix,
    mode: draft.mode,
    protocol: draft.protocol,
    expiresAt: new Date(draft.expiresAt).toISOString(),
    note,
    policy,
  };
}

function inspectUpload(db: Database, key: AccessKey, request: KeyRequest) {
  const rules = selectedRules(db, key.policy);
  if (rules.kind === "header") {
    const hex = (request.headerHex ?? "").replace(/\s+/g, "");
    if (!/^(?:[a-f\d]{2})+$/i.test(hex))
      throw new Error("需要完整的十六进制文件头字节。");
    const bytes = Uint8Array.from(hex.match(/../g)!, (pair) =>
      parseInt(pair, 16),
    );
    const match = rules.headers.find((rule) => matchesHeader(rule, bytes));
    if (!match) throw new Error("文件头未匹配所选规则，已拦截模拟上传。");
    return "文件头审核通过，匹配 " + match.name + "。";
  }
  const text = (request.text ?? "").toLowerCase();
  for (const rule of rules.prompts) {
    if (rule.keywords.some((word) => text.includes(word.toLowerCase())))
      throw new Error("命中「" + rule.name + "」的关键词，已拦截模拟上传。");
  }
  const names = rules.prompts
    .map((rule) => {
      const model = db.models.find((item) => item.id === rule.modelId)!;
      return rule.name + "（" + model.name + "）";
    })
    .join("、");
  if (request.modelVerdict !== "pass")
    throw new Error("模拟模型未放行。审核配置：" + names);
  return "关键词与模拟模型审核通过。审核配置：" + names;
}

export function evaluateKeyRequest(
  db: Database,
  owner: User,
  key: AccessKey,
  request: KeyRequest,
): Pick<AuditEvent, "result" | "detail"> {
  try {
    const status = keyStatus(key);
    if (status !== "active")
      throw new Error(status === "expired" ? "Key 已过期。" : "Key 已撤销。");
    if (
      !db.buckets.some((bucket) => bucket.id === key.bucketId && bucket.enabled)
    )
      throw new Error("目标桶已停用或不存在。");
    if (request.protocol !== key.protocol)
      throw new Error("接入协议与签发配置不符。");
    if (!validObjectPath(request.objectKey))
      throw new Error("对象路径必须是桶内的相对文件路径。");
    if (key.prefix && !request.objectKey.startsWith(key.prefix + "/"))
      throw new Error("对象路径超出授权子目录。");
    const active = grantFor(db, owner, key.bucketId);
    if (request.operation === "download") {
      if (!active.read || key.mode === "write")
        throw new Error("当前 Key 或账户没有读取权限。");
      const file = db.files.find(
        (item) =>
          item.bucketId === key.bucketId && item.key === request.objectKey,
      );
      if (!file || file.inspection !== "passed")
        throw new Error("目标文件不存在或尚未放行。");
      return { result: "success", detail: "已通过对象读取与核查状态校验。" };
    }
    if (request.operation !== "upload" || !active.write || key.mode === "read")
      throw new Error("当前 Key 或账户没有写入权限。");
    return { result: "success", detail: inspectUpload(db, key, request) };
  } catch (error) {
    return {
      result: "blocked",
      detail: error instanceof Error ? error.message : "请求未通过校验。",
    };
  }
}
