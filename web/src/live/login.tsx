import { useNavigate } from "react-router-dom";
import logo from "../../../docs/assets/steward-icon.svg?url";
import { Field, Form } from "../components";
import { api, useAction } from "./api";

export function LiveLogin() {
  const navigate = useNavigate();
  const action = useAction();

  return (
    <main className="login-page">
      <div className="login-brand">
        <img src={logo} alt="Steward" />
      </div>
      <section className="login-card">
        <h1>登录 Steward</h1>
        <p>使用服务器账户密码和身份验证器登录。</p>
        <Form
          onSubmit={(data) =>
            void action.run(async () => {
              await api("/auth/login", "POST", {
                email: String(data.get("email")).trim(),
                password: data.get("password"),
                otp: data.get("otp"),
              });
              navigate("/live", { replace: true });
            })
          }
        >
          <Field label="邮箱">
            <input type="email" name="email" autoComplete="username" required />
          </Field>
          <Field label="密码">
            <input
              type="password"
              name="password"
              autoComplete="current-password"
              required
            />
          </Field>
          <Field label="动态验证码或恢复码">
            <input
              name="otp"
              autoComplete="one-time-code"
              pattern="([0-9]{6}|[Rr][Cc]\x2d[A-Za-z2-7]{16})"
              maxLength={19}
              required
            />
          </Field>
          {action.error && (
            <p role="alert" className="inline-error">
              {action.error}
            </p>
          )}
          <button className="primary" disabled={action.busy}>
            {action.busy ? "正在登录…" : "登录"}
          </button>
        </Form>
      </section>
    </main>
  );
}
