import { useState } from "react";
import { Link, useSearchParams } from "react-router-dom";
import {
  Badge,
  Field,
  Form,
  Modal,
  Notice,
  PageHeader,
  SaveBar,
  Toggle,
} from "../components";
import { accessModeLabels } from "../domain";
import { SecretDialog, type IssuedCredential } from "../key-forms";
import type { AccessMode } from "../types";
import {
  api,
  keyActive,
  localDateInput,
  requireOk,
  type ServerEvent,
  type ServerKey,
  type ServerRule,
  useAction,
  useResource,
} from "./api";
import { Feedback, Table } from "./shared";
import type { LiveProps } from "./workspace";

export function LiveKeys(props: LiveProps) {
  const { revision, refresh } = props;
  const buckets = props.buckets.filter((b) => b.enabled && !!b.access);
  const keys = useResource<{ keys: ServerKey[] }>("/keys", revision);
  const [params] = useSearchParams();
  const [creating, setCreating] = useState(!!params.get("bucketId"));
  const [editing, setEditing] = useState<ServerKey>();
  const [detail, setDetail] = useState<ServerKey>();
  const [probe, setProbe] = useState<ServerKey>();
  const [connection, setConnection] = useState<ServerKey>();
  const [issued, setIssued] = useState<IssuedCredential>();
  const [revoke, setRevoke] = useState<ServerKey>();
  const action = useAction();
  return (
    <>
      <PageHeader
        title="访问 Key"
        description="每个 Key 绑定一个桶或子目录。S3 客户端使用签名请求，Web 端使用单次票据。"
      >
        <button
          className="primary"
          onClick={() => setCreating(true)}
          disabled={!buckets.length}
        >
          创建访问 Key
        </button>
      </PageHeader>
      <Table
        headers={[
          "Key / 备注",
          "授权范围",
          "权限 / 协议",
          "上传审核",
          "到期时间",
          "状态",
          "操作",
        ]}
        error={keys.error}
        loading={!keys.data}
        empty={!keys.data?.keys?.length ? "尚未创建访问 Key" : undefined}
      >
        {(keys.data?.keys ?? []).map((key) => (
          <tr key={key.id}>
            <td>
              <strong>{key.note}</strong>
              <small className="cell-small mono">{key.id}</small>
            </td>
            <td>
              {buckets.find((b) => b.id === key.bucketId)?.name ?? key.bucketId}
              /{key.prefix}
            </td>
            <td>
              {accessModeLabels[key.mode]}
              <small className="cell-small">
                {key.protocol === "s3" ? "S3" : "HTTP POST"}
              </small>
            </td>
            <td>
              {key.mode === "read"
                ? "—"
                : key.inspection === "ai"
                  ? "AI + 关键词"
                  : "文件头"}
            </td>
            <td>{new Date(key.expiresAt).toLocaleString()}</td>
            <td>
              <Badge tone={keyActive(key) ? "success" : "neutral"}>
                {key.revokedAt ? "已撤销" : keyActive(key) ? "有效" : "已过期"}
              </Badge>
            </td>
            <td>
              <div className="button-row">
                <button onClick={() => setDetail(key)}>详情</button>
                {keyActive(key) && (
                  <>
                    {key.protocol === "s3" ? (
                      <button onClick={() => setConnection(key)}>
                        S3 接入
                      </button>
                    ) : (
                      <Link
                        to={
                          "/live/transfer?keyId=" + encodeURIComponent(key.id)
                        }
                      >
                        传输文件
                      </Link>
                    )}
                    <button onClick={() => setEditing(key)}>编辑</button>
                    <button onClick={() => setRevoke(key)}>撤销</button>
                  </>
                )}
                <Link to={"/live/audits?keyId=" + encodeURIComponent(key.id)}>
                  记录
                </Link>
              </div>
            </td>
          </tr>
        ))}
      </Table>
      {(creating || editing) && buckets.length > 0 && (
        <IssueKey
          {...props}
          buckets={buckets}
          existing={editing}
          initialBucket={params.get("bucketId") ?? ""}
          close={() => {
            setCreating(false);
            setEditing(undefined);
          }}
          issued={(value) => {
            setIssued(value);
            setCreating(false);
            refresh();
          }}
        />
      )}
      {detail && (
        <Modal title="访问 Key 详情" onClose={() => setDetail(undefined)}>
          <div className="modal-body">
            <dl className="details">
              {Object.entries({
                "Key ID": detail.id,
                备注: detail.note,
                授权范围:
                  (buckets.find((b) => b.id === detail.bucketId)?.name ??
                    detail.bucketId) +
                  "/" +
                  detail.prefix,
                权限: accessModeLabels[detail.mode],
                协议: detail.protocol === "s3" ? "S3" : "HTTP POST",
                上传审核:
                  detail.mode === "read"
                    ? "—"
                    : detail.inspection === "ai"
                      ? "AI + 关键词"
                      : "文件头",
                规则:
                  (detail.inspection === "ai"
                    ? detail.promptIds
                    : detail.ruleIds
                  )?.join("、") || "—",
                过期时间: new Date(detail.expiresAt).toLocaleString(),
              }).map(([k, v]) => (
                <div className="detail-pair" key={k}>
                  <dt>{k}</dt>
                  <dd>{v}</dd>
                </div>
              ))}
            </dl>
          </div>
          <div className="modal-footer">
            <Link
              className="button"
              to={"/live/audits?keyId=" + encodeURIComponent(detail.id)}
            >
              操作记录
            </Link>
            <button
              className="primary"
              onClick={() => {
                setProbe(detail);
                setDetail(undefined);
              }}
            >
              验证请求
            </button>
          </div>
        </Modal>
      )}
      {probe && <KeyProbe entry={probe} close={() => setProbe(undefined)} />}
      {connection && (
        <Modal title="S3 客户端接入" onClose={() => setConnection(undefined)}>
          <div className="modal-body">
            <Field label="Endpoint">
              <input
                readOnly
                value={new URL("/s3", window.location.origin).href}
              />
            </Field>
            <Field label="存储桶">
              <input
                readOnly
                value={
                  buckets.find((b) => b.id === connection.bucketId)?.name ??
                  connection.bucketId
                }
              />
            </Field>
            <p>
              使用路径寻址和 AWS Signature V4 签名。凭据为该 Key 的 ID
              与签发时保存的 Secret。
              {connection.prefix && "限定目录为 " + connection.prefix + "/。"}
            </p>
          </div>
          <div className="modal-footer">
            <button onClick={() => setConnection(undefined)}>关闭</button>
          </div>
        </Modal>
      )}
      {issued && (
        <SecretDialog
          credentials={issued}
          onClose={() => setIssued(undefined)}
        />
      )}
      {revoke && (
        <Modal title="撤销访问 Key" onClose={() => setRevoke(undefined)}>
          <div className="modal-body">
            <p>确认撤销「{revoke.note}」？该 Key 的后续文件请求将被拒绝。</p>
            <Feedback error={action.error} />
          </div>
          <div className="modal-footer">
            <button onClick={() => setRevoke(undefined)}>取消</button>
            <button
              disabled={action.busy}
              onClick={() =>
                void action.run(async () => {
                  await api("/keys/" + encodeURIComponent(revoke.id), "DELETE");
                  setRevoke(undefined);
                  refresh();
                })
              }
            >
              确认撤销
            </button>
          </div>
        </Modal>
      )}
    </>
  );
}
function IssueKey({
  buckets,
  revision,
  initialBucket,
  existing,
  close,
  issued,
  refresh,
}: LiveProps & {
  initialBucket: string;
  existing?: ServerKey;
  close: () => void;
  issued: (credential: IssuedCredential) => void;
}) {
  const [bid, setBid] = useState(existing?.bucketId ?? initialBucket);
  const bucket = buckets.find((b) => b.id === bid) ?? buckets[0];
  const [requested, setRequested] = useState<AccessMode>(
    existing?.mode ?? "read",
  );
  const mode =
    existing?.mode ??
    (bucket.access === "readwrite" ? requested : bucket.access);
  const [protocol, setProtocol] = useState<ServerKey["protocol"]>(
    existing?.protocol ?? "post",
  );
  const [inspection, setInspection] = useState<"header" | "ai">(
    existing?.inspection === "ai" ? "ai" : "header",
  );
  const [ids, setIds] = useState<string[]>(
    existing?.inspection === "ai"
      ? (existing?.promptIds ?? [])
      : (existing?.ruleIds ?? []),
  );
  const rules = useResource<{ rules: ServerRule[] }>("/rules", revision);
  const prompts = useResource<{
    prompts: { id: string; name: string; enabled: boolean }[];
  }>("/prompts", revision);
  const candidates =
    inspection === "ai" ? prompts.data?.prompts : rules.data?.rules;
  const available = (candidates ?? []).filter((row) => row.enabled);
  const pendingRules = !candidates && mode !== "read";
  const action = useAction();
  const complete = () => {
    if (!action.busy) close();
  };
  const initialTime = existing
    ? localDateInput(new Date(existing.expiresAt))
    : undefined;
  return (
    <Modal
      title={existing ? "编辑 Key 配置" : "创建访问 Key"}
      onClose={complete}
    >
      <Form
        onSubmit={(form) =>
          void action.run(async () => {
            if (
              mode !== "read" &&
              (!ids.length ||
                ids.some((id) => !available.some((r) => r.id === id)))
            )
              throw new Error(
                "请至少选择一条可用的审核规则，并取消不可用的规则。",
              );
            const expiration = String(form.get("expiresAt"));
            const mutable = {
              expiresAt:
                existing && expiration === initialTime
                  ? existing.expiresAt
                  : new Date(expiration).toISOString(),
              note: String(form.get("note")).trim(),
              inspection: mode === "read" ? "" : inspection,
              ruleIds: mode !== "read" && inspection === "header" ? ids : [],
              promptIds: mode !== "read" && inspection === "ai" ? ids : [],
            };
            if (existing) {
              await api(
                "/keys/" + encodeURIComponent(existing.id),
                "PUT",
                mutable,
              );
              close();
              refresh();
              return;
            }
            const result = await api<{ key: ServerKey; secret: string }>(
              "/keys",
              "POST",
              {
                ...mutable,
                bucketId: bucket.id,
                prefix: String(form.get("prefix")).trim(),
                mode,
                protocol,
              },
            );
            issued({ id: result.key.id, secret: result.secret });
          })
        }
      >
        <div className="modal-body">
          <Field label="备注">
            <input
              required
              name="note"
              maxLength={200}
              defaultValue={existing?.note}
            />
          </Field>
          <div className="form-grid">
            <Field label="存储桶">
              <select
                value={bucket.id}
                disabled={!!existing}
                onChange={(e) => setBid(e.target.value)}
              >
                {buckets.map((b) => (
                  <option value={b.id} key={b.id}>
                    {b.name}
                  </option>
                ))}
              </select>
            </Field>
            <Field label="子目录" hint="留空授权整个桶。">
              <input
                name="prefix"
                disabled={!!existing}
                defaultValue={existing?.prefix}
                placeholder="products/images"
              />
            </Field>
          </div>
          <div className="form-grid">
            <Field label="Key 权限">
              <select
                disabled={!!existing}
                value={mode}
                onChange={(e) => setRequested(e.target.value as AccessMode)}
              >
                {Object.entries(accessModeLabels)
                  .filter(
                    ([v]) =>
                      bucket.access === "readwrite" ||
                      bucket.access === v ||
                      existing?.mode === v,
                  )
                  .map(([v, l]) => (
                    <option key={v} value={v}>
                      {l}
                    </option>
                  ))}
              </select>
            </Field>
            <Field label="协议">
              <select
                disabled={!!existing}
                value={protocol}
                onChange={(e) =>
                  setProtocol(e.target.value as ServerKey["protocol"])
                }
              >
                <option value="post">HTTP POST · Web 端</option>
                <option value="s3">S3 · 服务端</option>
              </select>
            </Field>
          </div>
          <Field label="过期时间">
            <input
              type="datetime-local"
              name="expiresAt"
              min={localDateInput(new Date())}
              required
              defaultValue={
                initialTime ??
                localDateInput(new Date(Date.now() + 30 * 86400000))
              }
            />
          </Field>
          {mode !== "read" && (
            <>
              <Field label="上传审核机制">
                <select
                  value={inspection}
                  onChange={(e) => {
                    setInspection(e.target.value as "header" | "ai");
                    setIds([]);
                  }}
                >
                  <option value="header">文件头审核</option>
                  <option value="ai">AI + 关键词审核</option>
                </select>
              </Field>
              <fieldset>
                <legend>
                  {inspection === "ai" ? "审核提示词" : "允许的文件头"}
                </legend>
                {available.map((row) => (
                  <Toggle
                    label={row.name}
                    key={row.id}
                    checked={ids.includes(row.id)}
                    onChange={(on) =>
                      setIds((prev) =>
                        on
                          ? [...prev, row.id]
                          : prev.filter((id) => id !== row.id),
                      )
                    }
                  />
                ))}
                {!pendingRules &&
                  ids
                    .filter((id) => !available.some((r) => r.id === id))
                    .map((id) => (
                      <Toggle
                        key={id}
                        label={
                          (candidates?.find((r) => r.id === id)?.name ?? id) +
                          "（已停用）"
                        }
                        checked
                        onChange={() =>
                          setIds((prev) => prev.filter((v) => v !== id))
                        }
                      />
                    ))}
                {!available.length && (
                  <p>
                    {(inspection === "ai" ? prompts.error : rules.error) ||
                      (pendingRules
                        ? "正在加载规则…"
                        : "暂无可用规则，请联系管理员配置。")}
                  </p>
                )}
              </fieldset>
            </>
          )}
          <Feedback {...action} />
        </div>
        <SaveBar
          onClose={complete}
          busy={action.busy || pendingRules}
          text={existing ? "保存配置" : "签发 Key"}
        />
      </Form>
    </Modal>
  );
}

