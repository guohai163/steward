import { useState } from "react";
import { Mail, Plus, ShieldCheck, SlidersHorizontal } from "lucide-react";
import {
  Badge,
  Empty,
  Field,
  Form,
  Modal,
  Notice,
  PageHeader,
  SaveBar,
  Select,
  Toggle,
} from "./components";
import { newId, service } from "./service";
import { modelKindLabels, type ModelKind } from "./inspection";
import { useStore } from "./store";
import type { InspectionModel, NotificationSettings } from "./types";
function ModelForm({
  model,
  onClose,
}: {
  model?: InspectionModel;
  onClose: () => void;
}) {
  const { run, busy, userId } = useStore();
  const [enabled, setEnabled] = useState(model?.enabled ?? false);
  return (
    <Modal title={model ? "编辑核查模型" : "添加核查模型"} onClose={onClose}>
      <Form
        onSubmit={async (data) => {
          const next: InspectionModel = {
            id: model?.id ?? newId(),
            name: String(data.get("name")).trim(),
            kind: data.get("kind") as ModelKind,
            purpose: data.get("purpose") as InspectionModel["purpose"],
            endpoint: String(data.get("endpoint")).trim(),
            model: String(data.get("model")).trim(),
            enabled,
            credentialSet: true,
          };
          if (await run(service.saveModel(userId!, next), "核查模型已保存"))
            onClose();
        }}
      >
        <div className="modal-body">
          <Field label="配置名称">
            <input required name="name" defaultValue={model?.name} />
          </Field>
          <Field label="模型类型">
            <select name="kind" defaultValue={model?.kind ?? "moderation"}>
              {Object.entries(modelKindLabels).map(([kind, label]) => (
                <option key={kind} value={kind}>
                  {label}
                </option>
              ))}
            </select>
          </Field>
          <Field label="核查用途">
            <select name="purpose" defaultValue={model?.purpose}>
              {["文本核查", "图片核查", "OCR 敏感信息", "多媒体内容核查"].map(
                (purpose) => (
                  <option key={purpose}>{purpose}</option>
                ),
              )}
            </select>
          </Field>
          <Field label="服务地址">
            <input
              required
              type="url"
              name="endpoint"
              defaultValue={model?.endpoint}
              placeholder="https://inspection.example.com/v1"
            />
          </Field>
          <Field label="模型标识">
            <input
              required
              name="model"
              defaultValue={model?.model}
              placeholder="text-safety"
            />
          </Field>
          <Field label="服务密钥" hint="输入内容仅用于本次演示，不持久化。">
            <input
              type="password"
              autoComplete="new-password"
              placeholder={
                model?.credentialSet
                  ? "•••••••• 已配置（演示）"
                  : "演示密钥，无需填写"
              }
            />
          </Field>
          <Toggle
            checked={enabled}
            onChange={setEnabled}
            label="启用此核查模型"
          />
        </div>
        <SaveBar onClose={onClose} busy={busy} />
      </Form>
    </Modal>
  );
}
export function ModelsPage() {
  const { db, userId, run, busy } = useStore();
  const [editing, setEditing] = useState<InspectionModel | "new">();
  const [result, setResult] = useState("success");
  return (
    <>
      <PageHeader
        title="模型配置"
        description="配置文件内容安全核查使用的模型服务。"
      >
        <button className="primary" onClick={() => setEditing("new")}>
          <Plus size={16} />
          添加模型
        </button>
      </PageHeader>
      <Notice>
        此页面演示配置与连接结果。实际模型调用由后续核查流水线接入。
      </Notice>
      <section className="panel">
        <div className="toolbar">
          <span className="inline">
            <ShieldCheck size={16} />
            文件内容安全核查
          </span>
          <div className="toolbar-count">
            <Select
              label="演示连接结果"
              value={result}
              onChange={setResult}
              options={[
                { value: "success", label: "模拟测试成功" },
                { value: "failure", label: "模拟测试失败" },
              ]}
            />
          </div>
        </div>
        <div className="table-wrap">
          <table>
            <thead>
              <tr>
                <th>模型配置</th>
                <th>模型类型</th>
                <th>核查用途</th>
                <th>服务地址</th>
                <th>状态</th>
                <th>操作</th>
              </tr>
            </thead>
            <tbody>
              {db.models.map((model) => (
                <tr key={model.id}>
                  <td>
                    <div className="name-cell">
                      <span className="bucket-icon">
                        <SlidersHorizontal size={19} />
                      </span>
                      <div>
                        <strong>{model.name}</strong>
                        <small>{model.model}</small>
                      </div>
                    </div>
                  </td>
                  <td>{modelKindLabels[model.kind ?? "moderation"]}</td>
                  <td>
                    <Badge>{model.purpose}</Badge>
                  </td>
                  <td className="endpoint-cell">{model.endpoint}</td>
                  <td>
                    <Badge tone={model.enabled ? "success" : "neutral"}>
                      {model.enabled ? "已启用" : "已停用"}
                    </Badge>
                  </td>
                  <td>
                    <div className="button-row">
                      <button onClick={() => setEditing(model)}>编辑</button>
                      <button
                        disabled={busy}
                        onClick={() =>
                          run(
                            service.testConnection(
                              userId!,
                              "models",
                              model.name,
                              result === "success",
                            ),
                            result === "success"
                              ? "模型演示连接成功"
                              : "模型演示连接失败",
                            result !== "success",
                          )
                        }
                      >
                        测试连接
                      </button>
                    </div>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
          {!db.models.length && <Empty title="尚未配置核查模型" />}
        </div>
      </section>
      {editing && (
        <ModelForm
          model={editing === "new" ? undefined : editing}
          onClose={() => setEditing(undefined)}
        />
      )}
    </>
  );
}
export function NotificationsPage() {
  const { db, userId, run, busy } = useStore();
  const [settings, setSettings] = useState<NotificationSettings>({
    ...db.notifications,
  });
  const [failure, setFailure] = useState(false);
  const [saved, setSaved] = useState(false);
  const change = <K extends keyof NotificationSettings>(
    key: K,
    value: NotificationSettings[K],
  ) => {
    setSettings((current) => ({ ...current, [key]: value }));
    setSaved(false);
  };
  return (
    <>
      <PageHeader
        title="SMTP 与告警"
        description="通过邮件接收容量、索引和安全事件通知。"
      />
      <Form
        onSubmit={async () => {
          if (
            await run(
              service.saveNotifications(userId!, {
                ...settings,
                credentialSet: true,
              }),
              "邮件与告警配置已保存",
            )
          )
            setSaved(true);
        }}
      >
        <div className="settings-grid">
          <section className="panel">
            <div className="panel-heading">
              <h2>
                <Mail size={17} />
                邮件服务
              </h2>
              <Badge tone="info">SMTP</Badge>
            </div>
            <div className="panel-body">
              <Field label="SMTP 主机">
                <input
                  required
                  value={settings.host}
                  onChange={(event) => change("host", event.target.value)}
                />
              </Field>
              <div className="form-grid">
                <Field label="端口">
                  <input
                    type="number"
                    required
                    min="1"
                    max="65535"
                    value={settings.port}
                    onChange={(event) =>
                      change("port", Number(event.target.value))
                    }
                  />
                </Field>
                <Field label="加密方式">
                  <select
                    value={settings.encryption}
                    onChange={(event) =>
                      change(
                        "encryption",
                        event.target
                          .value as NotificationSettings["encryption"],
                      )
                    }
                  >
                    <option>STARTTLS</option>
                    <option>TLS</option>
                  </select>
                </Field>
              </div>
              <Field label="用户名">
                <input
                  required
                  value={settings.username}
                  onChange={(event) => change("username", event.target.value)}
                  autoComplete="off"
                />
              </Field>
              <Field label="SMTP 密码" hint="演示密钥不保存，请使用虚构值。">
                <input
                  type="password"
                  autoComplete="new-password"
                  placeholder="•••••••• 已配置（演示）"
                />
              </Field>
              <Field label="发件人邮箱">
                <input
                  type="email"
                  required
                  value={settings.from}
                  onChange={(event) => change("from", event.target.value)}
                />
              </Field>
              <Field label="告警收件人" hint="多个地址用英文逗号分隔。">
                <input
                  type="email"
                  multiple
                  required
                  value={settings.recipients}
                  onChange={(event) => change("recipients", event.target.value)}
                />
              </Field>
            </div>
          </section>
          <div>
            <section className="panel">
              <div className="panel-heading">
                <h2>告警规则</h2>
              </div>
              <div className="panel-body">
                <Toggle
                  label="桶容量告警"
                  checked={settings.capacityEnabled}
                  onChange={(value) => change("capacityEnabled", value)}
                />
                <Field label="已用配额阈值（%）">
                  <input
                    type="number"
                    required
                    min="1"
                    max="100"
                    disabled={!settings.capacityEnabled}
                    value={settings.threshold}
                    onChange={(event) =>
                      change("threshold", Number(event.target.value))
                    }
                  />
                </Field>
                <Toggle
                  label="远程桶索引失败"
                  checked={settings.indexFailure}
                  onChange={(value) => change("indexFailure", value)}
                />
                <Toggle
                  label="检测到恶意请求"
                  checked={settings.maliciousRequests}
                  onChange={(value) => change("maliciousRequests", value)}
                />
              </div>
            </section>
            <section className="panel test-panel">
              <div className="panel-heading">
                <h2>测试告警邮件</h2>
              </div>
              <div className="panel-body">
                <p className="muted">使用已保存的配置演示邮件发送结果。</p>
                <Toggle
                  label="模拟 SMTP 连接失败"
                  checked={failure}
                  onChange={setFailure}
                />
                <button
                  type="button"
                  disabled={busy}
                  onClick={() =>
                    run(
                      service.testConnection(
                        userId!,
                        "notifications",
                        db.notifications.host,
                        !failure,
                      ),
                      failure
                        ? "演示邮件发送失败"
                        : "测试邮件演示成功，未实际发送",
                      failure,
                    )
                  }
                >
                  <Mail size={15} />
                  发送测试邮件
                </button>
              </div>
            </section>
          </div>
        </div>
        <div className="settings-save">
          <span className="muted">
            {saved ? "配置已保存" : "变更后保存配置以应用告警规则。"}
          </span>
          <button type="submit" className="primary" disabled={busy}>
            {busy ? "保存中…" : "保存配置"}
          </button>
        </div>
      </Form>
    </>
  );
}
