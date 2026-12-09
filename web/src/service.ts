import { createSeed } from "./seed.ts";
import {
  normalizeKeyDraft,
  evaluateKeyRequest,
  requireKeyOwner,
  keyStatus,
  type AccessKey,
  type KeyDraft,
  type KeyRequest,
} from "./access-keys.ts";
import {
  createInspectionDefaults,
  inspectionModelDefaults,
  normalizeHeaderRule,
  normalizePromptRule,
  type HeaderRule,
  type PromptRule,
} from "./inspection.ts";
import {
  accessModes,
  grantCapabilities,
  grantFor,
  hasPermission,
  migrateBucketGrants,
} from "./domain.ts";
import type {
  AuditEvent,
  Bucket,
  Database,
  Grant,
  Group,
  InspectionModel,
  NotificationSettings,
  Permission,
  User,
} from "./types";

export const storageKey = "steward.prototype.v1";
export const sessionKey = "steward.prototype.session";
let state: Database;
let savedSnapshot: string | null;
let queue = Promise.resolve();
const delay = (ms = 180) => new Promise((resolve) => setTimeout(resolve, ms));
const clone = <T>(value: T): T => structuredClone(value);
export const newId = () => crypto.randomUUID();

function currentState(): Database {
  try {
    const saved = localStorage.getItem(storageKey);
    if (state && saved === savedSnapshot) return state;
    savedSnapshot = saved;
    if (saved) {
      const parsed = JSON.parse(saved) as Database;
      if (
        parsed.version === 1 &&
        Array.isArray(parsed.buckets) &&
        Array.isArray(parsed.users) &&
        Array.isArray(parsed.files) &&
        Array.isArray(parsed.groups) &&
        Array.isArray(parsed.audits) &&
        Array.isArray(parsed.models) &&
        parsed.notifications
      ) {
        migrateBucketGrants(parsed);
        parsed.accessKeys ??= [];
        if (!parsed.headerRules || !parsed.promptRules) {
          const defaults = createInspectionDefaults();
          parsed.headerRules ??= defaults.headerRules;
          parsed.promptRules ??= defaults.promptRules;
          for (const model of inspectionModelDefaults) {
            if (!parsed.models.some((entry) => entry.id === model.id))
              parsed.models.push(clone(model));
          }
        }
        parsed.buckets.forEach((bucket) => {
          if (!state && bucket.indexStatus === "running") {
            bucket.indexStatus = "failed";
            bucket.indexJobId = undefined;
            bucket.indexError = "上次演示索引已中断，请重试。";
          }
        });
        state = parsed;
        return state;
      }
    }
  } catch {
    /* Fall back to the seed if local storage is unavailable or invalid. */
  }
  state = createSeed();
  return state;
}
function appendAudit(
  db: Database,
  actor: string,
  event: Pick<AuditEvent, "kind" | "action" | "target"> &
    Partial<Pick<AuditEvent, "detail" | "result" | "keyId" | "ownerId">>,
) {
  db.audits.unshift({
    id: newId(),
    at: new Date().toISOString(),
    actor,
    ip: "127.0.0.1",
    requestId: `demo-${newId().slice(0, 8)}`,
    detail: "前端演示操作已完成。",
    result: "success",
    ...event,
  });
}
async function transaction(
  update: (draft: Database) => void,
): Promise<Database> {
  function commit() {
    const draft = clone(currentState());
    update(draft);
    try {
      const snapshot = JSON.stringify(draft);
      localStorage.setItem(storageKey, snapshot);
      savedSnapshot = snapshot;
    } catch {
      throw new Error("浏览器存储不可用，变更未保存。请允许站点存储后重试。");
    }
    state = draft;
    return clone(state);
  }
  const operation = queue.then(async () => {
    await delay();
    // Recheck the current grants, keys and audit history under the same cross-tab lock.
    const locks =
      typeof window === "undefined" ? undefined : window.navigator.locks;
    return locks ? locks.request(storageKey, commit) : commit();
  });
  queue = operation.then(
    () => undefined,
    () => undefined,
  );
  return operation;
}
function requirePermission(
  db: Database,
  actorId: string,
  permission: Permission,
) {
  const actor = db.users.find((user) => user.id === actorId);
  if (!actor || !hasPermission(db, actor, permission))
    throw new Error("当前账户没有执行此操作的权限。");
  return actor;
}
function checkDelegation(
  db: Database,
  actor: User,
  next: { grants: Grant[]; permissions?: Permission[] },
  previous?: { grants: Grant[]; permissions?: Permission[] },
) {
  for (const grant of next.grants) {
    if (
      !db.buckets.some((bucket) => bucket.id === grant.bucketId) ||
      (grant.mode !== "list" && !accessModes.includes(grant.mode))
    )
      throw new Error("请选择有效的桶与访问权限。");
    const prior = previous?.grants.find(
      (item) => item.bucketId === grant.bucketId,
    );
    const before = grantCapabilities(prior?.mode);
    const after = grantCapabilities(grant.mode);
    const allowed = grantFor(db, actor, grant.bucketId);
    for (const ability of ["read", "write", "browse"] as const) {
      if (after[ability] && !before[ability] && !allowed[ability])
        throw new Error("新增桶授权超出当前账户的访问权限。");
    }
  }
  if (
    next.permissions?.some(
      (item) =>
        !previous?.permissions?.includes(item) &&
        !hasPermission(db, actor, item),
    )
  )
    throw new Error("新增管理授权超出当前账户的权限。");
}

