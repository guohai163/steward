import { useState } from "react";
import { Link, useSearchParams } from "react-router-dom";
import {
  AlertTriangle,
  Database,
  FileBox,
  HardDrive,
  Plus,
} from "lucide-react";
import {
  Badge,
  Capacity,
  Field,
  Form,
  Modal,
  Notice,
  PageHeader,
  SearchInput,
  Select,
} from "../components";
import { formatBytes, formatDate } from "../domain";
import { UsageTrend } from "../dashboard";
import type { NotificationSettings } from "../types";
import {
  api,
  useAction,
  useResource,
  type ServerBucket,
  type ServerEvent,
} from "./api";
import { Feedback, Table } from "./shared";
import type { LiveProps } from "./workspace";

type Daily = { date: string; count: number; bytes: number; totalBytes: number };
type Metrics = {
  buckets: ServerBucket[];
  bucketCount: number;
  bytes: number;
  count: number;
  today: Daily;
  trend: Daily[];
  alerts: { id: string; title: string; detail: string; bucketId?: string }[];
};
type Disk = {
  id: string;
  name: string;
  path: string;
  capacity: number;
  free: number;
  used: number;
};
type EventRow = ServerEvent & { ip: string; kind: string };

export function LiveOverview(props: LiveProps) {
  return <Dashboard {...props} monitor={false} />;
}
export function LiveMonitor(props: LiveProps) {
  return <Dashboard {...props} monitor />;
}
function Dashboard({
  revision,
  permissions,
  monitor,
}: LiveProps & { monitor: boolean }) {
  const [days, setDays] = useState(7);
  const [bucket, setBucket] = useState("");
  const [metric, setMetric] = useState<"totalBytes" | "count" | "bytes">(
    "totalBytes",
  );
  const endpoint = monitor ? "/monitor" : "/overview";
  const all = useResource<Metrics>(endpoint + "?days=" + days, revision);
  const selected = useResource<Metrics>(
    bucket
      ? endpoint +
          "?" +
          new URLSearchParams({ days: String(days), bucketId: bucket })
      : "",
    revision,
  );
  const { data, error } = bucket ? selected : all;
  const disks = useResource<{ disks: Disk[] }>("/disks", revision);
  const audit = useResource<{ events: EventRow[] }>(
    !monitor && permissions.includes("audit") ? "/audits?page=1" : "",
    revision,
  );
  const cards = data
    ? [
        { title: "存储桶", value: data.bucketCount, icon: Database },
        { title: "已用空间", value: formatBytes(data.bytes), icon: HardDrive },
        { title: "对象数量", value: data.count, icon: FileBox },
        {
          title: "今日新增",
          value: data.today.count + " 个 · " + formatBytes(data.today.bytes),
          icon: Plus,
        },
      ]
    : [];
  return (
    <>
      <PageHeader
        title={monitor ? "整体监控" : "平台概览"}
        description={
          monitor
            ? "查看各桶容量、每日新增文件及磁盘余量。"
            : "查看平台用量、告警和最近操作。"
        }
      >
        {monitor && (
          <Select
            label="选择存储桶"
            value={bucket}
            onChange={setBucket}
            options={[
              { value: "", label: "全部存储桶" },
              ...(all.data?.buckets ?? []).map((b) => ({
                value: b.id,
                label: b.name,
              })),
            ]}
          />
        )}
      </PageHeader>
      {error && <Notice warning>{error}</Notice>}
      {!data && !error && <p role="status">正在加载用量…</p>}
      {data && (
        <>
          <div className="metrics">
            {cards.map((c) => (
              <div key={c.title} className="metric">
                <div className="metric-label">
                  <c.icon size={17} />
                  {c.title}
                </div>
                <div className="metric-value">{c.value}</div>
              </div>
            ))}
          </div>
          <div className="dashboard-grid">
            <section className="panel trend-panel">
              <div className="panel-heading">
                <h2>用量趋势</h2>
                <div className="segmented">
                  {[7, 30].map((d) => (
                    <button
                      key={d}
                      className={days === d ? "selected" : ""}
                      onClick={() => setDays(d)}
                    >
                      近 {d} 天
                    </button>
                  ))}
                </div>
              </div>
              <div className="chart-options">
                {(["totalBytes", "count", "bytes"] as const).map((k, i) => (
                  <button
                    key={k}
                    className={metric === k ? "active" : ""}
                    onClick={() => setMetric(k)}
                  >
                    {["容量", "新增文件", "新增体积"][i]}
                  </button>
                ))}
              </div>
              <UsageTrend stats={data.trend} metric={metric} />
            </section>
            <section className="panel attention-panel">
              <div className="panel-heading">
                <h2>需要关注</h2>
                <Badge>{data.alerts.length}</Badge>
              </div>
              {data.alerts.length ? (
                data.alerts.map((a) => (
                  <div key={a.id} className="alert-row">
                    <AlertTriangle size={17} />
                    <div>
                      <strong>{a.title}</strong>
                      <p>{a.detail}</p>
                    </div>
                  </div>
                ))
              ) : (
                <p className="panel-body">当前没有告警。</p>
              )}
            </section>
          </div>
          <section>
            <h2>桶用量</h2>
            <Table
              headers={["桶", "存储方式", "文件数", "已用 / 配额", "剩余配额"]}
              empty={!data.buckets.length ? "暂无存储桶" : undefined}
            >
              {data.buckets.map((b) => (
                <tr key={b.id}>
                  <td>{b.name}</td>
                  <td>{b.mode === "local" ? "本地" : "远程代理"}</td>
                  <td>{b.count}</td>
                  <td>
                    <Capacity used={b.used ?? 0} quota={b.quota} />
                  </td>
                  <td>
                    {b.quota
                      ? formatBytes(Math.max(0, b.quota - (b.used ?? 0)))
                      : "未设配额"}
                  </td>
                </tr>
              ))}
            </Table>
          </section>
        </>
      )}
      <h2>本地磁盘</h2>
      <Table
        headers={["磁盘", "物理容量", "已用", "空闲"]}
        error={disks.error}
        loading={!disks.data}
        empty={!disks.data?.disks.length ? "暂无本地磁盘" : undefined}
      >
        {disks.data?.disks.map((d) => (
          <tr key={d.id}>
            <td>{d.name}</td>
            <td>{formatBytes(d.capacity)}</td>
            <td>{formatBytes(d.used)}</td>
            <td>{formatBytes(d.free)}</td>
          </tr>
        ))}
      </Table>
      {!monitor && permissions.includes("audit") && (
        <>
          <h2>最近操作</h2>
          <Table
            headers={["时间", "操作", "目标", "结果"]}
            error={audit.error}
            loading={!audit.data}
            empty={!audit.data?.events.length ? "暂无操作记录" : undefined}
          >
            {audit.data?.events.slice(0, 6).map((e) => (
              <tr key={e.id}>
                <td>{formatDate(e.at)}</td>
                <td>{e.action}</td>
                <td>{e.target}</td>
                <td>{resultLabel(e.result)}</td>
              </tr>
            ))}
          </Table>
          <Link to="/live/admin/audits">查看审计日志</Link>
        </>
      )}
    </>
  );
}
function resultLabel(raw: string) {
  return (
    (
      { success: "成功", failure: "失败", blocked: "已拦截" } as Record<
        string,
        string
      >
    )[raw] ?? raw
  );
}
export function LiveAuditLog({
  revision,
  mine = false,
}: LiveProps & { mine?: boolean }) {
  const [params, setParams] = useSearchParams();
  const [detail, setDetail] = useState<EventRow>();
  const query = new URLSearchParams(params);
  if (mine) query.set("scope", "mine");
  else query.delete("scope");
  const requestedPage = Number(query.get("page"));
  const page =
    Number.isSafeInteger(requestedPage) &&
    requestedPage >= 1 &&
    requestedPage <= 10000000
      ? requestedPage
      : 1;
  query.set("page", String(page));
  const resource = useResource<{ events: EventRow[]; total: number }>(
    "/audits?" + query,
    revision,
  );
  const update = (name: string, value: string) => {
    const next = new URLSearchParams(params);
    if (value) next.set(name, value);
    else next.delete(name);
    if (name !== "page") next.delete("page");
    setParams(next, { replace: true });
  };
  return (
    <>
      <PageHeader title={mine ? "我的 Key 操作记录" : "审计日志"} />
      <div className="toolbar standalone">
        <SearchInput
          value={params.get("q") ?? ""}
          onChange={(q) => update("q", q)}
          placeholder="搜索操作人、IP、请求 ID 或对象"
        />
        <input
          aria-label="筛选 Key ID"
          placeholder="Key ID"
          value={params.get("keyId") ?? ""}
          onChange={(e) => update("keyId", e.target.value)}
        />
        <Select
          label="事件类型"
          value={params.get("kind") ?? ""}
          onChange={(v) => update("kind", v)}
          options={[
            { value: "", label: "全部类型" },
            ...[
              "身份认证",
              "索引任务",
              "文件访问",
              "访问控制",
              "异常请求",
              "管理操作",
            ].map((v) => ({ value: v, label: v })),
          ]}
        />
        <Select
          label="事件结果"
          value={params.get("result") ?? ""}
          onChange={(v) => update("result", v)}
          options={[
            { value: "", label: "全部结果" },
            ...["success", "failure", "blocked"].map((v) => ({
              value: v,
              label: resultLabel(v),
            })),
          ]}
        />
        <Select
          label="时间范围"
          value={params.get("days") ?? ""}
          onChange={(v) => update("days", v)}
          options={[
            { value: "", label: "全部时间" },
            { value: "1", label: "最近 24 小时" },
            { value: "7", label: "最近 7 天" },
            { value: "30", label: "最近 30 天" },
          ]}
        />
      </div>
      <Table
        headers={["时间", "操作人", "操作", "目标", "结果", "操作详情"]}
        loading={!resource.data}
        error={resource.error}
        empty={!resource.data?.events.length ? "没有匹配的记录" : undefined}
      >
        {resource.data?.events.map((e) => (
          <tr key={e.id}>
            <td>{formatDate(e.at)}</td>
            <td>{e.actor || "匿名"}</td>
            <td>{e.action}</td>
            <td>{e.target}</td>
            <td>
              <Badge tone={e.result === "success" ? "success" : "warning"}>
                {resultLabel(e.result)}
              </Badge>
            </td>
            <td>
              <button onClick={() => setDetail(e)}>详情</button>
            </td>
          </tr>
        ))}
      </Table>
      {resource.data && (
        <div className="button-row">
          <button
            disabled={page <= 1}
            onClick={() => update("page", String(page - 1))}
          >
            上一页
          </button>
          <span>
            第 {page} 页 · 共 {resource.data.total} 条
          </span>
          <button
            disabled={page * 20 >= resource.data.total}
            onClick={() => update("page", String(page + 1))}
          >
            下一页
          </button>
        </div>
      )}
      {detail && (
        <Modal title="操作详情" onClose={() => setDetail(undefined)}>
          <div className="modal-body">
            <dl className="detail-list">
              {Object.entries({
                "请求 ID": detail.id,
                事件类型: detail.kind,
                时间: new Date(detail.at).toLocaleString(),
                操作人: detail.actor || "匿名",
                "客户端 IP": detail.ip,
                操作: detail.action,
                目标: detail.target,
                "Key ID": detail.keyId ?? "—",
                结果: resultLabel(detail.result),
                说明: detail.detail || "—",
              }).map(([label, val]) => (
                <div key={label}>
                  <dt>{label}</dt>
                  <dd>{val}</dd>
                </div>
              ))}
            </dl>
          </div>
        </Modal>
      )}
    </>
  );
}

