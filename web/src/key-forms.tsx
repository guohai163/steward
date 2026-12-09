import { useState } from "react";
import { Link } from "react-router-dom";
import { Check, Copy } from "lucide-react";
import { Field, Form, Modal, Notice, SaveBar, Toggle } from "./components";
import { accessModeLabels, grantFor } from "./domain";
import {
  ownKeyEvents,
  keyStatus,
  type AccessKey,
  type KeyDraft,
  type KeyProtocol,
  type KeyRequest,
  type UploadPolicy,
} from "./access-keys";
import { promptAvailable } from "./inspection";
import { service } from "./service";
import { useStore, useUser } from "./store";
import type { AccessMode, AuditEvent, Bucket, Database, User } from "./types";

export const protocolLabels: Record<KeyProtocol, string> = {
  s3: "S3",
  post: "HTTP POST",
};
export const policyLabels: Record<UploadPolicy["kind"], string> = {
  header: "文件头审核",
  ai: "AI + 关键词审核",
};

export function availableBuckets(db: Database, user: User) {
  return db.buckets.filter((bucket) => {
    const grant = grantFor(db, user, bucket.id);
    return bucket.enabled && (grant.read || grant.write);
  });
}

function localInput(date: Date) {
  return new Date(date.getTime() - date.getTimezoneOffset() * 60000)
    .toISOString()
    .slice(0, 16);
}

export interface IssuedCredential {
  id: string;
  secret: string;
}

