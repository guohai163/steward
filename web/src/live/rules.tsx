import { useState } from "react";
import {
  Badge,
  Field,
  Form,
  Modal,
  PageHeader,
  SearchInput,
  SaveBar,
} from "../components";
import { api, requireOk, useAction, useResource, type ServerRule } from "./api";
import { Feedback, Table } from "./shared";
import type { LiveProps } from "./workspace";
export function LiveRules({ revision, refresh }: LiveProps) {
  const resource = useResource<{ rules: ServerRule[] }>("/rules", revision);
  const [query, setQuery] = useState("");
  const filtered = (resource.data?.rules ?? []).filter((rule) =>
    [rule.name, rule.mime, rule.signature].some((value) =>
      value.toLowerCase().includes(query.trim().toLowerCase()),
    ),
  );
  const [probe, setProbe] = useState(false);
  const [probeResult, setProbeResult] = useState("");
  const [current, setCurrent] = useState<ServerRule | "new">();
  const action = useAction();
  const row = current === "new" ? undefined : current;
  return (
    <>
      <PageHeader title="文件头规则">
        <button
          onClick={() => {
            setProbeResult("");
            setProbe(true);
          }}
        >
          验证文件头
        </button>
        <button className="primary" onClick={() => setCurrent("new")}>
          添加规则
        </button>
      </PageHeader>
      <div className="toolbar">
        <SearchInput
          value={query}
          onChange={setQuery}
          placeholder="搜索规则、MIME 或签名"
        />
      </div>
      <Table
        headers={["规则", "MIME 类型", "偏移", "签名（HEX）", "状态", "操作"]}
        error={resource.error}
        loading={!resource.data}
        empty={!filtered.length ? "没有匹配的规则" : undefined}
      >
        {filtered.map((r) => (
          <tr key={r.id}>
            <td>{r.name}</td>
            <td>{r.mime}</td>
            <td>{r.offset}</td>
            <td className="mono">{r.signature}</td>
            <td>
              <Badge tone={r.enabled ? "success" : "neutral"}>
                {r.enabled ? "已启用" : "已停用"}
              </Badge>
            </td>
            <td>
              <button onClick={() => setCurrent(r)}>编辑</button>
            </td>
          </tr>
        ))}
      </Table>
      {probe && (
        <Modal title="验证文件头" onClose={() => setProbe(false)}>
          <Form
            onSubmit={(data) =>
              void action.run(async () => {
                setProbeResult("");
                const file = data.get("sample");
                if (!(file instanceof File))
                  throw new Error("请选择本地样本。");
                const response = await fetch("/api/v1/rules/verify", {
                  method: "POST",
                  body: file,
                  credentials: "same-origin",
                });
                await requireOk(response);
                const { matches } = (await response.json()) as {
                  matches: string[];
                };
                setProbeResult(
                  matches.length ? matches.join("、") : "没有匹配的规则",
                );
              })
            }
          >
            <div className="modal-body">
              <Field label="本地样本">
                <input type="file" name="sample" required />
              </Field>
              <p role="status">{probeResult}</p>
              <Feedback {...action} />
            </div>
            <SaveBar
              text="检查样本"
              onClose={() => setProbe(false)}
              busy={action.busy}
            />
          </Form>
        </Modal>
      )}
      {current && (
        <Modal
          title={row ? "编辑文件头规则" : "添加文件头规则"}
          onClose={() => setCurrent(undefined)}
        >
          <Form
            onSubmit={(data) =>
              void action.run(async () => {
                await api(
                  row ? "/rules/" + encodeURIComponent(row.id) : "/rules",
                  row ? "PUT" : "POST",
                  {
                    name: String(data.get("name")).trim(),
                    mime: String(data.get("mime")).trim(),
                    signature: String(data.get("signature")).trim(),
                    offset: Number(data.get("offset")),
                    enabled: data.get("enabled") === "on",
                  },
                );
                setCurrent(undefined);
                refresh();
              })
            }
          >
            <div className="modal-body">
              <Field label="规则名称">
                <input name="name" required defaultValue={row?.name} />
              </Field>
              <Field label="MIME 类型">
                <input
                  name="mime"
                  required
                  defaultValue={row?.mime}
                  placeholder="application/pdf"
                />
              </Field>
              <Field label="文件头签名（十六进制）">
                <input
                  name="signature"
                  required
                  defaultValue={row?.signature}
                  placeholder="25 50 44 46"
                />
              </Field>
              <Field label="字节偏移">
                <input
                  name="offset"
                  required
                  type="number"
                  min={0}
                  defaultValue={row?.offset ?? 0}
                />
              </Field>
              <label className="check-label">
                <input
                  type="checkbox"
                  name="enabled"
                  defaultChecked={row?.enabled ?? true}
                />
                启用规则
              </label>
              <Feedback {...action} />
            </div>
            <SaveBar busy={action.busy} onClose={() => setCurrent(undefined)} />
          </Form>
        </Modal>
      )}
    </>
  );
}