function KeyProbe({ entry, close }: { entry: ServerKey; close: () => void }) {
  const [op, setOp] = useState(entry.mode === "read" ? "download" : "upload");
  const [result, setResult] = useState<{ result: string; detail: string }>();
  const action = useAction();
  return (
    <Modal title="验证 Key 请求" onClose={close}>
      <Form
        onSubmit={(data) =>
          void action.run(async () => {
            setResult(undefined);
            setResult(
              await api<{ result: string; detail: string }>(
                "/keys/" + entry.id + "/check",
                "POST",
                {
                  operation: op,
                  protocol: data.get("protocol"),
                  path: data.get("path"),
                  headerHex: String(data.get("hex") ?? ""),
                  text: String(data.get("text") ?? ""),
                },
              ),
            );
          })
        }
      >
        <div className="modal-body">
          <Notice>
            验证会按当前授权和审核配置写入操作记录。此操作仅检查请求。
          </Notice>
          <Field label="接入协议">
            <select name="protocol" defaultValue={entry.protocol}>
              <option value="s3">S3</option>
              <option value="post">HTTP POST</option>
            </select>
          </Field>
          <Field label="操作">
            <select value={op} onChange={(e) => setOp(e.target.value)}>
              <option value="upload">上传</option>
              <option value="download">下载</option>
            </select>
          </Field>
          <Field label="对象路径">
            <input
              required
              name="path"
              defaultValue={(entry.prefix ? entry.prefix + "/" : "") + "sample"}
            />
          </Field>
          {op === "upload" &&
            (entry.inspection === "ai" ? (
              <Field label="核查文本">
                <textarea name="text" />
              </Field>
            ) : (
              <Field label="文件头（十六进制）">
                <input name="hex" placeholder="例如，89 50 4E 47 0D 0A 1A 0A" />
              </Field>
            ))}
          {result && (
            <Notice warning={result.result !== "success"}>
              {result.result === "success" ? "验证通过" : "已拦截"} ·{" "}
              {result.detail}
            </Notice>
          )}
          <Feedback {...action} />
        </div>
        <SaveBar busy={action.busy} text="执行验证" onClose={close} />
      </Form>
    </Modal>
  );
}