export const service = {
  async load() {
    await delay();
    return clone(currentState());
  },
  async reset() {
    return transaction((draft) => Object.assign(draft, createSeed()));
  },
  async issueKey(actorId: string, draft: KeyDraft) {
    const id = "STW" + newId().replaceAll("-", "").toUpperCase();
    const db = await transaction((state) => {
      const user = state.users.find(
        (item) => item.id === actorId && item.enabled,
      );
      if (!user) throw new Error("账户不可用。");
      const key: AccessKey = {
        ...normalizeKeyDraft(state, user, draft),
        id,
        ownerId: actorId,
        createdAt: new Date().toISOString(),
      };
      state.accessKeys.unshift(key);
      appendAudit(state, user.name, {
        kind: "访问控制",
        action: "签发访问 Key",
        target: id,
        keyId: id,
        ownerId: actorId,
        detail:
          "授权范围 " +
          state.buckets.find((bucket) => bucket.id === key.bucketId)!.name +
          "/" +
          key.prefix,
      });
    });
    const bytes = crypto.getRandomValues(new Uint8Array(32));
    const secret = Array.from(bytes, (byte) =>
      byte.toString(16).padStart(2, "0"),
    ).join("");
    return { db, key: db.accessKeys.find((item) => item.id === id)!, secret };
  },
  updateKey(
    actorId: string,
    keyId: string,
    update: Pick<KeyDraft, "policy" | "note" | "expiresAt">,
  ) {
    return transaction((db) => {
      const { key, owner } = requireKeyOwner(db, actorId, keyId);
      if (keyStatus(key) !== "active") throw new Error("只能编辑有效的 Key。");
      const { policy, note, expiresAt } = normalizeKeyDraft(db, owner, {
        ...key,
        policy: update.policy,
        note: update.note,
        expiresAt: update.expiresAt,
      });
      Object.assign(key, { policy, note, expiresAt });
      appendAudit(db, owner.name, {
        kind: "访问控制",
        action: "更新 Key 配置",
        target: keyId,
        keyId,
        ownerId: actorId,
      });
    });
  },
  revokeKey(actorId: string, keyId: string) {
    return transaction((db) => {
      const { key, owner } = requireKeyOwner(db, actorId, keyId);
      if (key.revokedAt) return;
      key.revokedAt = new Date().toISOString();
      appendAudit(db, owner.name, {
        kind: "访问控制",
        action: "撤销访问 Key",
        target: keyId,
        keyId,
        ownerId: actorId,
      });
    });
  },
  simulateKey(actorId: string, keyId: string, request: KeyRequest) {
    return transaction((db) => {
      const { key, owner } = requireKeyOwner(db, actorId, keyId);
      const verdict = evaluateKeyRequest(db, owner, key, request);
      const bucket = db.buckets.find((item) => item.id === key.bucketId);
      appendAudit(db, owner.name, {
        keyId,
        ownerId: actorId,
        kind: "文件访问",
        action: request.operation === "upload" ? "模拟上传" : "模拟下载",
        target: (bucket?.name ?? key.bucketId) + "/" + request.objectKey,
        ...verdict,
        detail:
          (request.protocol === "s3" ? "S3" : "POST") + " · " + verdict.detail,
      });
    });
  },
  saveHeaderRule(actorId: string, rule: HeaderRule) {
    return transaction((db) => {
      const actor = requirePermission(db, actorId, "inspection");
      const saved = normalizeHeaderRule(rule, db.headerRules);
      const index = db.headerRules.findIndex((item) => item.id === saved.id);
      if (index === -1) db.headerRules.push(saved);
      else db.headerRules[index] = saved;
      appendAudit(db, actor.name, {
        kind: "管理操作",
        action: "保存文件头规则",
        target: saved.name,
      });
    });
  },
  savePromptRule(actorId: string, rule: PromptRule) {
    return transaction((db) => {
      const actor = requirePermission(db, actorId, "inspection");
      const saved = normalizePromptRule(rule, db.promptRules, db.models);
      const index = db.promptRules.findIndex((item) => item.id === saved.id);
      if (index === -1) db.promptRules.push(saved);
      else db.promptRules[index] = saved;
      appendAudit(db, actor.name, {
        kind: "管理操作",
        action: "保存审核提示词",
        target: saved.name,
      });
    });
  },
  saveBucket(actorId: string, bucket: Bucket) {
    return transaction((db) => {
      const actor = requirePermission(db, actorId, "buckets");
      if (
        db.buckets.some(
          (item) => item.name === bucket.name && item.id !== bucket.id,
        )
      )
        throw new Error("桶名称已存在。");
      const index = db.buckets.findIndex((item) => item.id === bucket.id);
      if (index >= 0) db.buckets[index] = clone(bucket);
      else db.buckets.push(clone(bucket));
      appendAudit(db, actor.name, {
        kind: "管理操作",
        action: index >= 0 ? "更新桶配置" : "创建存储桶",
        target: bucket.name,
      });
    });
  },
  saveUser(actorId: string, user: User) {
    return transaction((db) => {
      const actor = requirePermission(db, actorId, "users");
      if (
        db.users.some(
          (item) =>
            item.email.toLowerCase() === user.email.toLowerCase() &&
            item.id !== user.id,
        )
      )
        throw new Error("邮箱已被其他账户使用。");
      if (user.id === "admin" && (!user.enabled || user.role !== "admin"))
        throw new Error("演示管理员账户需要保留管理权限。");
      const index = db.users.findIndex((item) => item.id === user.id);
      const previous = db.users[index];
      if (
        actor.role !== "admin" &&
        (previous?.role === "admin" || user.role === "admin")
      )
        throw new Error("仅系统管理员可管理管理员账户。");
      // Re-enabling an account restores every grant assigned to it.
      const activePrevious =
        user.enabled && !previous?.enabled ? undefined : previous;
      checkDelegation(db, actor, user, activePrevious);
      for (const groupId of user.groupIds) {
        const group = db.groups.find((item) => item.id === groupId);
        if (!group) throw new Error("选择的用户组已不存在。");
        if (!activePrevious?.groupIds.includes(groupId))
          checkDelegation(db, actor, group);
      }
      if (index >= 0) db.users[index] = clone(user);
      else db.users.push(clone(user));
      appendAudit(db, actor.name, {
        kind: "管理操作",
        action: index >= 0 ? "更新用户与授权" : "创建用户",
        target: user.email,
      });
    });
  },
  saveGroup(actorId: string, group: Group, memberIds: string[]) {
    return transaction((db) => {
      const actor = requirePermission(db, actorId, "groups");
      if (
        db.groups.some(
          (item) => item.name === group.name && item.id !== group.id,
        )
      )
        throw new Error("用户组名称已存在。");
      const index = db.groups.findIndex((item) => item.id === group.id);
      checkDelegation(db, actor, group, db.groups[index]);
      if (memberIds.some((id) => !db.users.some((user) => user.id === id)))
        throw new Error("选择的成员已不存在。");
      if (
        db.users.some(
          (user) =>
            memberIds.includes(user.id) && !user.groupIds.includes(group.id),
        )
      )
        checkDelegation(db, actor, group);
      if (index >= 0) db.groups[index] = clone(group);
      else db.groups.push(clone(group));
      db.users.forEach((user) => {
        user.groupIds = [
          ...user.groupIds.filter((id) => id !== group.id),
          ...(memberIds.includes(user.id) ? [group.id] : []),
        ];
      });
      appendAudit(db, actor.name, {
        kind: "管理操作",
        action: "更新用户组及授权",
        target: group.name,
      });
    });
  },
  saveModel(actorId: string, model: InspectionModel) {
    return transaction((db) => {
      const actor = requirePermission(db, actorId, "models");
      const index = db.models.findIndex((item) => item.id === model.id);
      if (index >= 0) db.models[index] = clone(model);
      else db.models.push(clone(model));
      appendAudit(db, actor.name, {
        kind: "管理操作",
        action: "更新核查模型配置",
        target: model.name,
      });
    });
  },
  saveNotifications(actorId: string, settings: NotificationSettings) {
    return transaction((db) => {
      const actor = requirePermission(db, actorId, "notifications");
      db.notifications = clone(settings);
      appendAudit(db, actor.name, {
        kind: "管理操作",
        action: "更新 SMTP 与告警配置",
        target: settings.host,
      });
    });
  },
  startIndex(actorId: string, bucketId: string, jobId: string) {
    return transaction((db) => {
      const actor = requirePermission(db, actorId, "buckets");
      const bucket = db.buckets.find((item) => item.id === bucketId);
      if (!bucket || bucket.mode !== "remote" || !bucket.enabled)
        throw new Error("当前桶无法执行远程索引。");
      if (bucket.indexStatus === "running")
        throw new Error("索引任务正在执行。");
      bucket.indexStatus = "running";
      bucket.indexJobId = jobId;
      bucket.indexError = undefined;
      appendAudit(db, actor.name, {
        kind: "索引任务",
        action: "启动目录索引",
        target: bucket.name,
      });
    });
  },
  finishIndex(
    actorId: string,
    bucketId: string,
    jobId: string,
    success: boolean,
  ) {
    return transaction((db) => {
      const bucket = db.buckets.find((item) => item.id === bucketId);
      if (
        !bucket ||
        bucket.indexStatus !== "running" ||
        bucket.indexJobId !== jobId
      )
        return;
      bucket.indexStatus = success ? "ready" : "failed";
      bucket.indexJobId = undefined;
      if (success) bucket.indexedAt = new Date().toISOString();
      else bucket.indexError = "演示连接超时，保留上次成功索引。";
      appendAudit(
        db,
        db.users.find((user) => user.id === actorId)?.name ?? "system",
        {
          kind: "索引任务",
          action: success ? "目录索引完成" : "目录索引失败",
          target: bucket.name,
          result: success ? "success" : "failure",
        },
      );
    });
  },
  async testConnection(
    actorId: string,
    permission: Permission,
    target: string,
    success: boolean,
  ) {
    await delay(650);
    return transaction((db) => {
      const actor = requirePermission(db, actorId, permission);
      appendAudit(db, actor.name, {
        kind: "管理操作",
        action:
          permission === "notifications" ? "测试告警邮件" : "测试服务连接",
        target,
        result: success ? "success" : "failure",
        detail: success
          ? "演示测试成功，外部服务未调用。"
          : "演示连接超时，请检查服务配置。",
      });
    });
  },
  recordLogin(actor: string, success: boolean) {
    return transaction((db) =>
      appendAudit(db, actor, {
        kind: "身份认证",
        action: success ? "演示登录成功" : "演示登录失败",
        target: actor,
        result: success ? "success" : "failure",
      }),
    );
  },
  bindTotp(actorId: string) {
    return transaction((db) => {
      const user = db.users.find((item) => item.id === actorId);
      if (!user?.enabled) throw new Error("账户不可用。");
      user.totp = true;
      appendAudit(db, user.name, {
        kind: "身份认证",
        action: "绑定 TOTP 验证器",
        target: user.email,
      });
    });
  },
  download(actorId: string, fileId: string) {
    return transaction((db) => {
      const user = db.users.find((item) => item.id === actorId);
      const file = db.files.find((item) => item.id === fileId);
      const bucket = db.buckets.find((item) => item.id === file?.bucketId);
      if (
        !user ||
        !file ||
        !bucket?.enabled ||
        !grantFor(db, user, file.bucketId).read
      )
        throw new Error("当前账户没有下载权限。");
      if (file.inspection !== "passed")
        throw new Error("文件尚未放行，暂不可下载。");
      appendAudit(db, user.name, {
        kind: "文件访问",
        action: "下载演示样例",
        target: `${bucket.name}/${file.key}`,
      });
    });
  },
};
