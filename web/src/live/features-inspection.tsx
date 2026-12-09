import { useState } from "react";
import { Badge, Field, Form, Modal, PageHeader, SaveBar } from "../components";
import { modelKindLabels, splitKeywords, type ModelKind } from "../inspection";
import { api, useAction, useResource } from "./api";
import { Feedback, Table } from "./shared";
import type { LiveProps } from "./workspace";

type Model = {
  id: string;
  name: string;
  kind: ModelKind;
  model: string;
  endpoint: string;
  enabled: boolean;
  hasCredential: boolean;
  purpose: string;
};
type ModelOption = Pick<Model, "id" | "name" | "kind" | "enabled">;
type Prompt = {
  id: string;
  name: string;
  modelId: string;
  modelKind: ModelKind;
  keywords: string[];
  prompt: string;
  preset: boolean;
  enabled: boolean;
};

function KindOptions() {
  return Object.entries(modelKindLabels).map(([value, label]) => (
    <option key={value} value={value}>
      {label}
    </option>
  ));
}

export function LiveInspectionModels({ revision, refresh }: LiveProps) {
  const resource = useResource<{ models: Model[] }>("/models", revision);
  const [edit, setEdit] = useState<Model | "new">();
  const row = edit === "new" ? undefined : edit;
  const action = useAction();
  return (
    <>
      <PageHeader
        title="核查模型"
        description="配置用于上传审核的模型接口及访问凭据。"
      >
        <button className="primary" onClick={() => setEdit("new")}>
          添加模型
        </button>
      </PageHeader>
      <Table
        headers={["名称", "模型类型", "模型标识", "状态", "操作"]}
        loading={!resource.data}
        error={resource.error}
        empty={
          resource.data && !resource.data.models.length
            ? "尚未配置核查模型"
            : undefined
        }
      >
        {resource.data?.models.map((m) => (
          <tr key={m.id}>
            <td>{m.name}</td>
            <td>{modelKindLabels[m.kind]}</td>
            <td>{m.model}</td>
            <td>
              <Badge tone={m.enabled ? "success" : "neutral"}>
                {m.enabled ? "已启用" : "已停用"}
              </Badge>
            </td>
            <td>
              <div className="button-row">
                <button onClick={() => setEdit(m)}>编辑</button>
                <button
                  disabled={action.busy}
                  onClick={() =>
                    void action.run(async () => {
                      await api("/models/" + m.id + "/test", "POST");
                    }, m.name + " 已返回有效的审核判定。")
                  }
                >
                  测试模型
                </button>
              </div>
            </td>
          </tr>
        ))}
      </Table>
      {!edit && <Feedback {...action} />}
      {edit && (
        <Modal
          title={row ? "编辑核查模型" : "添加核查模型"}
          onClose={() => setEdit(undefined)}
        >
          <Form
            onSubmit={(data) =>
              void action.run(async () => {
                const value = String(data.get("credential") ?? "");
                const clear = data.get("clear") === "on";
                await api(
                  row ? "/models/" + row.id : "/models",
                  row ? "PUT" : "POST",
                  {
                    name: data.get("name"),
                    kind: data.get("kind"),
                    endpoint: data.get("endpoint"),
                    model: data.get("model"),
                    purpose: data.get("purpose"),
                    enabled: data.get("enabled") === "on",
                    ...(value || clear
                      ? { credential: clear ? "" : value }
                      : {}),
                  },
                );
                setEdit(undefined);
                refresh();
              })
            }
          >
            <div className="modal-body">
              <Field label="名称">
                <input name="name" required defaultValue={row?.name} />
              </Field>
              <div className="form-grid">
                <Field label="模型类型">
                  <select name="kind" defaultValue={row?.kind ?? "moderation"}>
                    <KindOptions />
                  </select>
                </Field>
                <Field label="模型标识">
                  <input name="model" required defaultValue={row?.model} />
                </Field>
              </div>
              <Field label="核查用途">
                <input
                  name="purpose"
                  defaultValue={row?.purpose}
                  placeholder="例如 图片内容安全"
                />
              </Field>
              <Field
                label="完整接口地址"
                hint="填写 moderations 或 chat/completions 接口地址。"
              >
                <input
                  name="endpoint"
                  type="url"
                  required
                  defaultValue={row?.endpoint}
                />
              </Field>
              <Field
                label="访问凭据"
                hint={
                  row?.hasCredential
                    ? "已配置。留空保留当前凭据，更换地址时请重新填写。"
                    : "使用 Bearer 认证时填写。"
                }
              >
                <input
                  name="credential"
                  type="password"
                  autoComplete="new-password"
                />
              </Field>
              {row?.hasCredential && (
                <label className="check-label">
                  <input name="clear" type="checkbox" />
                  清除已保存凭据
                </label>
              )}
              <label className="check-label">
                <input
                  name="enabled"
                  type="checkbox"
                  defaultChecked={row?.enabled ?? true}
                />
                启用模型
              </label>
              <Feedback error={action.error} />
            </div>
            <SaveBar busy={action.busy} onClose={() => setEdit(undefined)} />
          </Form>
        </Modal>
      )}
    </>
  );
}