export function KeyForm({
  buckets,
  initialBucketId,
  initialPrefix = "",
  existing,
  onClose,
  onIssue,
}: {
  buckets: Bucket[];
  initialBucketId?: string;
  initialPrefix?: string;
  existing?: AccessKey;
  onClose: () => void;
  onIssue: (value: IssuedCredential) => void;
}) {
  const { db, busy, run } = useStore();
  const user = useUser()!;
  const [bucketId, setBucketId] = useState(
    existing?.bucketId ??
      buckets.find((item) => item.id === initialBucketId)?.id ??
      buckets[0]?.id ??
      "",
  );
  const grant = grantFor(db, user, bucketId);
  const modes: AccessMode[] =
    grant.read && grant.write
      ? ["read", "write", "readwrite"]
      : grant.read
        ? ["read"]
        : grant.write
          ? ["write"]
          : [];
  const [requestedMode, setMode] = useState<AccessMode>("read");
  const mode =
    existing?.mode ??
    (modes.includes(requestedMode) ? requestedMode : modes[0]);
  const [protocol, setProtocol] = useState<KeyProtocol>(
    existing?.protocol ?? "s3",
  );
  const [scope, setScope] = useState(
    (existing?.prefix ?? initialPrefix) ? "prefix" : "bucket",
  );
  const [kind, setKind] = useState<UploadPolicy["kind"]>(
    existing?.policy?.kind ?? "header",
  );
  const [ids, setIds] = useState<string[]>(existing?.policy?.ruleIds ?? []);
  const [error, setError] = useState("");
  const rules =
    kind === "header"
      ? db.headerRules.filter((rule) => rule.enabled)
      : db.promptRules.filter((rule) => promptAvailable(rule, db.models));
  const catalog = kind === "header" ? db.headerRules : db.promptRules;
  const unavailableIds = ids.filter(
    (id) => !rules.some((rule) => rule.id === id),
  );
  const initialExpiry = existing
    ? localInput(new Date(existing.expiresAt))
    : undefined;
  return (
    <Modal
      title={existing ? "编辑 Key 配置" : "创建访问 Key"}
      wide
      onClose={() => {
        if (!busy) onClose();
      }}
    >
      <Form
        onSubmit={async (data) => {
          setError("");
          const expiresInput = String(data.get("expires"));
          const expires = new Date(
            existing && expiresInput === initialExpiry
              ? existing.expiresAt
              : expiresInput,
          );
          if (
            !Number.isFinite(expires.valueOf()) ||
            expires.valueOf() <= Date.now()
          ) {
            setError("过期时间必须晚于当前时间。");
            return;
          }
          if (!mode || (mode !== "read" && !ids.length)) {
            setError(
              mode ? "请至少选择一项上传审核规则。" : "请选择有访问权限的桶。",
            );
            return;
          }
          if (mode !== "read" && unavailableIds.length) {
            setError("已选规则中含有不可用规则，请取消选择或更换后再保存。");
            return;
          }
          const draft: KeyDraft = {
            bucketId,
            prefix:
              existing?.prefix ??
              (scope === "prefix" ? String(data.get("prefix")).trim() : ""),
            mode,
            protocol,
            expiresAt: expires.toISOString(),
            note: String(data.get("note")).trim(),
            policy: mode === "read" ? null : { kind, ruleIds: ids },
          };
          if (existing) {
            if (
              await run(
                service
                  .updateKey(user.id, existing.id, {
                    policy: draft.policy,
                    note: draft.note,
                    expiresAt: draft.expiresAt,
                  })
                  .catch((err: Error) => {
                    setError(err.message);
                    throw err;
                  }),
                "Key 配置已更新",
              )
            )
              onClose();
            return;
          }
          await run(
            service
              .issueKey(user.id, draft)
              .then((result) => {
                onIssue({ id: result.key.id, secret: result.secret });
                return result.db;
              })
              .catch((err: Error) => {
                setError(err.message);
                throw err;
              }),
          );
        }}
      >
        <div className="modal-body">
          <Field label="备注" hint="填写调用方或用途，方便日后识别和撤销。">
            <input
              required
              name="note"
              defaultValue={existing?.note}
              placeholder="例如，官网产品图片上传"
            />
          </Field>
          {existing ? (
            <p className="key-context">
              <strong>
                {db.buckets.find((item) => item.id === existing.bucketId)?.name}
                /{existing.prefix}
              </strong>
              <br />
              {accessModeLabels[existing.mode]} ·{" "}
              {protocolLabels[existing.protocol]}
            </p>
          ) : (
            <>
              <div className="form-grid">
                <Field label="存储桶">
                  <select
                    required
                    value={bucketId}
                    onChange={(event) => setBucketId(event.target.value)}
                  >
                    {buckets.map((bucket) => (
                      <option key={bucket.id} value={bucket.id}>
                        {bucket.name}
                      </option>
                    ))}
                  </select>
                </Field>
                <Field label="访问范围">
                  <select
                    value={scope}
                    onChange={(event) => setScope(event.target.value)}
                  >
                    <option value="bucket">整个桶</option>
                    <option value="prefix">指定子目录</option>
                  </select>
                </Field>
              </div>
              {scope === "prefix" && (
                <Field
                  label="子目录"
                  hint="从桶根目录起填写，授权同时覆盖该目录下的子目录。"
                >
                  <input
                    required
                    pattern=".*[^\s].*"
                    name="prefix"
                    defaultValue={initialPrefix.replace(/\/$/, "")}
                    placeholder="例如，products/images"
                  />
                </Field>
              )}
              <div className="form-grid">
                <Field label="Key 权限">
                  <select
                    value={mode ?? ""}
                    onChange={(event) =>
                      setMode(event.target.value as AccessMode)
                    }
                  >
                    {modes.map((value) => (
                      <option value={value} key={value}>
                        {accessModeLabels[value]}
                      </option>
                    ))}
                  </select>
                </Field>
                <Field label="接入协议">
                  <select
                    value={protocol}
                    onChange={(event) =>
                      setProtocol(event.target.value as KeyProtocol)
                    }
                  >
                    <option value="s3">S3 协议 · 服务端</option>
                    <option value="post">HTTP POST · Web 端</option>
                  </select>
                </Field>
              </div>
            </>
          )}
          {protocol === "post" && (
            <Notice>
              Web 端通过临时表单授权发起请求。接入时请将签发凭据保存在服务端。
            </Notice>
          )}
          <Field label="过期时间（本地时间）">
            <input
              type="datetime-local"
              required
              name="expires"
              min={localInput(new Date())}
              defaultValue={localInput(
                new Date(existing?.expiresAt ?? Date.now() + 30 * 86400000),
              )}
            />
          </Field>
          {mode && mode !== "read" && (
            <>
              <Field label="上传审核机制">
                <select
                  value={kind}
                  onChange={(event) => {
                    setKind(event.target.value as UploadPolicy["kind"]);
                    setIds([]);
                  }}
                >
                  <option value="header">{policyLabels.header}</option>
                  <option value="ai">{policyLabels.ai}</option>
                </select>
              </Field>
              <fieldset className="key-rules">
                <legend>
                  {kind === "header" ? "允许的文件头" : "审核提示词"}
                </legend>
                {unavailableIds.map((id) => (
                  <Toggle
                    key={id}
                    checked
                    label={
                      (catalog.find((rule) => rule.id === id)?.name ?? id) +
                      "（当前不可用）"
                    }
                    onChange={() =>
                      setIds((current) =>
                        current.filter((selected) => selected !== id),
                      )
                    }
                  />
                ))}
                {rules.length > 0 ? (
                  <>
                    <p>
                      {kind === "header"
                        ? "文件头匹配任一选中规则即可放行。"
                        : "依次检查所选提示词及其关键词，所有规则通过后放行。"}
                    </p>
                    {rules.map((rule) => (
                      <Toggle
                        key={rule.id}
                        checked={ids.includes(rule.id)}
                        onChange={(checked) =>
                          setIds((current) =>
                            checked
                              ? [...current, rule.id]
                              : current.filter((id) => id !== rule.id),
                          )
                        }
                        label={rule.name}
                      />
                    ))}
                  </>
                ) : (
                  <p>
                    暂无可用规则，请联系管理员启用
                    {kind === "ai" ? "提示词及关联模型" : "文件头规则"}。
                  </p>
                )}
              </fieldset>
            </>
          )}
          {error && (
            <p className="key-form-error" role="alert">
              {error}
            </p>
          )}
        </div>
        <SaveBar
          text={existing ? "保存配置" : "创建访问 Key"}
          busy={busy}
          onClose={() => {
            if (!busy) onClose();
          }}
        />
      </Form>
    </Modal>
  );
}

