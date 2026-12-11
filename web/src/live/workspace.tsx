import { useEffect, useRef, useState } from "react";
import {
  Link,
  matchPath,
  NavLink,
  Navigate,
  Route,
  Routes,
  useLocation,
  useNavigate,
} from "react-router-dom";
import {
  Database,
  FileClock,
  Folder,
  KeyRound,
  LogOut,
  RefreshCw,
  Users,
  Activity,
  ChartNoAxesCombined,
  Fingerprint,
  Mail,
  Server,
  Sparkles,
  ScanLine,
  ChevronDown,
  HardDrive,
} from "lucide-react";
import { Notice, PageHeader } from "../components";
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
import { LiveKeys, LiveTransfers } from "./keys";
import { LiveRules } from "./rules";
import {
  LiveInspectionModels,
  LiveInspectionPrompts,
} from "./features-inspection";
import {
  LiveAuditLog,
  LiveOverview,
  LiveMonitor,
  LiveNotifications,
} from "./features-operations";
import { LiveAccountSecurity } from "./features-account";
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
    <main className="login-page">
      <div className="login-brand">
        <img src={logo} alt="Steward" />
        <h1>Steward</h1>
        <p>文件存储与治理平台</p>
      </div>
      <section className="login-card">
        <h2>服务端工作空间</h2>
        {user === null ? (
          <p>请从分配给你的登录地址进入工作空间。</p>
        ) : error ? (
          <>
            <p role="alert">{error}</p>
            <button
              onClick={() => {
                setError("");
                reload((value) => value + 1);
              }}
            >
              重新连接
            </button>
          </>
        ) : (
          <p role="status">正在连接服务…</p>
        )}
      </section>
    </main>
  );
}
export interface LiveProps {
  permissions: string[];
  buckets: ServerBucket[];
  revision: number;
  refresh: () => void;
  user: ServerUser;
}

const userMenus = [
  { path: "buckets", label: "存储桶", icon: Folder },
  { path: "keys", label: "访问 Key", icon: KeyRound },
  { path: "transfer", label: "文件传输", icon: Database },
  { path: "audits", label: "操作记录", icon: FileClock },
  { path: "account", label: "账户安全", icon: Fingerprint },
];