type PromptFormProps = {
  row?: Prompt;
  models: ModelOption[];
  close: () => void;
  refresh: () => void;
};
function LivePromptForm({ row, models, close, refresh }: PromptFormProps) {
  const [kind, setKind] = useState<ModelKind>(row?.modelKind ?? "multimodal");
  const [enabled, setEnabled] = useState(row?.enabled ?? true);
  const available = models.filter((m) => m.enabled && m.kind === kind);
  const action = useAction();
  return (
    <Modal title={row ? "编辑审核策略" : "添加审核策略"} onClose={close}>
      <Form
        onSubmit={(data) =>
          void action.run(async () => {
            await api(
              row ? "/prompts/" + row.id : "/prompts",
              row ? "PUT" : "POST",
              {
                name: data.get("name"),
                modelKind: kind,
                modelId: data.get("model"),
                prompt: data.get("prompt"),
                keywords: splitKeywords(String(data.get("keywords"))),
                enabled,
              },
            );
            close();
            refresh();
          })
        }
      >
        <div className="modal-body">
          <Field label="策略名称">
            <input required name="name" defaultValue={row?.name} />
          </Field>
          <div className="form-grid">
            <Field label="模型类型">
              <select
                value={kind}
                onChange={(e) => setKind(e.target.value as ModelKind)}
              >
                <KindOptions />
              </select>
            </Field>
            <Field label="核查模型">
              <select
                key={kind}
                name="model"
                required={enabled}
                defaultValue={
                  available.find((m) => m.id === row?.modelId)?.id ?? ""
                }
              >
                <option value="">
                  {available.length ? "请选择模型" : "此类型暂无已启用模型"}
                </option>
                {available.map((m) => (
                  <option key={m.id} value={m.id}>
                    {m.name}
                  </option>
                ))}
              </select>
            </Field>
          </div>
          <Field
            label="审核提示词"
            hint={
              kind === "moderation"
                ? "专用审核接口返回风险标签；此处记录该策略的复核标准。"
                : "模型将依据此提示词判定内容，并返回结构化结果。"
            }
          >
            <textarea
              required
              name="prompt"
              rows={5}
              defaultValue={row?.prompt}
            />
          </Field>
          <Field
            label="关键词"
            hint="多个词用逗号或换行分隔。图片审核须由模型返回 OCR 文本。"
          >
            <textarea
              required
              name="keywords"
              rows={2}
              defaultValue={row?.keywords.join("，")}
            />
          </Field>
          <label className="check-label">
            <input
              type="checkbox"
              checked={enabled}
              onChange={(e) => setEnabled(e.target.checked)}
            />
            启用策略
          </label>
          <Feedback error={action.error} />
        </div>
        <SaveBar busy={action.busy} onClose={close} />
      </Form>
    </Modal>
  );
}

export function LiveInspectionPrompts({ revision, refresh }: LiveProps) {
  const resource = useResource<{ prompts: Prompt[] }>("/prompts", revision);
  const models = useResource<{ models: ModelOption[] }>(
    "/prompts/models",
    revision,
  );
  const [edit, setEdit] = useState<Prompt | "new">();
  return (
    <>
      <PageHeader
        title="AI 审核策略"
        description="将审核提示词、关键词与模型绑定，供访问 Key 上传时使用。"
      >
        <button
          className="primary"
          disabled={!models.data}
          onClick={() => setEdit("new")}
        >
          添加策略
        </button>
      </PageHeader>
      <Table
        headers={["策略", "关键词", "核查模型", "状态", "操作"]}
        error={resource.error ?? models.error}
        loading={!resource.data || !models.data}
      >
        {resource.data?.prompts.map((p) => {
          const model = models.data?.models.find((m) => m.id === p.modelId);
          const ready =
            p.enabled && model?.enabled && model.kind === p.modelKind;
          return (
            <tr key={p.id}>
              <td>
                <div className="name-cell">
                  <div>
                    <strong>{p.name}</strong>
                    <small>{p.preset ? "系统预设" : "自定义"}</small>
                  </div>
                </div>
              </td>
              <td>{p.keywords.join("、")}</td>
              <td>
                {model?.name ?? "尚未绑定"}
                <br />
                {modelKindLabels[p.modelKind]}
              </td>
              <td>
                <Badge
                  tone={ready ? "success" : p.enabled ? "warning" : "neutral"}
                >
                  {ready ? "已启用" : p.enabled ? "模型不可用" : "已停用"}
                </Badge>
              </td>
              <td>
                <button onClick={() => setEdit(p)}>编辑</button>
              </td>
            </tr>
          );
        })}
      </Table>
      {edit && (
        <LivePromptForm
          row={edit === "new" ? undefined : edit}
          models={models.data?.models ?? []}
          close={() => setEdit(undefined)}
          refresh={refresh}
        />
      )}
    </>
  );
}
