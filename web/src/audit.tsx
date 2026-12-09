import { useState } from "react";
import {
  Badge,
  Empty,
  Modal,
  PageHeader,
  SearchInput,
  Select,
} from "./components";
import { formatDate } from "./domain";
import { useStore } from "./store";
import type { AuditEvent } from "./types";
export function AuditPage() {
  const { db } = useStore();
  const [query, setQuery] = useState("");
  const [kind, setKind] = useState("all");
  const [result, setResult] = useState("all");
  const [period, setPeriod] = useState("all");
  const [selected, setSelected] = useState<AuditEvent>();
  const [page, setPage] = useState(1);
  const events = db.audits.filter(
    (event) =>
      `${event.actor} ${event.action} ${event.target} ${event.ip} ${event.keyId ?? ""}`
        .toLowerCase()
        .includes(query.toLowerCase()) &&
      (kind === "all" || kind === event.kind) &&
      (result === "all" || result === event.result) &&
      (period === "all" ||
        Date.now() - Date.parse(event.at) <= Number(period) * 86400000),
  );
  const pages = Math.max(1, Math.ceil(events.length / 12));
  const current = Math.min(page, pages);
  const changeFilter = (setter: (value: string) => void) => (value: string) => {
    setter(value);
    setPage(1);
  };
  return (
    <>
      <PageHeader
        title="审计日志"
        description="追踪管理操作、文件访问与安全拦截事件。"
      />
      <section className="panel">
        <div className="toolbar">
          <SearchInput
            value={query}
            onChange={changeFilter(setQuery)}
            placeholder="搜索操作者、事件、目标、Key 或 IP"
          />
          <Select
            label="事件类型"
            value={kind}
            onChange={changeFilter(setKind)}
            options={[
              { value: "all", label: "全部事件类型" },
              ...[
                "管理操作",
                "身份认证",
                "访问控制",
                "异常请求",
                "文件访问",
                "索引任务",
              ].map((value) => ({ value, label: value })),
            ]}
          />
          <Select
            label="操作结果"
            value={result}
            onChange={changeFilter(setResult)}
            options={[
              { value: "all", label: "全部结果" },
              { value: "success", label: "成功" },
              { value: "failure", label: "失败" },
              { value: "blocked", label: "已拦截" },
            ]}
          />
          <Select
            label="时间范围"
            value={period}
            onChange={changeFilter(setPeriod)}
            options={[
              { value: "all", label: "全部时间" },
              { value: "1", label: "最近 24 小时" },
              { value: "7", label: "最近 7 天" },
            ]}
          />
        </div>
        <div className="table-wrap">
          <table>
            <thead>
              <tr>
                <th>时间</th>
                <th>操作者</th>
                <th>事件</th>
                <th>目标</th>
                <th>来源 IP</th>
                <th>结果</th>
                <th>详情</th>
              </tr>
            </thead>
            <tbody>
              {events.slice((current - 1) * 12, current * 12).map((event) => (
                <tr key={event.id}>
                  <td className="muted nowrap">{formatDate(event.at)}</td>
                  <td>{event.actor}</td>
                  <td>
                    <strong>{event.action}</strong>
                    <small className="cell-small">{event.kind}</small>
                  </td>
                  <td className="truncate-cell" title={event.target}>
                    {event.target}
                  </td>
                  <td className="mono small-text">{event.ip}</td>
                  <td>
                    <Badge
                      tone={
                        event.result === "success"
                          ? "success"
                          : event.result === "failure"
                            ? "danger"
                            : "warning"
                      }
                    >
                      {
                        { success: "成功", failure: "失败", blocked: "已拦截" }[
                          event.result
                        ]
                      }
                    </Badge>
                  </td>
                  <td>
                    <button onClick={() => setSelected(event)}>查看</button>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
          {!events.length && <Empty title="没有匹配的审计记录" />}
        </div>
        <div className="table-footer">
          <span>共 {events.length} 条记录</span>
          <div className="pagination">
            <button
              disabled={current === 1}
              onClick={() => setPage(current - 1)}
            >
              上一页
            </button>
            <span>
              {current} / {pages}
            </span>
            <button
              disabled={current === pages}
              onClick={() => setPage(current + 1)}
            >
              下一页
            </button>
          </div>
        </div>
      </section>
      {selected && (
        <Modal title="审计事件详情" onClose={() => setSelected(undefined)}>
          <div className="modal-body">
            <dl className="details">
              {Object.entries({
                时间: formatDate(selected.at),
                操作者: selected.actor,
                ...(selected.keyId ? { "访问 Key": selected.keyId } : {}),
                事件类型: selected.kind,
                操作: selected.action,
                目标: selected.target,
                来源IP: selected.ip,
                请求ID: selected.requestId,
                说明: selected.detail,
              }).map(([key, value]) => (
                <div className="detail-pair" key={key}>
                  <dt>{key}</dt>
                  <dd>{value}</dd>
                </div>
              ))}
            </dl>
          </div>
          <div className="modal-footer">
            <button onClick={() => setSelected(undefined)}>关闭</button>
          </div>
        </Modal>
      )}
    </>
  );
}
