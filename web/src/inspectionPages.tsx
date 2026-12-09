import { useEffect, useState } from "react";
import { Link } from "react-router-dom";
import { FileCheck2, Plus } from "lucide-react";
import {
  Badge,
  Empty,
  Field,
  Form,
  Modal,
  Notice,
  PageHeader,
  SaveBar,
  SearchInput,
  Toggle,
} from "./components";
import { hasPermission } from "./domain";
import {
  matchesHeader,
  modelKindLabels,
  normalizeHeaderRule,
  normalizePromptRule,
  promptAvailable,
  splitKeywords,
  type HeaderRule,
  type ModelKind,
  type PromptRule,
} from "./inspection";
import { newId, service } from "./service";
import { useStore, useUser } from "./store";

function RuleStatus({
  enabled,
  unavailable = false,
}: {
  enabled: boolean;
  unavailable?: boolean;
}) {
  if (!enabled) return <Badge>已停用</Badge>;
  return (
    <Badge tone={unavailable ? "warning" : "success"}>
      {unavailable ? "模型不可用" : "已启用"}
    </Badge>
  );
}

function HeaderForm({ rule, close }: { rule?: HeaderRule; close: () => void }) {
  const { db, run, userId, busy } = useStore();
  const [enabled, setEnabled] = useState(rule?.enabled ?? true);
  const [error, setError] = useState("");
  return (
    <Modal title={rule ? "编辑文件头规则" : "添加文件头规则"} onClose={close}>
      <Form
        onSubmit={async (data) => {
          try {
            const value = normalizeHeaderRule(
              {
                id: rule?.id ?? newId(),
                preset: rule?.preset ?? false,
                enabled,
                name: String(data.get("name")),
                mime: String(data.get("mime")),
                offset: Number(data.get("offset")),
                signature: String(data.get("signature")),
              },
              db.headerRules,
            );
            setError("");
            if (
              await run(
                service.saveHeaderRule(userId!, value),
                "文件头规则已保存",
              )
            )
              close();
          } catch (e) {
            setError((e as Error).message);
          }
        }}
      >
        <div className="modal-body">
          <Field label="规则名称">
            <input
              name="name"
              defaultValue={rule?.name}
              required
              placeholder="例如 TIFF 图片"
            />
          </Field>
          <div className="form-grid">
            <Field label="MIME 类型">
              <input
                name="mime"
                defaultValue={rule?.mime}
                placeholder="image/tiff"
                required
              />
            </Field>
            <Field label="起始偏移（字节）">
              <input
                name="offset"
                type="number"
                min="0"
                step="1"
                required
                defaultValue={rule?.offset ?? 0}
              />
            </Field>
          </div>
          <Field
            label="十六进制签名"
            hint="从指定偏移开始匹配，每两个十六进制字符代表一个字节。"
          >
            <input
              className="mono"
              name="signature"
              defaultValue={rule?.signature}
              placeholder="49 49 2A 00"
              required
              spellCheck={false}
            />
          </Field>
          <Toggle label="启用此规则" checked={enabled} onChange={setEnabled} />
          {error && (
            <p className="inline-error" role="alert">
              {error}
            </p>
          )}
        </div>
        <SaveBar onClose={close} busy={busy} />
      </Form>
    </Modal>
  );
}

function HeaderProbe({
  rules,
  close,
}: {
  rules: HeaderRule[];
  close: () => void;
}) {
  const [file, setFile] = useState<File>();
  const [result, setResult] = useState("");
  useEffect(() => {
    if (!file) return;
    let current = true;
    setResult("正在读取文件头…");
    async function check(selected: File) {
      try {
        const matches = [];
        for (const rule of rules.filter((item) => item.enabled)) {
          const length = rule.signature.replace(/\s+/g, "").length / 2;
          const buffer = await selected
            .slice(rule.offset, rule.offset + length)
            .arrayBuffer();
          if (matchesHeader({ ...rule, offset: 0 }, new Uint8Array(buffer)))
            matches.push(rule.name);
        }
        if (current)
          setResult(
            matches.length
              ? "匹配规则 · " + matches.join("、")
              : "未匹配到已启用的文件头规则。",
          );
      } catch {
        if (current) setResult("文件读取失败，请重新选择文件。");
      }
    }
    void check(file);
    return () => {
      current = false;
    };
  }, [file, rules]);
  return (
    <Modal title="验证文件头" onClose={close}>
      <div className="modal-body">
        <Field label="本地样本文件" hint="浏览器仅在本机读取规则所需的字节。">
          <input
            type="file"
            onChange={(event) => {
              setFile(event.target.files?.[0]);
              setResult("");
            }}
          />
        </Field>
        {result && <p role="status">{result}</p>}
      </div>
      <div className="modal-footer">
        <button onClick={close}>关闭</button>
      </div>
    </Modal>
  );
}