export function SecretDialog({
  credentials,
  onClose,
}: {
  credentials: IssuedCredential;
  onClose: () => void;
}) {
  const [copied, setCopied] = useState(false);
  const [manual, setManual] = useState(false);
  return (
    <Modal title="访问 Key 已创建" onClose={onClose}>
      <div className="modal-body">
        <Notice>Secret Key 仅在本次签发时显示，请在关闭窗口前保存。</Notice>
        <Field label="Access Key ID">
          <input
            className="mono"
            readOnly
            value={credentials.id}
            onFocus={(event) => event.currentTarget.select()}
          />
        </Field>
        <Field label="Secret Key">
          <input
            className="mono"
            readOnly
            value={credentials.secret}
            onFocus={(event) => event.currentTarget.select()}
          />
        </Field>
        {manual && (
          <p role="status" className="muted">
            请选择上方字段并手动复制。
          </p>
        )}
      </div>
      <div className="modal-footer">
        <button
          onClick={async () => {
            try {
              await navigator.clipboard.writeText(
                "Access Key ID: " +
                  credentials.id +
                  "\nSecret Key: " +
                  credentials.secret,
              );
              setCopied(true);
            } catch {
              setManual(true);
            }
          }}
        >
          {copied ? <Check size={15} /> : <Copy size={15} />}
          {copied ? "已复制" : "复制凭据"}
        </button>
        <button className="primary" onClick={onClose}>
          完成
        </button>
      </div>
    </Modal>
  );
}

