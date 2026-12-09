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
  const { buckets, revision, refresh } = props;
  const keys = useResource<{ keys: ServerKey[] }>("/keys", revision);
  const [params] = useSearchParams();
  const [creating, setCreating] = useState(!!params.get("bucketId"));
  const [issued, setIssued] = useState<IssuedCredential>();
  const [revoke, setRevoke] = useState<ServerKey>();
  const action = useAction();
  return (
    <>
      <PageHeader
        title="访问 Key"
        description="每个 Key 绑定一个桶或子目录。文件传输使用限时授权。"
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
        headers={["Key / 备注", "授权范围", "权限", "到期时间", "状态", "操作"]}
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
            <td>{accessModeLabels[key.mode]}</td>
            <td>{new Date(key.expiresAt).toLocaleString()}</td>
            <td>
              <Badge tone={keyActive(key) ? "success" : "neutral"}>
                {key.revokedAt ? "已撤销" : keyActive(key) ? "有效" : "已过期"}
              </Badge>
            </td>
            <td>
              <div className="button-row">
                {keyActive(key) && (
                  <>
                    <Link
                      to={"/live/transfer?keyId=" + encodeURIComponent(key.id)}
                    >
                      传输文件
                    </Link>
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
      {creating && buckets.length > 0 && (
        <IssueKey
          {...props}
          initialBucket={params.get("bucketId") ?? ""}
          close={() => setCreating(false)}
          issued={(value) => {
            setIssued(value);
            setCreating(false);
            refresh();
          }}
        />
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
  close,
  issued,
}: LiveProps & {
  initialBucket: string;
  close: () => void;
  issued: (credential: IssuedCredential) => void;
}) {
  const [bid, setBid] = useState(initialBucket);
  const bucket = buckets.find((b) => b.id === bid) ?? buckets[0];
  const [requested, setRequested] = useState<AccessMode>("read");
  const mode = bucket.access === "readwrite" ? requested : bucket.access;
  const rules = useResource<{ rules: ServerRule[] }>("/rules", revision);
  const [ids, setIds] = useState<string[]>([]);
  const action = useAction();
  const available = rules.data?.rules?.filter((rule) => rule.enabled) ?? [];
  return (
    <Modal
      title="创建 HTTP POST 访问 Key"
      onClose={() => {
        if (!action.busy) close();
      }}
    >
      <Form
        onSubmit={(form) =>
          void action.run(async () => {
            if (mode !== "read" && !ids.length)
              throw new Error("请至少选择一种允许上传的文件头。");
            const result = await api<{ key: ServerKey; secret: string }>(
              "/keys",
              "POST",
              {
                bucketId: bucket.id,
                prefix: String(form.get("prefix")).trim(),
                mode,
                protocol: "post",
                ruleIds: mode === "read" ? [] : ids,
                expiresAt: new Date(
                  String(form.get("expiresAt")),
                ).toISOString(),
                note: String(form.get("note")).trim(),
              },
            );
            issued({ id: result.key.id, secret: result.secret });
          })
        }
      >
        <div className="modal-body">
          <Field label="备注">
            <input name="note" required maxLength={200} />
          </Field>
          <Field label="存储桶">
            <select value={bucket.id} onChange={(e) => setBid(e.target.value)}>
              {buckets.map((b) => (
                <option key={b.id} value={b.id}>
                  {b.name}
                </option>
              ))}
            </select>
          </Field>
          <Field label="子目录" hint="留空授权整个桶，填写路径可限定子目录。">
            <input name="prefix" placeholder="如 products/images" />
          </Field>
          <Field label="Key 权限">
            <select
              value={mode}
              onChange={(e) => setRequested(e.target.value as AccessMode)}
            >
              {Object.entries(accessModeLabels)
                .filter(
                  ([v]) => bucket.access === "readwrite" || bucket.access === v,
                )
                .map(([v, label]) => (
                  <option key={v} value={v}>
                    {label}
                  </option>
                ))}
            </select>
          </Field>
          <Field label="过期时间">
            <input
              type="datetime-local"
              required
              name="expiresAt"
              min={localDateInput(new Date())}
              defaultValue={localDateInput(
                new Date(Date.now() + 30 * 86400000),
              )}
            />
          </Field>
          {mode !== "read" && (
            <fieldset>
              <legend>允许的文件头</legend>
              {available.map((rule) => (
                <Toggle
                  key={rule.id}
                  label={rule.name + " · " + rule.mime}
                  checked={ids.includes(rule.id)}
                  onChange={(on) =>
                    setIds((prev) =>
                      on
                        ? [...prev, rule.id]
                        : prev.filter((id) => id !== rule.id),
                    )
                  }
                />
              ))}
              {!available.length && (
                <p>
                  {rules.error ||
                    (rules.data
                      ? "请联系管理员启用文件头规则。"
                      : "正在加载规则…")}
                </p>
              )}
            </fieldset>
          )}
          <Feedback {...action} />
        </div>
        <SaveBar
          onClose={() => {
            if (!action.busy) close();
          }}
          busy={action.busy}
          text="签发 Key"
        />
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
    if (!keyActive(key) || !bucket) return false;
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
