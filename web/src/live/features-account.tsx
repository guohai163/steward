import { useState } from "react";
import { Field, Form, Modal, PageHeader, SaveBar } from "../components";
import { api, useAction, type ServerUser } from "./api";
import { Feedback } from "./shared";
import type { LiveProps } from "./workspace";

export function EditLiveUser({
  row,
  admin,
  close,
  refresh,
}: {
  row: ServerUser;
  admin: boolean;
  close: () => void;
  refresh: () => void;
}) {
  const action = useAction();
  return (
    <Modal title="编辑用户" onClose={close}>
      <Form
        onSubmit={(data) =>
          void action.run(async () => {
            await api("/users/" + encodeURIComponent(row.id), "PUT", {
              name: data.get("name"),
              email: admin ? data.get("email") : row.email,
              role: admin ? data.get("role") : row.role,
              enabled: data.get("enabled") === "on",
            });
            close();
            refresh();
          })
        }
      >
        <div className="modal-body">
          <Field label="姓名">
            <input name="name" required defaultValue={row.name} />
          </Field>
          <Field label="邮箱">
            <input
              name="email"
              type="email"
              readOnly={!admin}
              required
              defaultValue={row.email}
            />
          </Field>
          <Field label="角色">
            <select disabled={!admin} name="role" defaultValue={row.role}>
              <option value="member">成员</option>
              <option value="admin">管理员</option>
            </select>
          </Field>
          <label className="check-label">
            <input
              name="enabled"
              type="checkbox"
              defaultChecked={row.enabled}
            />
            启用账户
          </label>
          <Feedback error={action.error} />
        </div>
        <SaveBar busy={action.busy} onClose={close} />
      </Form>
    </Modal>
  );
}

export function LiveAccountSecurity({ user }: LiveProps) {
  const [mode, setMode] = useState<"rebind" | "recover">();
  const [seed, setSeed] = useState("");
  const [codes, setCodes] = useState<string[]>([]);
  const action = useAction();
  const close = () => {
    setMode(undefined);
    setSeed("");
    setCodes([]);
  };
  return (
    <>
      <PageHeader title="账户安全" description={user.email} />
      <section className="panel">
        <div className="panel-heading">
          <h2>双因素认证</h2>
        </div>
        <div className="panel-body">
          <p>
            使用身份验证器生成 6
            位动态验证码。更换设备时，可验证新设备并重新绑定。
          </p>
          <button onClick={() => setMode("rebind")}>重新绑定身份验证器</button>
        </div>
      </section>
      <section className="panel">
        <div className="panel-heading">
          <h2>恢复码</h2>
        </div>
        <div className="panel-body">
          <p>
            身份验证器不可用时，可使用密码和一个未用过的恢复码登录。生成新码会替换整组旧码。
          </p>
          <button onClick={() => setMode("recover")}>生成恢复码</button>
        </div>
      </section>
      {mode && !seed && !codes.length && (
        <Modal
          title={mode === "rebind" ? "验证身份并重绑" : "验证身份并生成恢复码"}
          onClose={close}
        >
          <Form
            onSubmit={(data) =>
              void action.run(async () => {
                const proof = {
                  password: data.get("password"),
                  otp: data.get("otp"),
                };
                if (mode === "rebind") {
                  const v = await api<{ totpSecret: string }>(
                    "/account/totp/start",
                    "POST",
                    proof,
                  );
                  setSeed(v.totpSecret);
                } else {
                  const v = await api<{ codes: string[] }>(
                    "/account/recovery-codes",
                    "POST",
                    proof,
                  );
                  setCodes(v.codes);
                }
              })
            }
          >
            <div className="modal-body">
              <Field label="当前密码">
                <input
                  type="password"
                  name="password"
                  autoComplete="current-password"
                  required
                />
              </Field>
              <Field
                label="动态验证码或恢复码"
                hint="若刚使用动态码登录，请等待身份验证器生成下一组验证码。"
              >
                <input name="otp" autoComplete="one-time-code" required />
              </Field>
              <Feedback error={action.error} />
            </div>
            <SaveBar busy={action.busy} onClose={close} text="验证身份" />
          </Form>
        </Modal>
      )}
      {seed && (
        <Modal title="验证新身份验证器" onClose={close}>
          <Form
            onSubmit={(data) =>
              void action.run(async () => {
                await api("/account/totp/confirm", "POST", {
                  otp: data.get("otp"),
                });
                close();
                window.dispatchEvent(new Event("steward-session-expired"));
              })
            }
          >
            <div className="modal-body">
              <Field
                label="新设备设置密钥"
                hint="在身份验证器中添加此 Base32 密钥，选择 30 秒、6 位动态码。"
              >
                <input readOnly className="mono" value={seed} />
              </Field>
              <Field
                label="新设备验证码"
                hint="确认后须重新登录，旧恢复码同时失效。"
              >
                <input
                  name="otp"
                  inputMode="numeric"
                  pattern="[0-9]{6}"
                  required
                  autoComplete="one-time-code"
                />
              </Field>
              <Feedback error={action.error} />
            </div>
            <SaveBar busy={action.busy} onClose={close} text="确认重绑" />
          </Form>
        </Modal>
      )}
      {!!codes.length && (
        <Modal title="保存一次性恢复码" onClose={close}>
          <div className="modal-body">
            <Field
              label="恢复码"
              hint="请将这一组恢复码保存在安全位置，每个恢复码只能使用一次。"
            >
              <textarea
                readOnly
                rows={8}
                className="mono"
                value={codes.join("\n")}
              />
            </Field>
          </div>
          <div className="modal-footer">
            <button className="primary" onClick={close}>
              已保存
            </button>
          </div>
        </Modal>
      )}
    </>
  );
}
