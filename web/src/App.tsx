import { useEffect, useRef, useState } from "react";
import {
  Link,
  Navigate,
  NavLink,
  Outlet,
  Route,
  Routes,
  useLocation,
  useNavigate,
} from "react-router-dom";
import {
  Activity,
  ArrowLeftToLine,
  ArrowRightToLine,
  Bell,
  Box,
  ChevronDown,
  ChevronRight,
  CircleHelp,
  FileClock,
  HardDrive,
  Home,
  KeyRound,
  Binary,
  MessageSquareText,
  History,
  LayoutDashboard,
  LogOut,
  Mail,
  Menu,
  Search,
  RefreshCw,
  ShieldCheck,
  SlidersHorizontal,
  Users,
  UsersRound,
} from "lucide-react";
import logo from "../../docs/assets/steward-icon.svg?url";
import { Avatar, Badge, Empty, Modal, Notice } from "./components";
import { hasPermission, permissionLabels } from "./domain";
import { useStore, useUser } from "./store";
import { Dashboard, platformAlerts } from "./dashboard";
import { BucketDetail, Buckets } from "./buckets";
import { FilesPage } from "./files";
import { IdentityPage } from "./identity";
import { AuditPage } from "./audit";
import { ModelsPage, NotificationsPage } from "./settings";
import { AccountPage, LoginPage } from "./auth";
import { HeaderRulesPage, PromptRulesPage } from "./inspectionPages";
import { KeyPage, KeyActivityPage } from "./key-pages";
import { service } from "./service";
import type { Permission } from "./types";
const adminNav = [
  { permission: "overview", path: "overview", icon: LayoutDashboard },
  { permission: "buckets", path: "buckets", icon: Box },
  { permission: "users", path: "users", icon: Users },
  { permission: "groups", path: "groups", icon: UsersRound },
  { permission: "monitor", path: "monitor", icon: Activity },
  { permission: "audit", path: "audit", icon: FileClock },
  { permission: "inspection", path: "header-rules", icon: Binary },
  { permission: "inspection", path: "prompt-rules", icon: MessageSquareText },
  { permission: "models", path: "models", icon: SlidersHorizontal },
  { permission: "notifications", path: "notifications", icon: Mail },
] as const;
function adminLabel(item: (typeof adminNav)[number]) {
  if (item.path === "header-rules") return "文件头审核";
  if (item.path === "prompt-rules") return "AI 提示词";
  return permissionLabels[item.permission];
}
const workspaceNav = [
  { path: "/buckets", label: "我的存储桶", icon: Box },
  { path: "/keys", label: "访问 Key", icon: KeyRound },
  { path: "/key-activity", label: "Key 操作记录", icon: History },
  { path: "/account", label: "账户安全", icon: ShieldCheck },
];
function Guard({ permission }: { permission: Permission }) {
  const { db } = useStore();
  const user = useUser()!;
  return hasPermission(db, user, permission) ? (
    <Outlet />
  ) : (
    <Empty
      title="你没有访问此页面的权限"
      description="请切换到已授权的页面，或联系管理员。"
    />
  );
}
function Shell() {
  const { db, setUserId, run, busy } = useStore();
  const user = useUser();
  const location = useLocation();
  const navigate = useNavigate();
  const [collapsed, setCollapsed] = useState(false);
  const [mobile, setMobile] = useState(false);
  const [popover, setPopover] = useState<"account" | "alerts">();
  const [help, setHelp] = useState(false);
  const [reset, setReset] = useState(false);
  const [search, setSearch] = useState("");
  const input = useRef<HTMLInputElement>(null);
  const accountRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    setMobile(false);
    setPopover(undefined);
  }, [location.pathname]);
  useEffect(() => {
    const handler = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        setPopover(undefined);
        setMobile(false);
      }
      if (
        event.key === "/" &&
        !["INPUT", "TEXTAREA", "SELECT"].includes(
          (event.target as HTMLElement).tagName,
        )
      ) {
        event.preventDefault();
        input.current?.focus();
      }
    };
    const outside = (event: PointerEvent) => {
      if (
        accountRef.current &&
        !accountRef.current.contains(event.target as Node)
      )
        setPopover(undefined);
    };
    document.addEventListener("keydown", handler);
    document.addEventListener("pointerdown", outside);
    return () => {
      document.removeEventListener("keydown", handler);
      document.removeEventListener("pointerdown", outside);
    };
  }, []);
  if (!user?.enabled) return <Navigate to="/login" replace />;
  const available = adminNav.filter((item) =>
    hasPermission(db, user, item.permission),
  );
  const admin = location.pathname.startsWith("/admin");
  const current = adminNav.find((item) =>
    location.pathname.startsWith(`/admin/${item.path}`),
  );
  const title = current
    ? adminLabel(current)
    : workspaceNav.find((item) => location.pathname.startsWith(item.path))
        ?.label;
  const alerts = platformAlerts(db);
  return (
    <div
      className={`app-shell ${collapsed ? "collapsed" : ""} ${mobile ? "mobile-open" : ""}`}
    >
      <header className="topbar">
        <div className="brand">
          <button
            className="icon-button mobile-menu"
            aria-label="打开导航"
            onClick={() => setMobile(true)}
          >
            <Menu size={21} />
          </button>
          <Link
            to={available.length ? `/admin/${available[0].path}` : "/buckets"}
          >
            <img src={logo} alt="Steward" />
            <span>Steward</span>
          </Link>
        </div>
        <form
          className="global-search"
          onSubmit={(event) => {
            event.preventDefault();
            navigate(
              `${admin && hasPermission(db, user, "buckets") ? "/admin/buckets" : "/buckets"}?q=${encodeURIComponent(search)}`,
            );
            setSearch("");
          }}
        >
          <Search size={17} />
          <input
            ref={input}
            value={search}
            onChange={(event) => setSearch(event.target.value)}
            aria-label="搜索存储桶"
            placeholder="搜索存储桶，或跳转到…"
          />
          <kbd>/</kbd>
        </form>
        <div className="top-actions" ref={accountRef}>
          <span className="prototype-label">交互原型</span>
          {available.length > 0 && (
            <button
              className={`icon-button bell-button ${popover === "alerts" ? "active" : ""}`}
              aria-label="查看告警"
              aria-expanded={popover === "alerts"}
              onClick={() =>
                setPopover(popover === "alerts" ? undefined : "alerts")
              }
            >
              <Bell size={19} />
              {!!alerts.length && <i />}
            </button>
          )}
          <span className="top-separator" />
          <button
            className="account-button"
            aria-label="账户菜单"
            aria-expanded={popover === "account"}
            onClick={() =>
              setPopover(popover === "account" ? undefined : "account")
            }
          >
            <Avatar name={user.name} small />
            <ChevronDown size={13} />
          </button>
          {popover === "account" && (
            <div className="popover account-popover">
              <div className="popover-profile">
                <strong>{user.name}</strong>
                <small>{user.email}</small>
              </div>
              <Link to="/account">
                <ShieldCheck size={15} />
                账户安全
              </Link>
              <div className="popover-section">演示身份</div>
              {db.users
                .filter((item) => item.enabled)
                .map((item) => (
                  <button
                    key={item.id}
                    className={item.id === user.id ? "selected" : ""}
                    onClick={() => {
                      setUserId(item.id);
                      setPopover(undefined);
                      navigate(
                        hasPermission(db, item, "overview")
                          ? "/admin/overview"
                          : "/buckets",
                      );
                    }}
                  >
                    <Avatar name={item.name} small />
                    <span>{item.name}</span>
                    {item.id === user.id && <Badge tone="info">当前</Badge>}
                  </button>
                ))}
              <div className="divider" />
              <button
                onClick={() => {
                  setReset(true);
                  setPopover(undefined);
                }}
              >
                <RefreshCw size={15} />
                重置演示数据
              </button>
              <button
                onClick={() => {
                  setUserId(null);
                  navigate("/login");
                }}
              >
                <LogOut size={15} />
                退出登录
              </button>
            </div>
          )}
          {popover === "alerts" && (
            <div className="popover alerts-popover">
              <h3>
                存储告警 <Badge tone="warning">{alerts.length}</Badge>
              </h3>
              {alerts.map((alert) => (
                <Link
                  key={alert.title}
                  to={
                    hasPermission(db, user, "buckets")
                      ? `/admin/buckets/${alert.bucketId}`
                      : "/admin/monitor"
                  }
                >
                  <div>
                    <strong>{alert.title}</strong>
                    <small>{alert.detail}</small>
                  </div>
                  <ChevronRight size={14} />
                </Link>
              ))}
              {!alerts.length && <p className="muted">当前没有存储告警。</p>}
            </div>
          )}
        </div>
      </header>
      {mobile && (
        <button
          className="sidebar-scrim"
          aria-label="关闭导航"
          onClick={() => setMobile(false)}
        />
      )}
      <aside className="sidebar">
        <div className="workspace-switch">
          <label>
            <span className="workspace-icon">
              <HardDrive size={17} />
            </span>
            <select
              aria-label="切换工作区"
              value={admin ? "admin" : "user"}
              onChange={(event) =>
                navigate(
                  event.target.value === "admin"
                    ? `/admin/${available[0].path}`
                    : "/buckets",
                )
              }
            >
              <option value="user">用户工作空间</option>
              {available.length > 0 && (
                <option value="admin">管理控制台</option>
              )}
            </select>
            <ChevronDown size={14} />
          </label>
        </div>
        <div className="nav-label">{admin ? "平台管理" : "我的工作空间"}</div>
        <nav aria-label="主导航">
          {admin
            ? available.map((item) => (
                <NavLink
                  key={item.path}
                  to={`/admin/${item.path}`}
                  title={adminLabel(item)}
                >
                  <item.icon size={18} />
                  <span>{adminLabel(item)}</span>
                  {item.path === "buckets" && <em>{db.buckets.length}</em>}
                </NavLink>
              ))
            : workspaceNav.map((item) => (
                <NavLink key={item.path} to={item.path} title={item.label}>
                  <item.icon size={18} />
                  <span>{item.label}</span>
                </NavLink>
              ))}
        </nav>
        {admin && (
          <div className="sidebar-workspace-link">
            <Link to="/buckets">
              <Home size={17} />
              <span>进入用户工作空间</span>
              <ChevronRight size={14} />
            </Link>
          </div>
        )}
        <div className="sidebar-bottom">
          <div className="sidebar-status">
            <span className="status-dot" />
            <span>Steward 文件治理平台</span>
          </div>
          <div className="sidebar-workspace-link">
            <Link to="/live" title="服务端工作空间">
              <HardDrive size={17} />
              <span>服务端工作空间</span>
            </Link>
          </div>
          <button onClick={() => setHelp(true)}>
            <CircleHelp size={18} />
            <span>帮助与说明</span>
          </button>
          <button
            className="collapse-button"
            onClick={() => setCollapsed(!collapsed)}
            aria-label={collapsed ? "展开侧栏" : "收起侧栏"}
          >
            {collapsed ? (
              <ArrowRightToLine size={18} />
            ) : (
              <ArrowLeftToLine size={18} />
            )}
            <span>收起侧栏</span>
          </button>
        </div>
      </aside>
      <main className="main">
        <div className="breadcrumb">
          <span>{admin ? "管理控制台" : "用户工作空间"}</span>
          <span>/</span>
          <strong>{title}</strong>
        </div>
        <div className="page-content">
          <Outlet />
        </div>
      </main>
      {help && (
        <Modal title="Steward 交互原型" onClose={() => setHelp(false)}>
          <div className="modal-body">
            <p>
              在右上角账户菜单切换管理员、审计员和普通用户，体验不同权限下的操作。
            </p>
            <p>
              数据仅保存在当前浏览器。存储连接、文件下载、TOTP、核查服务和邮件发送均为模拟流程。
            </p>
            <p>后续将接入 Go 后端，实现真实存储与安全验证。</p>
          </div>
          <div className="modal-footer">
            <button onClick={() => setHelp(false)}>知道了</button>
          </div>
        </Modal>
      )}
      {reset && (
        <Modal title="重置演示数据" onClose={() => setReset(false)}>
          <div className="modal-body">
            <Notice warning>所有演示更改将被清除，并恢复初始数据。</Notice>
          </div>
          <div className="modal-footer">
            <button onClick={() => setReset(false)}>取消</button>
            <button
              className="primary"
              disabled={busy}
              onClick={async () => {
                if (await run(service.reset(), "演示数据已重置")) {
                  setUserId("admin");
                  setReset(false);
                  navigate("/admin/overview");
                }
              }}
            >
              确认重置
            </button>
          </div>
        </Modal>
      )}
    </div>
  );
}
function HomeRedirect() {
  const { db } = useStore();
  const user = useUser()!;
  const first = adminNav.find((item) =>
    hasPermission(db, user, item.permission),
  );
  return <Navigate to={first ? `/admin/${first.path}` : "/buckets"} replace />;
}
export default function App() {
  return (
    <Routes>
      <Route path="/login" element={<LoginPage />} />
      <Route element={<Shell />}>
        <Route index element={<HomeRedirect />} />
        <Route path="/buckets" element={<Buckets key="personal" personal />} />
        <Route path="/buckets/:id" element={<FilesPage />} />
        <Route path="/account" element={<AccountPage />} />
        <Route path="/keys" element={<KeyPage />} />
        <Route path="/key-activity" element={<KeyActivityPage />} />
        <Route element={<Guard permission="overview" />}>
          <Route path="/admin/overview" element={<Dashboard />} />
        </Route>
        <Route element={<Guard permission="buckets" />}>
          <Route path="/admin/buckets" element={<Buckets key="admin" />} />
          <Route path="/admin/buckets/:id" element={<BucketDetail />} />
        </Route>
        <Route element={<Guard permission="users" />}>
          <Route path="/admin/users" element={<IdentityPage key="users" />} />
        </Route>
        <Route element={<Guard permission="groups" />}>
          <Route
            path="/admin/groups"
            element={<IdentityPage key="groups" groups />}
          />
        </Route>
        <Route element={<Guard permission="monitor" />}>
          <Route
            path="/admin/monitor"
            element={<Dashboard key="monitor" monitoring />}
          />
        </Route>
        <Route element={<Guard permission="audit" />}>
          <Route path="/admin/audit" element={<AuditPage />} />
        </Route>
        <Route element={<Guard permission="models" />}>
          <Route path="/admin/models" element={<ModelsPage />} />
        </Route>
        <Route element={<Guard permission="inspection" />}>
          <Route path="/admin/header-rules" element={<HeaderRulesPage />} />
          <Route path="/admin/prompt-rules" element={<PromptRulesPage />} />
        </Route>
        <Route element={<Guard permission="notifications" />}>
          <Route path="/admin/notifications" element={<NotificationsPage />} />
        </Route>
        <Route
          path="*"
          element={
            <Empty
              title="页面不存在"
              description="从左侧导航打开需要的页面。"
            />
          }
        />
      </Route>
    </Routes>
  );
}