function ServerConsole({
  user,
  logout,
}: {
  user: ServerUser;
  logout: () => void;
}) {
  const { pathname } = useLocation();
  const [revision, setRevision] = useState(0);
  const refresh = () => setRevision((v) => v + 1);
  const buckets = useResource<{ buckets: ServerBucket[] }>(
    "/buckets",
    revision,
  );
  const action = useAction();
  const grants = useResource<{ permissions: string[] }>(
    "/permissions",
    revision,
    true,
  );
  const permissions = grants.data?.permissions ?? [];
  const props = {
    permissions,
    user,
    buckets: buckets.data?.buckets ?? [],
    revision,
    refresh,
  };
  const adminMenus = [
    {
      permission: "overview",
      path: "admin/overview",
      label: "平台概览",
      icon: Activity,
      page: <LiveOverview {...props} />,
    },
    {
      permission: "buckets",
      path: "admin/buckets",
      label: "桶管理",
      icon: Database,
      page: <LiveBuckets {...props} loading={!buckets.data} />,
    },
    {
      permission: "users",
      path: "users",
      label: "用户与授权",
      icon: Users,
      page: <LiveUsers {...props} />,
    },
    {
      permission: "monitor",
      path: "admin/monitor",
      label: "整体监控",
      icon: ChartNoAxesCombined,
      page: <LiveMonitor {...props} />,
    },
    {
      permission: "audit",
      path: "admin/audits",
      label: "审计日志",
      icon: FileClock,
      page: <LiveAuditLog {...props} />,
    },
    {
      permission: "inspection",
      path: "rules",
      label: "文件头规则",
      icon: ScanLine,
      page: <LiveRules {...props} />,
    },
    {
      permission: "inspection",
      path: "admin/prompts",
      label: "AI 审核策略",
      icon: Sparkles,
      page: <LiveInspectionPrompts {...props} />,
    },
    {
      permission: "models",
      path: "admin/models",
      label: "模型配置",
      icon: Server,
      page: <LiveInspectionModels {...props} />,
    },
    {
      permission: "notifications",
      path: "admin/notifications",
      label: "SMTP 与告警",
      icon: Mail,
      page: <LiveNotifications {...props} />,
    },
  ].filter(
    (item) =>
      permissions.includes(item.permission) ||
      (item.permission === "users" && permissions.includes("groups")),
  );
  const matchesPage = (item: { path: string }) =>
    matchPath({ path: "/live/" + item.path, end: false }, pathname);
  const adminPage = adminMenus.find(matchesPage);
  const currentPage = adminPage ?? userMenus.find(matchesPage);
  const spaceName = adminPage ? "管理控制台" : "用户工作空间";
  const adminHome = adminMenus.length ? "/live/" + adminMenus[0].path : undefined;
  const loadingGrants = !grants.data && !grants.error;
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
        {loadingGrants ? (
          <aside className="sidebar live-sidebar" aria-busy="true" />
        ) : (
          <WorkspaceSidebar
            admin={Boolean(adminPage)}
            adminHome={adminHome}
            items={adminPage ? adminMenus : userMenus}
            currentPath={currentPage?.path}
          />
        )}
        <main>
          <div className="live-breadcrumb">
            <span>
              {loadingGrants ? "服务端工作空间" : spaceName}
              {!loadingGrants && currentPage && " / " + currentPage.label}
            </span>
            <button onClick={refresh}>
              <RefreshCw size={13} />
              刷新
            </button>
          </div>
          {action.error && <Notice warning>{action.error}</Notice>}
          {buckets.error && <Notice warning>{buckets.error}</Notice>}
          {grants.error && <Notice warning>{grants.error}</Notice>}
          <Routes>
            <Route
              index
              element={
                loadingGrants ? (
                  <PageHeader title="正在加载权限…" />
                ) : (
                  <Navigate replace to={adminHome ?? "/live/buckets"} />
                )
              }
            />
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
            <Route
              path="account"
              element={<LiveAccountSecurity {...props} />}
            />
            <Route path="audits" element={<LiveAuditLog {...props} mine />} />
            {adminMenus.map((item) => (
              <Route key={item.path} path={item.path} element={item.page} />
            ))}
            <Route
              path="*"
              element={
                <PageHeader
                  title={loadingGrants ? "正在加载权限…" : "页面不可访问"}
                >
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

function WorkspaceSidebar({
  admin,
  adminHome,
  items,
  currentPath,
}: {
  admin: boolean;
  adminHome?: string;
  items: typeof userMenus;
  currentPath?: string;
}) {
  const navigate = useNavigate();
  const navRef = useRef<HTMLElement>(null);
  useEffect(() => {
    const nav = navRef.current;
    if (!nav || nav.scrollWidth <= nav.clientWidth) return;
    const link = nav.querySelector<HTMLAnchorElement>('[aria-current="page"]');
    if (!link) return;
    const item = link.getBoundingClientRect();
    const viewport = nav.getBoundingClientRect();
    if (item.left < viewport.left) {
      nav.scrollLeft += item.left - viewport.left;
    } else if (item.right > viewport.right) {
      nav.scrollLeft += item.right - viewport.right;
    }
  }, [currentPath]);
  return (
    <aside className="sidebar live-sidebar">
      <div className="workspace-switch">
        {adminHome ? (
          <label>
            <span className="workspace-icon">
              <HardDrive size={17} />
            </span>
            <select
              aria-label="切换工作区"
              value={admin ? "admin" : "user"}
              onChange={(event) =>
                navigate(event.target.value === "admin" ? adminHome : "/live/buckets")
              }
            >
              <option value="user">用户工作空间</option>
              <option value="admin">管理控制台</option>
            </select>
            <ChevronDown size={14} />
          </label>
        ) : (
          <div className="live-single-workspace">
            <span className="workspace-icon">
              <HardDrive size={17} />
            </span>
            <strong>用户工作空间</strong>
          </div>
        )}
      </div>
      <div className="nav-label">{admin ? "平台管理" : "我的工作空间"}</div>
      <nav ref={navRef} aria-label={admin ? "管理控制台" : "用户工作空间"}>
        {items.map((item) => (
          <NavLink key={item.path} to={"/live/" + item.path}>
            <item.icon size={18} />
            <span>{item.label}</span>
          </NavLink>
        ))}
      </nav>
      <a className="live-prototype" href="/demo/">
        返回交互原型
      </a>
    </aside>
  );
}