export function LiveNotifications({ revision, refresh }: LiveProps) {
  const n = useResource<NotificationSettings>("/notifications", revision);
  const action = useAction();
  return (
    <>
      <PageHeader
        title="SMTP 与告警"
        description="配置邮件服务、容量阈值和告警条件。"
      />
      {n.error && <Notice warning>{n.error}</Notice>}
      {!n.data && !n.error && <p role="status">正在读取配置…</p>}
      {n.data && (
        <Form
          key={revision}
          onSubmit={(data) =>
            void action.run(async () => {
              const pwd = String(data.get("password") ?? "");
              await api("/notifications", "PUT", {
                host: data.get("host"),
                port: Number(data.get("port")),
                encryption: data.get("encryption"),
                username: data.get("username"),
                from: data.get("from"),
                recipients: data.get("recipients"),
                capacityEnabled: data.get("capacity") === "on",
                threshold: Number(data.get("threshold")),
                indexFailure: data.get("index") === "on",
                maliciousRequests: data.get("requests") === "on",
                ...(pwd ? { password: pwd } : {}),
              });
              refresh();
            }, "邮件与告警配置已保存。")
          }
        >
          <div className="settings-grid">
            <section className="panel">
              <div className="panel-heading">
                <h2>邮件服务</h2>
              </div>
              <div className="panel-body">
                <Field label="SMTP 主机">
                  <input name="host" required defaultValue={n.data.host} />
                </Field>
                <div className="form-grid">
                  <Field label="端口">
                    <input
                      type="number"
                      required
                      name="port"
                      min={1}
                      max={65535}
                      defaultValue={n.data.port}
                    />
                  </Field>
                  <Field label="加密方式">
                    <select name="encryption" defaultValue={n.data.encryption}>
                      <option>STARTTLS</option>
                      <option>TLS</option>
                    </select>
                  </Field>
                </div>
                <Field label="用户名">
                  <input name="username" defaultValue={n.data.username} />
                </Field>
                <Field
                  label="SMTP 密码"
                  hint={
                    n.data.credentialSet
                      ? "已配置，留空保留原凭据。"
                      : undefined
                  }
                >
                  <input
                    name="password"
                    type="password"
                    autoComplete="new-password"
                  />
                </Field>
                <Field label="发件人">
                  <input
                    name="from"
                    type="email"
                    required
                    defaultValue={n.data.from}
                  />
                </Field>
                <Field label="收件人" hint="多个地址用英文逗号分隔。">
                  <input
                    name="recipients"
                    type="email"
                    multiple
                    required
                    defaultValue={n.data.recipients}
                  />
                </Field>
              </div>
            </section>
            <section className="panel">
              <div className="panel-heading">
                <h2>告警条件</h2>
              </div>
              <div className="panel-body">
                <label className="check-label">
                  <input
                    type="checkbox"
                    name="capacity"
                    defaultChecked={n.data.capacityEnabled}
                  />
                  桶容量告警
                </label>
                <Field label="已用配额阈值（%）">
                  <input
                    type="number"
                    name="threshold"
                    min={1}
                    max={100}
                    required
                    defaultValue={n.data.threshold}
                  />
                </Field>
                <label className="check-label">
                  <input
                    type="checkbox"
                    name="index"
                    defaultChecked={n.data.indexFailure}
                  />
                  远程桶索引失败
                </label>
                <label className="check-label">
                  <input
                    type="checkbox"
                    name="requests"
                    defaultChecked={n.data.maliciousRequests}
                  />
                  异常请求
                </label>
              </div>
            </section>
          </div>
          <div className="button-row">
            <button className="primary" type="submit" disabled={action.busy}>
              保存配置
            </button>
            <button
              type="button"
              disabled={action.busy || !n.data.host}
              onClick={() =>
                void action.run(async () => {
                  await api("/notifications/test", "POST");
                }, "测试邮件已投递。")
              }
            >
              使用已保存配置发送测试邮件
            </button>
          </div>
        </Form>
      )}
      <Feedback {...action} />
    </>
  );
}
