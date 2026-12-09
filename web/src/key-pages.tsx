import { useEffect, useState } from "react";
import { Link, useSearchParams } from "react-router-dom";
import { History, KeyRound, Plus } from "lucide-react";
import {
  Badge,
  Empty,
  Modal,
  PageHeader,
  SearchInput,
  Select,
} from "./components";
import { accessModeLabels, formatDate } from "./domain";
import {
  keyStatus,
  ownKeys,
  ownKeyEvents,
  type AccessKey,
} from "./access-keys";
import {
  availableBuckets,
  KeyForm,
  policyLabels,
  protocolLabels,
  RequestForm,
  SecretDialog,
  type IssuedCredential,
} from "./key-forms";
import { service } from "./service";
import { useStore, useUser } from "./store";
import type { AuditEvent } from "./types";
import "./key-pages.css";

const statusLabels = { active: "有效", expired: "已过期", revoked: "已撤销" };
const resultLabels = { success: "成功", blocked: "已拦截", failure: "失败" };
const dateTime = new Intl.DateTimeFormat("zh-CN", {
  dateStyle: "medium",
  timeStyle: "short",
});
function keyDate(value: string) {
  return dateTime.format(new Date(value));
}
function activityUrl(id: string) {
  return "/key-activity?keyId=" + encodeURIComponent(id);
}
function KeyStatus({ accessKey }: { accessKey: AccessKey }) {
  const status = keyStatus(accessKey);
  return (
    <Badge
      tone={
        status === "active"
          ? "success"
          : status === "expired"
            ? "warning"
            : "neutral"
      }
    >
      <span className="status-dot" />
      {statusLabels[status]}
    </Badge>
  );
}