export function HeaderRulesPage() {
  const { db, userId, run, busy } = useStore();
  const [editing, setEditing] = useState<HeaderRule | "new">();
  const [testing, setTesting] = useState(false);
  const [query, setQuery] = useState("");
  const filtered = db.headerRules.filter((rule) =>
    [rule.name, rule.mime, rule.signature]
      .join(" ")
      .toLowerCase()
      .includes(query.trim().toLowerCase()),
  );
  return (
    <>
      <PageHeader
        title="文件头审核"
        description="按文件签名识别上传类型。每个访问 Key 可以选择允许的文件头规则。"
      >
        <button onClick={() => setTesting(true)}>
          <FileCheck2 size={16} />
          验证文件头
        </button>
        <button className="primary" onClick={() => setEditing("new")}>
          <Plus size={16} />
          添加规则
        </button>
      </PageHeader>
      <section className="panel">
        <div className="toolbar">
          <SearchInput
            value={query}
            onChange={setQuery}
            placeholder="搜索规则、MIME 或签名"
          />
          <span className="toolbar-count">{filtered.length} 条规则</span>
        </div>
        <div className="table-wrap">
          <table>
            <thead>
              <tr>
                <th>规则名称</th>
                <th>MIME 类型</th>
                <th>十六进制签名</th>
                <th>起始偏移</th>
                <th>状态</th>
                <th>操作</th>
              </tr>
            </thead>
            <tbody>
              {filtered.map((rule) => (
                <tr key={rule.id}>
                  <td>
                    <div className="name-cell">
                      <div>
                        <strong>{rule.name}</strong>
                        <small>{rule.preset ? "系统预设" : "自定义"}</small>
                      </div>
                    </div>
                  </td>
                  <td>{rule.mime}</td>
                  <td className="mono">{rule.signature}</td>
                  <td>{rule.offset} B</td>
                  <td>
                    <RuleStatus enabled={rule.enabled} />
                  </td>
                  <td>
                    <div className="button-row">
                      <button onClick={() => setEditing(rule)}>编辑</button>
                      <button
                        disabled={busy}
                        onClick={() =>
                          run(
                            service.saveHeaderRule(userId!, {
                              ...rule,
                              enabled: !rule.enabled,
                            }),
                            rule.enabled
                              ? "文件头规则已停用"
                              : "文件头规则已启用",
                          )
                        }
                      >
                        {rule.enabled ? "停用" : "启用"}
                      </button>
                    </div>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
        {!filtered.length && <Empty title="没有匹配的文件头规则" />}
      </section>
      {editing && (
        <HeaderForm
          rule={editing === "new" ? undefined : editing}
          close={() => setEditing(undefined)}
        />
      )}
      {testing && (
        <HeaderProbe rules={db.headerRules} close={() => setTesting(false)} />
      )}
    </>
  );
}

function PromptForm({ rule, close }: { rule?: PromptRule; close: () => void }) {
  const { db, userId, run, busy } = useStore();
  const [kind, setKind] = useState<ModelKind>(rule?.modelKind ?? "moderation");
  const [enabled, setEnabled] = useState(rule?.enabled ?? true);
  const [error, setError] = useState("");
  const models = db.models.filter(
    (m) => m.enabled && (m.kind ?? "moderation") === kind,
  );
  const user = useUser();
  return (
    <Modal
      title={rule ? "编辑 AI 审核策略" : "添加 AI 审核策略"}
      onClose={close}
    >
      <Form
        onSubmit={async (data) => {
          try {
            const value = normalizePromptRule(
              {
                id: rule?.id ?? newId(),
                preset: rule?.preset ?? false,
                enabled,
                name: String(data.get("name")),
                prompt: String(data.get("prompt")),
                keywords: splitKeywords(String(data.get("keywords"))),
                modelKind: kind,
                modelId: String(data.get("modelId") ?? ""),
              },
              db.promptRules,
              db.models,
            );
            setError("");
            if (
              await run(
                service.savePromptRule(userId!, value),
                "AI 审核策略已保存",
              )
            )
              close();
          } catch (e) {
            setError((e as Error).message);
          }
        }}
      >
        <div className="modal-body">
          <Field label="策略名称">
            <input
              name="name"
              defaultValue={rule?.name}
              required
              placeholder="例如 广告内容"
            />
          </Field>
          <div className="form-grid">
            <Field label="模型类型">
              <select
                value={kind}
                onChange={(e) => setKind(e.target.value as ModelKind)}
              >
                {Object.entries(modelKindLabels).map(([value, name]) => (
                  <option value={value} key={value}>
                    {name}
                  </option>
                ))}
              </select>
            </Field>
            <Field label="核查模型">
              <select
                key={kind}
                name="modelId"
                required={enabled}
                defaultValue={
                  models.find((m) => m.id === rule?.modelId)?.id ?? ""
                }
              >
                <option value="">请选择模型</option>
                {models.map((m) => (
                  <option key={m.id} value={m.id}>
                    {m.name}
                  </option>
                ))}
              </select>
            </Field>
          </div>
          {!models.length && (
            <Notice warning>
              此类型暂无已启用的模型。
              {user && hasPermission(db, user, "models") ? (
                <Link to="/admin/models">前往模型配置</Link>
              ) : (
                "请联系模型管理员启用后继续。"
              )}
            </Notice>
          )}
          <Field
            label="审核提示词"
            hint={
              kind === "multimodal"
                ? "通用多模态模型按提示词分析内容并说明判断依据。"
                : "专用模型给出风险标签，提示词描述该类别的复核标准。"
            }
          >
            <textarea
              required
              rows={4}
              name="prompt"
              defaultValue={rule?.prompt}
              placeholder="说明识别目标、判断依据以及何时需要复核。"
            />
          </Field>
          <Field label="关键词" hint="多个关键词用逗号或换行分隔。">
            <textarea
              required
              rows={2}
              name="keywords"
              defaultValue={rule?.keywords.join("，")}
              placeholder="医疗广告，推广链接"
            />
          </Field>
          <Toggle label="启用此策略" checked={enabled} onChange={setEnabled} />
          {error && (
            <p className="inline-error" role="alert">
              {error}
            </p>
          )}
        </div>
        <SaveBar onClose={close} busy={busy} />
      </Form>
    </Modal>
  );
}

export function PromptRulesPage() {
  const { db, userId, run, busy } = useStore();
  const [editing, setEditing] = useState<PromptRule | "new">();
  const [query, setQuery] = useState("");
  const filtered = db.promptRules.filter((rule) =>
    [rule.name, rule.prompt, ...rule.keywords]
      .join(" ")
      .toLowerCase()
      .includes(query.trim().toLowerCase()),
  );
  return (
    <>
      <PageHeader
        title="AI 审核策略"
        description="维护上传审核的提示词、关键词和模型，供访问 Key 引用。"
      >
        <button className="primary" onClick={() => setEditing("new")}>
          <Plus size={16} />
          添加策略
        </button>
      </PageHeader>
      <section className="panel">
        <div className="toolbar">
          <SearchInput
            value={query}
            onChange={setQuery}
            placeholder="搜索策略、提示词或关键词"
          />
          <span className="toolbar-count">{filtered.length} 条策略</span>
        </div>
        <div className="table-wrap">
          <table>
            <thead>
              <tr>
                <th>审核策略</th>
                <th>关键词</th>
                <th>核查模型</th>
                <th>状态</th>
                <th>操作</th>
              </tr>
            </thead>
            <tbody>
              {filtered.map((rule) => (
                <tr key={rule.id}>
                  <td>
                    <div className="name-cell">
                      <div>
                        <strong>{rule.name}</strong>
                        <small>{rule.preset ? "系统预设" : "自定义"}</small>
                      </div>
                    </div>
                  </td>
                  <td>{rule.keywords.join(" · ")}</td>
                  <td>
                    <div className="name-cell">
                      <div>
                        {db.models.find((m) => m.id === rule.modelId)?.name ??
                          "尚未选择"}
                        <small>{modelKindLabels[rule.modelKind]}</small>
                      </div>
                    </div>
                  </td>
                  <td>
                    <RuleStatus
                      enabled={rule.enabled}
                      unavailable={!promptAvailable(rule, db.models)}
                    />
                  </td>
                  <td>
                    <div className="button-row">
                      <button onClick={() => setEditing(rule)}>编辑</button>
                      <button
                        disabled={busy}
                        onClick={() =>
                          run(
                            service.savePromptRule(userId!, {
                              ...rule,
                              enabled: !rule.enabled,
                            }),
                            rule.enabled
                              ? "AI 审核策略已停用"
                              : "AI 审核策略已启用",
                          )
                        }
                      >
                        {rule.enabled ? "停用" : "启用"}
                      </button>
                    </div>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
        {!filtered.length && <Empty title="没有匹配的审核策略" />}
      </section>
      {editing && (
        <PromptForm
          rule={editing === "new" ? undefined : editing}
          close={() => setEditing(undefined)}
        />
      )}
    </>
  );
}
