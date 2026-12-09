import { useState } from "react";
import { Link, useNavigate } from "react-router-dom";
import { KeyRound, ShieldCheck } from "lucide-react";
import logo from "../../docs/assets/steward-icon.svg?url";
import {
  Avatar,
  Badge,
  Field,
  Form,
  Modal,
  Notice,
  PageHeader,
} from "./components";
import {
  DEMO_OTP,
  DEMO_PASSWORD,
  hasPermission,
  validPassword,
} from "./domain";
import { service } from "./service";
import { useStore, useUser } from "./store";
import type { User } from "./types";
export function LoginPage() {
  const { db, setUserId, run, busy } = useStore();
  const navigate = useNavigate();
  const [candidate, setCandidate] = useState<User>();
  const [error, setError] = useState("");
  return (
    <div className="login-page">
      <div className="login-brand">
        <img src={logo} alt="Steward" />
        <h1>Steward</h1>
        <p>文件存储与治理平台</p>
      </div>
      <section className="login-card">
        <span className="login-eyebrow">
          <ShieldCheck size={16} />
          安全访问工作空间
        </span>
        <h2>
          {candidate
            ? candidate.totp
              ? "验证你的身份"
              : "绑定身份验证器"
            : "登录 Steward"}
        </h2>
        <p className="muted">
          {candidate
            ? "输入身份验证器中的 6 位一次性验证码。"
            : "使用账户密码与 TOTP 双重验证登录。"}
        </p>
        <Form
          key={candidate?.id ?? "password"}
          onSubmit={async (data) => {
            setError("");
            if (!candidate) {
              const email = String(data.get("email")).trim();
              const password = String(data.get("password"));
              const user = db.users.find(
                (item) =>
                  item.email.toLowerCase() === email.toLowerCase() &&
                  item.enabled,
              );
              if (
                !validPassword(password) ||
                password !== DEMO_PASSWORD ||
                !user
              ) {
                setError("账户不可用或演示密码不正确。");
                await run(service.recordLogin(email, false));
                return;
              }
              setCandidate(user);
            } else {
              if (String(data.get("otp")) !== DEMO_OTP) {
                setError("验证码错误，请使用演示验证码。");
                await run(service.recordLogin(candidate.email, false));
                return;
              }
              if (
                !candidate.totp &&
                !(await run(service.bindTotp(candidate.id)))
              )
                return;
              if (await run(service.recordLogin(candidate.email, true))) {
                setUserId(candidate.id);
                navigate(
                  hasPermission(db, candidate, "overview")
                    ? "/admin/overview"
                    : "/buckets",
                  { replace: true },
                );
              }
            }
          }}
        >
          {candidate ? (
            <>
              {!candidate.totp && (
                <div className="setup-key">
                  <span>演示绑定密钥</span>
                  <code>STEW ARDD EMOK EY00</code>
                  <small>使用下方测试验证码体验绑定流程。</small>
                </div>
              )}
              <Field label="一次性验证码">
                <input
                  name="otp"
                  required
                  inputMode="numeric"
                  pattern="[0-9]{6}"
                  maxLength={6}
                  autoComplete="one-time-code"
                  autoFocus
                  placeholder="6 位验证码"
                />
              </Field>
            </>
          ) : (
            <>
              <Field label="邮箱">
                <input
                  type="email"
                  name="email"
                  required
                  defaultValue="admin@steward.local"
                  autoComplete="username"
                />
              </Field>
              <Field label="密码">
                <input
                  type="password"
                  name="password"
                  required
                  minLength={32}
                  maxLength={32}
                  autoComplete="current-password"
                  placeholder="固定 32 位复杂密码"
                />
              </Field>
            </>
          )}
          {error && (
            <div className="inline-error" role="alert">
              {error}
            </div>
          )}
          <button type="submit" className="primary full-width" disabled={busy}>
            {busy ? "验证中…" : candidate ? "验证并进入" : "继续"}
          </button>
          {candidate && (
            <button
              type="button"
              className="text-button full-width"
              onClick={() => {
                setCandidate(undefined);
                setError("");
              }}
            >
              返回密码登录
            </button>
          )}
        </Form>
        <details className="demo-credentials" open>
          <summary>查看演示登录信息</summary>
          <p>
            账户 <code>admin@steward.local</code>
          </p>
          <p>
            密码 <code className="break-word">{DEMO_PASSWORD}</code>
          </p>
          <p>
            TOTP <code>{DEMO_OTP}</code>
          </p>
          <small>仅供原型体验，未连接真实认证服务。</small>
        </details>
      </section>
      <p className="login-footer">
        <Link to="/live">登录服务端工作空间</Link>
      </p>
    </div>
  );
}
export function AccountPage() {
  const { run, busy, userId } = useStore();
  const user = useUser()!;
  const [bind, setBind] = useState(false);
  const [error, setError] = useState("");
  const [recovery, setRecovery] = useState(false);
  return (
    <>
      <PageHeader title="账户安全" description="管理你的登录身份与双重验证。" />
      <section className="panel account-profile">
        <Avatar name={user.name} />
        <div>
          <h2>{user.name}</h2>
          <p>{user.email}</p>
        </div>
        <Badge tone="success">
          {user.enabled ? "账户已启用" : "账户已停用"}
        </Badge>
      </section>
      <div className="settings-grid">
        <section className="panel">
          <div className="panel-heading">
            <h2>
              <KeyRound size={17} />
              双重验证
            </h2>
            <Badge tone={user.totp ? "success" : "warning"}>
              {user.totp ? "已绑定" : "待绑定"}
            </Badge>
          </div>
          <div className="panel-body">
            <p>密码验证后，使用身份验证器中的 TOTP 验证码完成登录。</p>
            <div className="button-row">
              <button className="primary" onClick={() => setBind(true)}>
                {user.totp ? "重新绑定验证器" : "绑定验证器"}
              </button>
              <button onClick={() => setRecovery(true)}>查看演示恢复码</button>
            </div>
          </div>
        </section>
        <section className="panel">
          <div className="panel-heading">
            <h2>密码策略</h2>
          </div>
          <div className="panel-body">
            <ul className="policy-list">
              <li>固定 32 位字符</li>
              <li>包含大写、小写字母、数字和符号</li>
              <li>使用 TOTP 完成第二步验证</li>
            </ul>
            <Link to="/login" className="inline">
              体验登录流程
            </Link>
          </div>
        </section>
      </div>
      {bind && (
        <Modal title="绑定身份验证器" onClose={() => setBind(false)}>
          <Form
            onSubmit={async (data) => {
              if (String(data.get("otp")) !== DEMO_OTP) {
                setError("请输入演示验证码 123456。");
                return;
              }
              if (await run(service.bindTotp(userId!), "TOTP 演示绑定完成"))
                setBind(false);
            }}
          >
            <div className="modal-body">
              <Notice>这是演示绑定流程，请使用验证码 123456。</Notice>
              <div className="setup-key">
                <span>演示绑定密钥</span>
                <code>STEW ARDD EMOK EY00</code>
              </div>
              <Field label="验证器代码">
                <input
                  name="otp"
                  required
                  pattern="[0-9]{6}"
                  inputMode="numeric"
                  maxLength={6}
                />
              </Field>
              {error && <div className="inline-error">{error}</div>}
            </div>
            <div className="modal-footer">
              <button type="button" onClick={() => setBind(false)}>
                取消
              </button>
              <button type="submit" className="primary" disabled={busy}>
                完成绑定
              </button>
            </div>
          </Form>
        </Modal>
      )}
      {recovery && (
        <Modal title="演示恢复码" onClose={() => setRecovery(false)}>
          <div className="modal-body">
            <p className="muted">以下为占位恢复码，仅用于确认界面。</p>
            <div className="recovery-codes">
              {["DEMO-A72B", "DEMO-98CD", "DEMO-12EF", "DEMO-46GH"].map(
                (code) => (
                  <code key={code}>{code}</code>
                ),
              )}
            </div>
          </div>
          <div className="modal-footer">
            <button onClick={() => setRecovery(false)}>关闭</button>
          </div>
        </Modal>
      )}
    </>
  );
}