export function LiveTransfers({ revision, buckets, refresh }: LiveProps) {
  const [params] = useSearchParams();
  const wantPath = params.get("path") ?? "";
  const keys = useResource<{ keys: ServerKey[] }>("/keys", revision);
  const [chosen, setChosen] = useState(params.get("keyId") ?? "");
  const [desiredOp, setDesiredOp] = useState(
    params.get("operation") === "download" ? "download" : "upload",
  );
  const possible = (keys.data?.keys ?? []).filter((key) => {
    const bucket = buckets.find((b) => b.id === key.bucketId);
    if (key.protocol !== "post" || !keyActive(key) || !bucket?.enabled)
      return false;
    if (
      params.get("bucketId") &&
      (key.bucketId !== params.get("bucketId") ||
        key.mode === "write" ||
        bucket.access === "write" ||
        (key.prefix && !wantPath.startsWith(key.prefix + "/")))
    )
      return false;
    return (
      (key.mode !== "read" && bucket.access !== "read") ||
      (key.mode !== "write" && bucket.access !== "write")
    );
  });
  const key = chosen
    ? possible.find((entry) => entry.id === chosen)
    : possible[0];
  const bucket = buckets.find((b) => b.id === key?.bucketId);
  const canUpload = key?.mode !== "read" && bucket?.access !== "read";
  const canDownload = key?.mode !== "write" && bucket?.access !== "write";
  const op =
    desiredOp === "download"
      ? canDownload
        ? "download"
        : "upload"
      : canUpload
        ? "upload"
        : "download";
  const [path, setPath] = useState(wantPath);
  const action = useAction();
  return (
    <>
      <PageHeader
        title="文件传输"
        description="按所选 Key 为单个对象申请一次性授权，再上传或下载文件。"
      />
      {keys.error && <Notice warning>{keys.error}</Notice>}
      {!keys.data && !keys.error && <p role="status">正在加载可用 Key…</p>}
      {keys.data &&
        (!key ? (
          <Notice>
            当前范围没有可用 Key。
            <Link
              to={
                "/live/keys" +
                (params.get("bucketId")
                  ? "?bucketId=" + encodeURIComponent(params.get("bucketId")!)
                  : "")
              }
            >
              前往签发
            </Link>
          </Notice>
        ) : (
          <section className="panel">
            <Form
              onSubmit={(form) =>
                void action.run(
                  async () => {
                    const file = form.get("file");
                    if (op === "upload" && !(file instanceof File))
                      throw new Error("请选择上传文件。");
                    const { token } = await api<{ token: string }>(
                      "/tickets",
                      "POST",
                      { keyId: key.id, path, operation: op },
                    );
                    const response = await fetch("/api/v1/transfer", {
                      method: "POST",
                      credentials: "omit",
                      headers: {
                        Authorization: "Bearer " + token,
                        "Content-Type": "application/octet-stream",
                      },
                      body: op === "upload" ? (file as File) : undefined,
                    });
                    await requireOk(response);
                    if (op === "download") {
                      const blob = URL.createObjectURL(await response.blob());
                      const a = document.createElement("a");
                      a.href = blob;
                      a.download = path.split("/").pop() || "download";
                      document.body.append(a);
                      a.click();
                      a.remove();
                      setTimeout(() => URL.revokeObjectURL(blob), 60000);
                    }
                    refresh();
                  },
                  op === "upload"
                    ? "文件已通过审核并写入桶。"
                    : "已开始下载文件。",
                )
              }
            >
              <div className="panel-body live-transfer">
                <Field label="访问 Key">
                  <select
                    value={key.id}
                    onChange={(e) => {
                      setChosen(e.target.value);
                      setPath(wantPath);
                    }}
                  >
                    {possible.map((k) => (
                      <option key={k.id} value={k.id}>
                        {k.note} · {k.id}
                      </option>
                    ))}
                  </select>
                </Field>
                <p className="muted">
                  授权范围　{bucket?.name}/{key.prefix}　·　
                  {accessModeLabels[key.mode]}
                </p>
                <Field label="操作">
                  <select
                    value={op}
                    onChange={(e) => setDesiredOp(e.target.value)}
                  >
                    {canUpload && <option value="upload">上传文件</option>}
                    {canDownload && <option value="download">下载文件</option>}
                  </select>
                </Field>
                {op === "upload" && (
                  <Field label="上传文件">
                    <input
                      key={key.id}
                      required
                      type="file"
                      name="file"
                      onChange={(e) => {
                        const name = e.target.files?.[0]?.name;
                        if (name)
                          setPath((key.prefix ? key.prefix + "/" : "") + name);
                      }}
                    />
                  </Field>
                )}
                <Field label="桶内对象路径">
                  <input
                    required
                    value={path}
                    placeholder={
                      (key.prefix ? key.prefix + "/" : "") + "filename"
                    }
                    onChange={(e) => setPath(e.target.value)}
                  />
                </Field>
                <button className="primary" disabled={action.busy}>
                  {action.busy
                    ? "传输中…"
                    : op === "upload"
                      ? "上传文件"
                      : "下载文件"}
                </button>
              </div>
            </Form>
          </section>
        ))}
      <Feedback {...action} />
    </>
  );
}
export function LiveAudits({ revision }: LiveProps) {
  const [params, setParams] = useSearchParams();
  const keyId = params.get("keyId") ?? "";
  const events = useResource<{ events: ServerEvent[] }>(
    "/audits" + (keyId ? "?keyId=" + encodeURIComponent(keyId) : ""),
    revision,
  );
  return (
    <>
      <PageHeader title="操作记录" />
      <Form
        onSubmit={(data) => {
          const value = String(data.get("id")).trim();
          setParams(value ? { keyId: value } : {});
        }}
      >
        <div className="toolbar standalone">
          <input
            aria-label="按 Key ID 筛选"
            name="id"
            key={keyId}
            defaultValue={keyId}
            placeholder="按 Key ID 筛选"
          />
          <button>筛选</button>
        </div>
      </Form>
      <Table
        headers={["时间", "操作人", "操作", "目标", "结果", "说明"]}
        error={events.error}
        loading={!events.data}
        empty={!events.data?.events?.length ? "没有匹配的记录" : undefined}
      >
        {(events.data?.events ?? []).map((e) => (
          <tr key={e.id}>
            <td>{new Date(e.at).toLocaleString()}</td>
            <td>{e.actor}</td>
            <td>{e.action}</td>
            <td>{e.target}</td>
            <td>
              <Badge tone={e.result === "success" ? "success" : "warning"}>
                {(
                  {
                    success: "成功",
                    failure: "失败",
                    blocked: "拦截",
                  } as Record<string, string>
                )[e.result] ?? e.result}
              </Badge>
            </td>
            <td>{e.detail}</td>
          </tr>
        ))}
      </Table>
    </>
  );
}
