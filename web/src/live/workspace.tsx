import { useEffect, useState } from "react";
import { Link, NavLink, Navigate, Route, Routes } from "react-router-dom";
import {
  Database,
  FileClock,
  Folder,
  KeyRound,
  LogOut,
  RefreshCw,
  ShieldCheck,
  Users,
} from "lucide-react";
import { Field, Form, Notice, PageHeader } from "../components";
import logo from "../../../docs/assets/steward-icon.svg?url";
import {
  api,
  ApiError,
  errorText,
  type ServerUser,
  type ServerBucket,
  useResource,
  useAction,
} from "./api";
import { LiveBuckets, LiveBucketFiles, LiveUsers } from "./storage";
import { LiveKeys, LiveTransfers, LiveAudits } from "./keys";
import { LiveRules } from "./rules";
import "./workspace.css";

export function LiveWorkspace() {
  const [user, setUser] = useState<ServerUser | null>();
  const [error, setError] = useState("");
  const [revision, reload] = useState(0);
  useEffect(() => {
    const request = new AbortController();
    api<{ user: ServerUser }>("/auth/me", "GET", undefined, request.signal)
      .then((data) => {
        if (!request.signal.aborted) setUser(data.user);
      })
      .catch((err) => {
        if (request.signal.aborted) return;
        if (err instanceof ApiError && err.status === 401) setUser(null);
        else setError(errorText(err));
      });
    const onExpire = () => {
      setError("");
      setUser(null);
    };
    window.addEventListener("steward-session-expired", onExpire);
    return () => {
      request.abort();
      window.removeEventListener("steward-session-expired", onExpire);
    };
  }, [revision]);
  if (user)
    return (
      <ServerConsole key={user.id} user={user} logout={() => setUser(null)} />
    );
  return (
    <div className="login-page">
      <div className="login-brand">
        <img src={logo} alt="Steward" />
        <h1>Steward</h1>
        <p>文件存储与治理平台</p>
      </div>
      {user === null ? (
        <ServerLogin onLogin={setUser} />
      ) : (
        <section className="login-card">
          <h2>服务端工作空间</h2>
          {error ? (
            <>
              <p role="alert">{error}</p>
              <button
                onClick={() => {
                  setError("");
                  reload(revision + 1);
                }}
              >
                重新连接
              </button>
            </>
          ) : (
            <p role="status">正在连接服务…</p>
          )}
        </section>
      )}
      <p className="login-footer">
        <Link to="/">进入 v0.1.0 交互原型</Link>
      </p>
    </div>
  );
}
function ServerLogin({ onLogin }: { onLogin: (user: ServerUser) => void }) {
  const action = useAction();
  return (
    <section className="login-card">
      <span className="login-eyebrow">
        <ShieldCheck size={16} />
        服务端工作空间
      </span>
      <h2>登录 Steward</h2>
      <p>使用服务器账户密码和身份验证器登录。</p>
      <Form
        onSubmit={(data) =>
          void action.run(async () => {
            await api("/auth/login", "POST", {
              email: String(data.get("email")).trim(),
              password: data.get("password"),
              otp: data.get("otp"),
            });
            onLogin((await api<{ user: ServerUser }>("/auth/me")).user);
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
        <Field label="TOTP 验证码">
          <input
            name="otp"
            autoComplete="one-time-code"
            inputMode="numeric"
            pattern="[0-9]{6}"
            maxLength={6}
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
  );
}
export interface LiveProps {
  buckets: ServerBucket[];
  revision: number;
  refresh: () => void;
  user: ServerUser;
}
function ServerConsole({
  user,
  logout,
}: {
  user: ServerUser;
  logout: () => void;
}) {
  const [revision, setRevision] = useState(0);
  const refresh = () => setRevision((v) => v + 1);
  const buckets = useResource<{ buckets: ServerBucket[] }>(
    "/buckets",
    revision,
  );
  const action = useAction();
  const props = {
    user,
    buckets: buckets.data?.buckets ?? [],
    revision,
    refresh,
  };
  return (
    <div className="live-shell">
      <header className="live-header">
        <Link to="/live" className="live-brand">
          <img src={logo} alt="" />
          Steward
        </Link>
        <span className="live-space">服务端工作空间</span>
        <span className="live-account">{user.name}</span>
        <button
          onClick={() =>
            void action.run(async () => {
              await api("/auth/logout", "POST");
              logout();
            })
          }
          disabled={action.busy}
        >
          <LogOut size={14} />
          退出
        </button>
      </header>
      <div className="live-layout">
        <aside>
          <nav aria-label="服务端导航">
            <NavLink end to="/live/buckets">
              <Folder size={17} />
              存储桶
            </NavLink>
            <NavLink to="/live/keys">
              <KeyRound size={17} />
              访问 Key
            </NavLink>
            <NavLink to="/live/transfer">
              <Database size={17} />
              文件传输
            </NavLink>
            <NavLink to="/live/audits">
              <FileClock size={17} />
              操作记录
            </NavLink>
            {user.role === "admin" && (
              <NavLink to="/live/rules">
                <ShieldCheck size={17} />
                文件头规则
              </NavLink>
            )}
            {user.role === "admin" && (
              <NavLink to="/live/users">
                <Users size={17} />
                用户与授权
              </NavLink>
            )}
          </nav>
          <Link className="live-prototype" to="/">
            返回交互原型
          </Link>
        </aside>
        <main>
          <div className="live-breadcrumb">
            <span>Steward / 服务端工作空间</span>
            <button onClick={refresh}>
              <RefreshCw size={13} />
              刷新
            </button>
          </div>
          {action.error && <Notice warning>{action.error}</Notice>}
          {buckets.error && <Notice warning>{buckets.error}</Notice>}
          <Routes>
            <Route index element={<Navigate replace to="buckets" />} />
            <Route
              path="buckets"
              element={
                <LiveBuckets
                  {...props}
                  loading={!buckets.data && !buckets.error}
                />
              }
            />
            <Route
              path="buckets/:id"
              element={<LiveBucketFiles {...props} />}
            />
            <Route path="keys" element={<LiveKeys {...props} />} />
            <Route path="transfer" element={<LiveTransfers {...props} />} />
            <Route path="audits" element={<LiveAudits {...props} />} />
            {user.role === "admin" && (
              <Route path="rules" element={<LiveRules {...props} />} />
            )}
            {user.role === "admin" && (
              <Route path="users" element={<LiveUsers {...props} />} />
            )}
            <Route
              path="*"
              element={
                <PageHeader title="页面不可访问">
                  <Link to="/live/buckets">返回存储桶</Link>
                </PageHeader>
              }
            />
          </Routes>
        </main>
      </div>
    </div>
  );
}
