import { useState } from "react";
import { Link } from "react-router-dom";
import {
  ArrowDownToLine,
  ArrowRight,
  ArrowUpRight,
  Box,
  HardDrive,
  FileStack,
  ShieldCheck,
  RefreshCw,
  TriangleAlert,
  CheckCircle2,
  Database,
  CalendarDays,
} from "lucide-react";
import {
  Badge,
  Capacity,
  Empty,
  PageHeader,
  Select,
  Status,
} from "./components";
import {
  bucketUsage,
  dailyStats,
  diskUsage,
  formatBytes,
  formatDate,
  hasPermission,
} from "./domain";
import { useStore, useUser } from "./store";
import type { Bucket, Database as Db } from "./types";
export function platformAlerts(db: Db) {
  const alerts: {
    title: string;
    detail: string;
    bucketId: string;
    kind: "warning" | "danger";
  }[] = [];
  for (const bucket of db.buckets) {
    const usage = bucketUsage(db, bucket);
    if (
      db.notifications.capacityEnabled &&
      bucket.enabled &&
      bucket.quota &&
      (usage.bytes / bucket.quota) * 100 >= db.notifications.threshold
    )
      alerts.push({
        title: `${bucket.name} 容量预警`,
        detail: `已使用 ${((usage.bytes / bucket.quota) * 100).toFixed(1)}% 的桶配额`,
        bucketId: bucket.id,
        kind: "warning",
      });
    if (bucket.enabled && bucket.indexStatus === "failed")
      alerts.push({
        title: `${bucket.name} 索引失败`,
        detail: bucket.indexError || "远程桶连接异常",
        bucketId: bucket.id,
        kind: "danger",
      });
  }
  return alerts;
}
export function TrendChart({
  db,
  buckets,
  days,
  metric = "totalBytes",
}: {
  db: Db;
  buckets: Bucket[];
  days: number;
  metric?: "totalBytes" | "count" | "bytes";
}) {
  return <UsageTrend stats={dailyStats(db, buckets, days)} metric={metric} />;
}
export function UsageTrend({
  stats,
  metric,
}: {
  stats: ReturnType<typeof dailyStats>;
  metric: "totalBytes" | "count" | "bytes";
}) {
  const days = stats.length;
  const values = stats.map((stat) => stat[metric]);
  const max = Math.max(...values, 1) * 1.12;
  const points = values.map(
    (value, index) =>
      `${54 + (index / Math.max(1, values.length - 1)) * 700},${164 - (value / max) * 140}`,
  );
  const label = (value: number) =>
    metric === "count" ? value.toFixed(0) : formatBytes(value);
  const [hover, setHover] = useState<number>();
  return (
    <div className="chart-wrap">
      <svg
        className="trend-chart"
        viewBox="0 0 780 200"
        role="img"
        aria-label={`${days} 天${metric === "count" ? "新增文件数" : metric === "bytes" ? "新增体积" : "容量"}趋势`}
        onMouseLeave={() => setHover(undefined)}
      >
        <defs>
          <linearGradient
            id={`chart-fill-${metric}`}
            x1="0"
            y1="0"
            x2="0"
            y2="1"
          >
            <stop offset="0" stopColor="#238ca5" stopOpacity=".17" />
            <stop offset="1" stopColor="#238ca5" stopOpacity=".015" />
          </linearGradient>
        </defs>
        {[0, 1, 2, 3].map((index) => (
          <g key={index}>
            <line
              x1="54"
              y1={24 + index * 46.67}
              x2="754"
              y2={24 + index * 46.67}
              stroke="#e9e9ed"
              strokeDasharray={index === 3 ? undefined : "3 4"}
            />
            <text
              x="45"
              y={28 + index * 46.67}
              textAnchor="end"
              fill="#7c7b85"
              fontSize="10"
            >
              {label((max * (3 - index)) / 3)}
            </text>
          </g>
        ))}
        <path
          d={`M54,164 L${points.join(" L")} L754,164Z`}
          fill={`url(#chart-fill-${metric})`}
        />
        <polyline
          points={points.join(" ")}
          fill="none"
          stroke="#278da3"
          strokeWidth="2.4"
          strokeLinejoin="round"
        />
        {stats.map((stat, index) => (
          <g key={stat.date}>
            <rect
              x={42 + (index / Math.max(1, days - 1)) * 700}
              y="16"
              width="25"
              height="153"
              fill="transparent"
              onMouseEnter={() => setHover(index)}
            >
              <title>{`${stat.date} · ${label(values[index])}`}</title>
            </rect>
            {(index === 0 ||
              index === days - 1 ||
              index % (days === 7 ? 1 : 6) === 0) && (
              <text
                x={54 + (index / Math.max(1, days - 1)) * 700}
                y="189"
                textAnchor="middle"
                fill="#7c7b85"
                fontSize="10"
              >
                {stat.date.slice(5).replace("-", "/")}
              </text>
            )}
          </g>
        ))}
        {hover !== undefined && stats[hover] && (
          <circle
            cx={54 + (hover / Math.max(1, days - 1)) * 700}
            cy={164 - (values[hover] / max) * 140}
            r="4"
            fill="#278da3"
            stroke="white"
            strokeWidth="2"
          />
        )}
      </svg>
      {hover !== undefined && stats[hover] && (
        <div className="chart-tooltip">
          {stats[hover].date} · {label(values[hover])}
        </div>
      )}
    </div>
  );
}
function Metrics({ db, buckets }: { db: Db; buckets: Bucket[] }) {
  const usages = buckets.map((bucket) => bucketUsage(db, bucket));
  const today = dailyStats(db, buckets, 1)[0];
  const cards = [
    {
      label: "存储桶",
      value: buckets.length.toString(),
      unit: "个",
      note: `${buckets.filter((bucket) => bucket.mode === "local").length} 个本地 · ${buckets.filter((bucket) => bucket.mode === "remote").length} 个远程`,
      icon: Box,
    },
    {
      label: "已用存储",
      value: formatBytes(usages.reduce((sum, item) => sum + item.bytes, 0)),
      note: "基于当前文件与索引快照",
      icon: HardDrive,
    },
    {
      label: "文件总数",
      value: usages.reduce((sum, item) => sum + item.count, 0).toLocaleString(),
      unit: "个",
      note: "包含本地文件与远程索引",
      icon: FileStack,
    },
    {
      label: "今日新增 / 索引新增",
      value: String(today.count),
      unit: "个",
      note: `${formatBytes(today.bytes)} 新增体积`,
      icon: ArrowDownToLine,
    },
  ];
  return (
    <div className="metrics">
      {cards.map((card) => (
        <article className="metric" key={card.label}>
          <div className="metric-label">
            {card.label}
            <card.icon size={17} />
          </div>
          <div className="metric-value">
            {card.value}
            <small>{card.unit}</small>
          </div>
          <div className="metric-note">{card.note}</div>
        </article>
      ))}
    </div>
  );
}
export function Dashboard({ monitoring = false }: { monitoring?: boolean }) {
  const { db, refresh, toast } = useStore();
  const user = useUser()!;
  const [days, setDays] = useState(7);
  const [selected, setSelected] = useState("all");
  const [metric, setMetric] = useState<"totalBytes" | "count" | "bytes">(
    "totalBytes",
  );
  const buckets =
    selected === "all"
      ? db.buckets
      : db.buckets.filter((bucket) => bucket.id === selected);
  const alerts = platformAlerts(db);
  const canBuckets = hasPermission(db, user, "buckets");
  return (
    <>
      <PageHeader
        title={monitoring ? "整体监控" : "平台概览"}
        description={
          monitoring
            ? "了解存储资源的容量、增长与运行情况。"
            : "集中掌握文件存储、运行状态与安全动态。"
        }
      >
        <button
          onClick={async () => {
            await refresh();
            toast("数据已刷新");
          }}
        >
          <RefreshCw size={15} />
          刷新
        </button>
        {canBuckets && (
          <Link className="button primary" to="/admin/buckets?create=1">
            <span>+</span> 创建存储桶
          </Link>
        )}
      </PageHeader>
      {!monitoring && (
        <div className="welcome-line">
          <span className="welcome-icon">
            <ShieldCheck size={19} />
          </span>
          <span>
            欢迎回来，{user.name}。
            <span className="muted">
              {alerts.length
                ? `目前有 ${alerts.length} 项存储事项需要关注。`
                : "当前平台运行正常。"}
            </span>
          </span>
          <Link to="/account">
            账户安全
            <ArrowRight size={14} />
          </Link>
        </div>
      )}
      {monitoring && (
        <div className="toolbar standalone">
          <Select
            label="筛选存储桶"
            value={selected}
            onChange={setSelected}
            options={[
              { value: "all", label: "全部存储桶" },
              ...db.buckets.map((bucket) => ({
                value: bucket.id,
                label: bucket.name,
              })),
            ]}
          />
          <span className="muted">
            按北京时间统计 · 远程桶按索引发现时间统计新增
          </span>
        </div>
      )}
      <Metrics db={db} buckets={buckets} />
      <div className="dashboard-grid">
        <section className="panel trend-panel">
          <div className="panel-heading">
            <h2>
              {metric === "totalBytes"
                ? "存储容量趋势"
                : metric === "count"
                  ? "每日新增文件"
                  : "每日新增体积"}
            </h2>
            <div className="segmented">
              <button
                className={days === 7 ? "selected" : ""}
                onClick={() => setDays(7)}
              >
                近 7 天
              </button>
              <button
                className={days === 30 ? "selected" : ""}
                onClick={() => setDays(30)}
              >
                近 30 天
              </button>
            </div>
          </div>
          <div className="chart-options">
            <button
              className={metric === "totalBytes" ? "active" : ""}
              onClick={() => setMetric("totalBytes")}
            >
              容量
            </button>
            <button
              className={metric === "count" ? "active" : ""}
              onClick={() => setMetric("count")}
            >
              新增文件
            </button>
            <button
              className={metric === "bytes" ? "active" : ""}
              onClick={() => setMetric("bytes")}
            >
              新增体积
            </button>
            <span className="chart-legend">
              <i />
              {selected === "all" ? "全部存储桶" : buckets[0]?.name}
            </span>
          </div>
          <TrendChart db={db} buckets={buckets} days={days} metric={metric} />
        </section>
        <section className="panel attention-panel">
          <div className="panel-heading">
            <h2>需要关注</h2>
            <Badge tone="warning">{alerts.length}</Badge>
          </div>
          {alerts.length ? (
            alerts.map((alert) => (
              <div className="alert-row" key={alert.title}>
                <TriangleAlert size={17} className={alert.kind} />
                <div>
                  <strong>{alert.title}</strong>
                  <p>{alert.detail}</p>
                  {canBuckets && (
                    <Link to={`/admin/buckets/${alert.bucketId}`}>
                      查看存储桶
                      <ArrowRight size={12} />
                    </Link>
                  )}
                </div>
              </div>
            ))
          ) : (
            <Empty title="运行正常" description="当前没有待处理的存储告警。" />
          )}
          <div className="panel-foot">
            <CheckCircle2 size={14} /> 数据更新于{" "}
            {formatDate(new Date().toISOString())}
          </div>
        </section>
      </div>
      <section className="panel">
        <div className="panel-heading">
          <h2>{monitoring ? "桶容量明细" : "存储桶运行情况"}</h2>
          {canBuckets && (
            <Link to="/admin/buckets">
              管理存储桶
              <ArrowRight size={14} />
            </Link>
          )}
        </div>
        <div className="table-wrap">
          <table>
            <thead>
              <tr>
                <th>存储桶</th>
                <th>类型</th>
                <th>空间使用情况</th>
                <th>文件数</th>
                <th>状态</th>
                <th>最近索引</th>
              </tr>
            </thead>
            <tbody>
              {buckets.map((bucket) => {
                const usage = bucketUsage(db, bucket);
                return (
                  <tr key={bucket.id}>
                    <td>
                      <div className="name-cell">
                        <span className={`bucket-icon ${bucket.mode}`}>
                          <Box size={18} />
                        </span>
                        <div>
                          {canBuckets ? (
                            <Link to={`/admin/buckets/${bucket.id}`}>
                              {bucket.name}
                            </Link>
                          ) : (
                            <strong>{bucket.name}</strong>
                          )}
                          <small>{bucket.description}</small>
                        </div>
                      </div>
                    </td>
                    <td>
                      <Badge>
                        {bucket.mode === "local" ? "本地存储" : "远程代理"}
                      </Badge>
                    </td>
                    <td>
                      <Capacity used={usage.bytes} quota={bucket.quota} />
                    </td>
                    <td className="numeric">{usage.count}</td>
                    <td>
                      <Status
                        enabled={bucket.enabled}
                        failed={bucket.indexStatus === "failed"}
                        running={bucket.indexStatus === "running"}
                      />
                    </td>
                    <td className="muted">
                      {bucket.mode === "remote"
                        ? formatDate(bucket.indexedAt)
                        : "实时读取"}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
          {!buckets.length && <Empty />}
        </div>
      </section>
      <div className="dashboard-grid bottom-grid">
        <section className="panel">
          <div className="panel-heading">
            <h2>
              <Database size={16} />
              本地存储空间
            </h2>
          </div>
          <div className="disk-grid">
            {db.disks.map((disk) => {
              const usage = diskUsage(db, disk.id);
              return (
                <div className="disk-card" key={disk.id}>
                  <div>
                    <HardDrive size={19} />
                    <strong>{disk.name}</strong>
                  </div>
                  <Capacity used={usage.used} quota={usage.capacity} />
                  <p>
                    可用 {formatBytes(usage.free)}
                    <span>含其他服务占用</span>
                  </p>
                </div>
              );
            })}
          </div>
        </section>
        <section className="panel">
          <div className="panel-heading">
            <h2>最近活动</h2>
            {hasPermission(db, user, "audit") && (
              <Link to="/admin/audit">
                全部日志
                <ArrowUpRight size={14} />
              </Link>
            )}
          </div>
          <div className="activity-list">
            {db.audits.slice(0, 3).map((event) => (
              <div className="activity" key={event.id}>
                <span className={`activity-dot ${event.result}`} />
                <div>
                  <strong>{event.action}</strong>
                  <p>
                    {event.actor} · {event.target}
                  </p>
                </div>
                <time>{formatDate(event.at)}</time>
              </div>
            ))}
          </div>
        </section>
      </div>
      <div className="page-foot">
        <span>Steward · 文件存储与治理</span>
        <span>
          <CalendarDays size={13} />
          时区 Asia/Shanghai
        </span>
      </div>
    </>
  );
}