export function RequestForm({
  accessKey,
  onClose,
}: {
  accessKey: AccessKey;
  onClose: () => void;
}) {
  const { db, run, busy } = useStore();
  const user = useUser()!;
  const [operation, setOperation] = useState<KeyRequest["operation"]>(
    accessKey.mode === "read" ? "download" : "upload",
  );
  const [result, setResult] = useState<AuditEvent>();
  const [error, setError] = useState("");
  const bucket = db.buckets.find((item) => item.id === accessKey.bucketId);
  const prefix = accessKey.prefix.replace(/\/$/, "");
  const files =
    keyStatus(accessKey) === "active" &&
    bucket?.enabled &&
    grantFor(db, user, bucket.id).read &&
    accessKey.mode !== "write"
      ? db.files.filter(
          (file) =>
            file.bucketId === bucket.id &&
            (!prefix || file.key.startsWith(prefix + "/")) &&
            file.inspection === "passed",
        )
      : [];
  const exampleRule =
    accessKey.policy?.kind === "header" &&
    db.headerRules.find(
      (rule) => rule.enabled && accessKey.policy?.ruleIds.includes(rule.id),
    );
  const exampleHex =
    exampleRule && exampleRule.offset <= 4096
      ? "00 ".repeat(exampleRule.offset) + exampleRule.signature
      : "";
  const examplePath = (prefix ? prefix + "/" : "") + "sample.bin";
  return (
    <Modal title="模拟 Key 请求" onClose={onClose}>
      <Form
        onSubmit={async (data) => {
          setError("");
          setResult(undefined);
          const request: KeyRequest = {
            operation,
            objectKey: String(data.get("path")),
            protocol: data.get("protocol") as KeyProtocol,
            headerHex: String(data.get("hex") ?? ""),
            text: String(data.get("text") ?? ""),
            modelVerdict: data.get("verdict") === "flag" ? "flag" : "pass",
          };
          await run(
            service
              .simulateKey(user.id, accessKey.id, request)
              .then((next) => {
                setResult(ownKeyEvents(next, user.id, accessKey.id)[0]);
                return next;
              })
              .catch((err: Error) => {
                setError(err.message);
                throw err;
              }),
          );
        }}
      >
        <div className="modal-body">
          <Notice>
            使用样例输入模拟上传或下载。本次仅验证权限与审核策略，结果写入 Key 操作记录。
          </Notice>
          <p className="key-context">
            <strong>{accessKey.note}</strong>
            <br />
            {bucket?.name}/{prefix && prefix + "/"}
          </p>
          <div className="form-grid">
            <Field label="请求操作">
              <select
                value={operation}
                onChange={(event) => {
                  setOperation(event.target.value as KeyRequest["operation"]);
                  setResult(undefined);
                }}
              >
                <option value="upload">上传文件</option>
                <option value="download">下载文件</option>
              </select>
            </Field>
            <Field label="请求协议">
              <select name="protocol" defaultValue={accessKey.protocol}>
                {Object.entries(protocolLabels).map(([value, label]) => (
                  <option value={value} key={value}>
                    {label}
                  </option>
                ))}
              </select>
            </Field>
          </div>
          <Field
            label="桶内对象路径"
            hint="从桶根目录起填写，包含子目录和文件名。"
          >
            <input
              key={operation}
              list={
                operation === "download" && files.length
                  ? "key-files"
                  : undefined
              }
              required
              name="path"
              defaultValue={
                operation === "download"
                  ? (files[0]?.key ?? examplePath)
                  : examplePath
              }
            />
          </Field>
          {operation === "download" && files.length > 0 && (
            <datalist id="key-files">
              {files.map((file) => (
                <option value={file.key} key={file.id} />
              ))}
            </datalist>
          )}
          {operation === "upload" && accessKey.policy?.kind === "header" && (
            <Field label="样例文件头（十六进制）">
              <textarea
                name="hex"
                rows={3}
                defaultValue={exampleHex}
                required
              />
            </Field>
          )}
          {operation === "upload" && accessKey.policy?.kind === "ai" && (
            <>
              <Field label="样例文本或 OCR 内容">
                <textarea
                  rows={3}
                  name="text"
                  placeholder="输入需要进行关键词审核的内容"
                />
              </Field>
              <Field label="模拟模型判定">
                <select name="verdict">
                  <option value="pass">通过</option>
                  <option value="flag">命中风险</option>
                </select>
              </Field>
            </>
          )}
          {result && (
            <div className="key-result" role="status">
              <Notice warning={result.result !== "success"}>
                <strong>
                  {result.result === "success"
                    ? "请求成功"
                    : result.result === "blocked"
                      ? "已拦截"
                      : "请求失败"}
                </strong>{" "}
                · {result.detail}
              </Notice>
              <Link
                to={"/key-activity?keyId=" + encodeURIComponent(accessKey.id)}
              >
                查看此 Key 的操作记录
              </Link>
            </div>
          )}
          {error && (
            <p role="alert" className="key-form-error">
              {error}
            </p>
          )}
        </div>
        <div className="modal-footer">
          <button type="button" onClick={onClose}>
            关闭
          </button>
          <button className="primary" type="submit" disabled={busy}>
            {busy ? "执行中…" : "执行模拟请求"}
          </button>
        </div>
      </Form>
    </Modal>
  );
}