type KeyAction = {
  kind: "detail" | "simulate" | "revoke" | "edit";
  id: string;
};
export function KeyPage() {
  const user = useUser()!;
  return <UserKeyPage key={user.id} />;
}
function UserKeyPage() {
  const { db, run, busy } = useStore();
  const user = useUser()!;
  const [params, setParams] = useSearchParams();
  const buckets = availableBuckets(db, user);
  const keys = ownKeys(db, user.id);
  const [creating, setCreating] = useState(
    !!params.get("bucketId") &&
      buckets.some((bucket) => bucket.id === params.get("bucketId")),
  );
  const [issued, setIssued] = useState<IssuedCredential>();
  const [action, setAction] = useState<KeyAction>();
  const [query, setQuery] = useState("");
  const [stateFilter, setStateFilter] = useState("all");
  const [now, setNow] = useState(Date.now);
  const nextExpiry = keys.reduce((first, key) => {
    const at = Date.parse(key.expiresAt);
    return !key.revokedAt && at > now && at < first ? at : first;
  }, Infinity);
  useEffect(() => {
    if (!Number.isFinite(nextExpiry)) return;
    const timer = window.setTimeout(
      () => setNow(Date.now()),
      Math.max(1, Math.min(nextExpiry - Date.now() + 1, 2147483647)),
    );
    return () => window.clearTimeout(timer);
  }, [nextExpiry, now]);
  const bucketName = (key: AccessKey) =>
    db.buckets.find((bucket) => bucket.id === key.bucketId)?.name ??
    key.bucketId;
  const filtered = keys.filter(
    (key) =>
      [key.id, key.note, bucketName(key), key.prefix].some((value) =>
        value.toLowerCase().includes(query.trim().toLowerCase()),
      ) &&
      (stateFilter === "all" || keyStatus(key) === stateFilter),
  );
  const current = keys.find((key) => action?.id === key.id);
  const closeForm = () => {
    setCreating(false);
    setAction(undefined);
    if (params.has("bucketId")) setParams({}, { replace: true });
  };
  return (
    <>
      <PageHeader
        title="访问 Key"
        description="为服务端或 Web 应用签发凭据，将访问范围限定到一个桶或子目录。"
      >
        <Link to="/key-activity" className="button">
          <History size={15} />
          操作记录
        </Link>
        <button
          className="primary"
          disabled={!buckets.length}
          onClick={() => setCreating(true)}
        >
          <Plus size={16} />
          创建访问 Key
        </button>
      </PageHeader>
      <section className="panel">
        <div className="toolbar">
          <SearchInput
            value={query}
            onChange={setQuery}
            placeholder="搜索 Key、备注、桶或子目录"
          />
          <Select
            label="Key 状态"
            value={stateFilter}
            onChange={setStateFilter}
            options={[
              { value: "all", label: "全部状态" },
              ...Object.entries(statusLabels).map(([value, label]) => ({
                value,
                label,
              })),
            ]}
          />
          <span className="toolbar-count">{filtered.length} 个 Key</span>
        </div>
        {filtered.length > 0 ? (
          <div className="table-wrap">
            <table>
              <thead>
                <tr>
                  <th>访问 Key</th>
                  <th>授权范围</th>
                  <th>接入协议</th>
                  <th>上传审核</th>
                  <th>到期时间</th>
                  <th>状态</th>
                  <th>操作</th>
                </tr>
              </thead>
              <tbody>
                {filtered.map((key) => (
                  <tr key={key.id}>
                    <td>
                      <div className="name-cell">
                        <span className="bucket-icon">
                          <KeyRound size={17} />
                        </span>
                        <div className="key-name">
                          <strong title={key.note}>{key.note}</strong>
                          <small className="mono" title={key.id}>
                            {key.id}
                          </small>
                        </div>
                      </div>
                    </td>
                    <td>
                      <div
                        className="key-scope"
                        title={bucketName(key) + "/" + key.prefix}
                      >
                        {bucketName(key)}/{key.prefix}
                      </div>
                      <small className="cell-small">
                        {accessModeLabels[key.mode]}
                      </small>
                    </td>
                    <td>
                      <Badge>{protocolLabels[key.protocol]}</Badge>
                    </td>
                    <td>{key.policy ? policyLabels[key.policy.kind] : "—"}</td>
                    <td>{keyDate(key.expiresAt)}</td>
                    <td>
                      <KeyStatus accessKey={key} />
                    </td>
                    <td>
                      <div className="key-action-links">
                        <button
                          onClick={() =>
                            setAction({ kind: "detail", id: key.id })
                          }
                        >
                          详情
                        </button>
                        <Link to={activityUrl(key.id)}>记录</Link>
                      </div>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        ) : (
          <Empty
            title={keys.length ? "没有匹配的访问 Key" : "还没有访问 Key"}
            description={
              keys.length
                ? "调整搜索词或状态，再试一次。"
                : buckets.length
                  ? "创建第一个 Key，选择桶、访问权限和接入协议。"
                  : "获得桶的读或写权限后即可签发 Key。"
            }
          />
        )}
      </section>
      {(creating || (action?.kind === "edit" && current)) && (
        <KeyForm
          buckets={buckets}
          initialBucketId={params.get("bucketId") ?? undefined}
          initialPrefix={params.get("prefix") ?? ""}
          existing={action?.kind === "edit" ? current : undefined}
          onClose={closeForm}
          onIssue={(credentials) => {
            closeForm();
            setIssued(credentials);
          }}
        />
      )}
      {issued && (
        <SecretDialog
          credentials={issued}
          onClose={() => setIssued(undefined)}
        />
      )}
      {action?.kind === "detail" && current && (
        <Modal title="访问 Key 详情" onClose={() => setAction(undefined)}>
          <div className="modal-body">
            <dl className="details">
              <dt>Access Key ID</dt>
              <dd className="mono">{current.id}</dd>
              <dt>备注</dt>
              <dd>{current.note}</dd>
              <dt>状态</dt>
              <dd>
                <KeyStatus accessKey={current} />
              </dd>
              <dt>授权范围</dt>
              <dd>
                {bucketName(current)}/{current.prefix}
              </dd>
              <dt>Key 权限</dt>
              <dd>{accessModeLabels[current.mode]}</dd>
              <dt>接入协议</dt>
              <dd>{protocolLabels[current.protocol]}</dd>
              <dt>上传审核</dt>
              <dd>
                {current.policy
                  ? policyLabels[current.policy.kind]
                  : "只读 Key 无上传审核"}
              </dd>
              {current.policy && (
                <>
                  <dt>已选规则</dt>
                  <dd>
                    {current.policy.ruleIds
                      .map(
                        (id) =>
                          (current.policy?.kind === "header"
                            ? db.headerRules
                            : db.promptRules
                          ).find((rule) => rule.id === id)?.name ?? id,
                      )
                      .join("、")}
                  </dd>
                </>
              )}
              <dt>创建时间</dt>
              <dd>{keyDate(current.createdAt)}</dd>
              <dt>过期时间</dt>
              <dd>{keyDate(current.expiresAt)}</dd>
              {current.revokedAt && (
                <>
                  <dt>撤销时间</dt>
                  <dd>{keyDate(current.revokedAt)}</dd>
                </>
              )}
              <dt>历史记录</dt>
              <dd>
                <Link to={activityUrl(current.id)}>查看此 Key 的操作记录</Link>
              </dd>
            </dl>
          </div>
          <div className="modal-footer">
            {keyStatus(current) === "active" && (
              <>
                <button
                  onClick={() => setAction({ kind: "revoke", id: current.id })}
                >
                  撤销 Key
                </button>
                <button
                  onClick={() => setAction({ kind: "edit", id: current.id })}
                >
                  编辑配置
                </button>
              </>
            )}
            <button
              className="primary"
              onClick={() => setAction({ kind: "simulate", id: current.id })}
            >
              模拟请求
            </button>
          </div>
        </Modal>
      )}
      {action?.kind === "simulate" && current && (
        <RequestForm accessKey={current} onClose={() => setAction(undefined)} />
      )}
      {action?.kind === "revoke" && current && (
        <Modal title="撤销此访问 Key？" onClose={() => setAction(undefined)}>
          <div className="modal-body">
            <p>
              撤销后，使用「{current.note}
              」的请求将被拒绝。已产生的操作记录仍可查看。
            </p>
          </div>
          <div className="modal-footer">
            <button disabled={busy} onClick={() => setAction(undefined)}>
              取消
            </button>
            <button
              disabled={busy}
              onClick={async () => {
                if (
                  await run(
                    service.revokeKey(user.id, current.id),
                    "访问 Key 已撤销",
                  )
                )
                  setAction(undefined);
              }}
            >
              确认撤销
            </button>
          </div>
        </Modal>
      )}
    </>
  );
}

export function KeyActivityPage() {
  const user = useUser()!;
  return <KeyActivity key={user.id} />;
}
function KeyActivity() {
  const { db } = useStore();
  const user = useUser()!;
  const [params, setParams] = useSearchParams();
  const selectedId = params.get("keyId") ?? "";
  const keys = ownKeys(db, user.id);
  const [resultFilter, setResultFilter] = useState("all");
  const [query, setQuery] = useState("");
  const [detail, setDetail] = useState<AuditEvent>();
  const [page, setPage] = useState(1);
  const records = ownKeyEvents(db, user.id, selectedId || undefined).filter(
    (event) =>
      (resultFilter === "all" || event.result === resultFilter) &&
      [event.action, event.target, event.keyId, event.detail].some((text) =>
        text?.toLowerCase().includes(query.trim().toLowerCase()),
      ),
  );
  const pageSize = 12;
  const pages = Math.max(1, Math.ceil(records.length / pageSize));
  const current = Math.min(page, pages);
  return (
    <>
      <PageHeader
        title="Key 操作记录"
        description="查询自己签发的 Key 的上传、下载和审核结果。"
      >
        <Link className="button" to="/keys">
          <KeyRound size={15} />
          管理访问 Key
        </Link>
      </PageHeader>
      <section className="panel">
        <div className="toolbar">
          <SearchInput
            value={query}
            onChange={(value) => {
              setPage(1);
              setQuery(value);
            }}
            placeholder="搜索对象路径、操作或 Key"
          />
          <Select
            label="访问 Key"
            value={selectedId}
            onChange={(id) => {
              setPage(1);
              setParams(id ? { keyId: id } : {});
            }}
            options={[
              { value: "", label: "我的全部 Key" },
              ...keys.map((key) => ({
                value: key.id,
                label: key.note + " · " + key.id.slice(-8),
              })),
              ...(selectedId && !keys.some((key) => key.id === selectedId)
                ? [{ value: selectedId, label: "无可访问记录的 Key" }]
                : []),
            ]}
          />
          <Select
            label="操作结果"
            value={resultFilter}
            onChange={(value) => {
              setPage(1);
              setResultFilter(value);
            }}
            options={[
              { value: "all", label: "全部结果" },
              ...Object.entries(resultLabels).map(([value, label]) => ({
                value,
                label,
              })),
            ]}
          />
        </div>
        <div className="table-wrap">
          <table>
            <thead>
              <tr>
                <th>时间</th>
                <th>访问 Key</th>
                <th>操作</th>
                <th>目标</th>
                <th>结果</th>
                <th>详情</th>
              </tr>
            </thead>
            <tbody>
              {records
                .slice((current - 1) * pageSize, current * pageSize)
                .map((event) => (
                  <tr key={event.id}>
                    <td>{formatDate(event.at)}</td>
                    <td>
                      <strong>
                        {keys.find((key) => key.id === event.keyId)?.note ??
                          "访问 Key"}
                      </strong>
                      <small className="cell-small mono">{event.keyId}</small>
                    </td>
                    <td>{event.action}</td>
                    <td className="truncate-cell" title={event.target}>
                      {event.target}
                    </td>
                    <td>
                      <Badge
                        tone={
                          event.result === "success"
                            ? "success"
                            : event.result === "blocked"
                              ? "warning"
                              : "danger"
                        }
                      >
                        {resultLabels[event.result]}
                      </Badge>
                    </td>
                    <td>
                      <button onClick={() => setDetail(event)}>查看</button>
                    </td>
                  </tr>
                ))}
            </tbody>
          </table>
        </div>
        {!records.length && (
          <Empty
            title="没有匹配的 Key 操作记录"
            description="可以调整筛选条件，或在 Key 详情中发起一次模拟请求。"
          />
        )}
        <div className="table-footer">
          <span>共 {records.length} 条记录</span>
          <div className="pagination">
            <button
              disabled={current === 1}
              onClick={() => setPage(current - 1)}
            >
              上一页
            </button>
            {current} / {pages}
            <button
              disabled={current === pages}
              onClick={() => setPage(current + 1)}
            >
              下一页
            </button>
          </div>
        </div>
      </section>
      {detail && (
        <Modal title="Key 操作详情" onClose={() => setDetail(undefined)}>
          <div className="modal-body">
            <dl className="details">
              {Object.entries({
                "Access Key ID": detail.keyId,
                时间: keyDate(detail.at),
                操作: detail.action,
                目标: detail.target,
                结果: resultLabels[detail.result],
                说明: detail.detail,
                "请求 ID": detail.requestId,
              }).map(([label, value]) => (
                <div className="detail-pair" key={label}>
                  <dt>{label}</dt>
                  <dd>{value}</dd>
                </div>
              ))}
            </dl>
          </div>
          <div className="modal-footer">
            <button onClick={() => setDetail(undefined)}>关闭</button>
          </div>
        </Modal>
      )}
    </>
  );
}
