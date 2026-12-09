import { EditLiveUser } from "./features-account";
import { useEffect, useState } from "react";
import {
  Link,
  useParams,
  useLocation,
  useSearchParams,
} from "react-router-dom";
import {
  Badge,
  Field,
  Form,
  Modal,
  PageHeader,
  SaveBar,
  SearchInput,
  Toggle,
} from "../components";
import {
  accessModeLabels,
  permissionLabels,
  formatBytes,
  validPassword,
} from "../domain";
import type { AccessMode } from "../types";
import {
  api,
  useAction,
  useResource,
  type ServerFile,
  type ServerBucket,
  type ServerUser,
} from "./api";
import { Feedback, Table } from "./shared";
import type { LiveProps } from "./workspace";

interface DiskView {
  id: string;
  name: string;
  path: string;
  capacity: number;
  free: number;
  used: number;
}
const indexLabels: Record<string, string> = {
  running: "索引中",
  ready: "已同步",
  pending: "待索引",
  failed: "索引异常",
  cancelled: "索引已取消",
};
export function LiveBuckets(props: LiveProps & { loading: boolean }) {
  const { refresh, revision } = props;
  const canManage = useLocation().pathname === "/live/admin/buckets";
  const managed = useResource<{ buckets: ServerBucket[] }>(
    canManage ? "/buckets?manage=true" : "",
    revision,
  );
  const buckets = canManage ? (managed.data?.buckets ?? []) : props.buckets;
  const loading = canManage ? !managed.data && !managed.error : props.loading;
  const [editing, setEditing] = useState<ServerBucket | "new">();
  const [query, setQuery] = useState("");
  const action = useAction();

  const disks = useResource<{ disks: DiskView[] }>(
    canManage ? "/disks" : "",
    revision,
  );
  const running = buckets.some((b) => b.indexStatus === "running");
  useEffect(() => {
    if (!running) return;
    const id = setTimeout(refresh, 2200);
    return () => clearTimeout(id);
  }, [running, refresh]);
  const visible = buckets.filter((b) =>
    b.name.toLowerCase().includes(query.toLowerCase()),
  );
  return (
    <>
      <PageHeader
        title="存储桶"
        description="管理本地存储和远程 S3 代理桶，查看文件和已用配额。"
      >
        {canManage && (
          <button className="primary" onClick={() => setEditing("new")}>
            创建存储桶
          </button>
        )}
      </PageHeader>
      <div className="toolbar standalone">
        <SearchInput value={query} onChange={setQuery} placeholder="搜索桶名" />
      </div>
      <Table
        headers={[
          "存储桶",
          "来源",
          "权限",
          "已用 / 配额",
          "文件数",
          "状态",
          "操作",
        ]}
        loading={loading}
        error={managed.error}
        empty={!visible.length ? "暂无匹配的桶" : undefined}
      >
        {visible.map((b) => (
          <tr key={b.id}>
            <td>
              <strong>{b.name}</strong>
              {b.description && (
                <small className="cell-small">{b.description}</small>
              )}
            </td>
            <td>
              {b.mode === "remote" ? "远程 S3" : "本地磁盘"}
              <small className="cell-small">
                {b.mode === "remote" ? b.physicalBucket : b.diskId}
              </small>
            </td>
            <td>
              <Badge>{accessModeLabels[b.access] ?? "无数据权限"}</Badge>
            </td>
            <td>
              {b.used == null ? "—" : formatBytes(b.used)} /{" "}
              {b.quota ? formatBytes(b.quota) : "未设配额"}
            </td>
            <td>{b.count ?? "—"}</td>
            <td>
              <Badge
                tone={
                  !b.enabled
                    ? "neutral"
                    : b.indexStatus === "failed"
                      ? "warning"
                      : "success"
                }
              >
                {!b.enabled
                  ? "已停用"
                  : b.mode === "remote"
                    ? (indexLabels[b.indexStatus ?? "pending"] ?? "待索引")
                    : "已启用"}
              </Badge>
              {b.lastIndexedAt && (
                <small className="cell-small">
                  快照 {new Date(b.lastIndexedAt).toLocaleString()}
                </small>
              )}
              {b.indexError && (
                <small className="cell-small">{b.indexError}</small>
              )}
            </td>
            <td>
              <div className="button-row">
                {b.enabled && !!b.access && b.access !== "write" && (
                  <Link to={"/live/buckets/" + b.id}>查看文件</Link>
                )}
                {b.enabled && (
                  <Link to={"/live/keys?bucketId=" + encodeURIComponent(b.id)}>
                    签发 Key
                  </Link>
                )}
                {canManage && (
                  <>
                    <button onClick={() => setEditing(b)}>设置</button>
                    <button
                      disabled={action.busy}
                      onClick={() =>
                        void action.run(async () => {
                          await api("/buckets/" + b.id + "/test", "POST");
                        }, b.name + " 连接正常")
                      }
                    >
                      测试连接
                    </button>
                    {b.mode === "remote" && b.enabled && (
                      <button
                        disabled={action.busy}
                        onClick={() =>
                          void action.run(async () => {
                            await api(
                              "/buckets/" + b.id + "/index",
                              b.indexStatus === "running" ? "DELETE" : "POST",
                            );
                            refresh();
                          })
                        }
                      >
                        {b.indexStatus === "running" ? "取消索引" : "立即索引"}
                      </button>
                    )}
                  </>
                )}
              </div>
            </td>
          </tr>
        ))}
      </Table>
      <Feedback {...action} />
      {editing && (
        <BucketConfigForm
          current={editing === "new" ? undefined : editing}
          disks={disks.data?.disks ?? []}
          diskError={disks.error}
          close={() => setEditing(undefined)}
          refresh={refresh}
        />
      )}
    </>
  );
}

function BucketConfigForm({
  current,
  disks,
  diskError,
  close,
  refresh,
}: {
  current?: ServerBucket;
  disks: DiskView[];
  diskError?: string;
  close: () => void;
  refresh: () => void;
}) {
  const [mode, setMode] = useState<ServerBucket["mode"]>(
    current?.mode ?? "local",
  );
  const action = useAction();
  return (
    <Modal title={current ? "桶设置" : "创建存储桶"} onClose={close}>
      <Form
        onSubmit={(d) =>
          void action.run(async () => {
            const extra: Record<string, unknown> = {};
            if (mode === "remote") {
              extra.indexMinutes = Number(d.get("minutes"));
              extra.region = d.get("region");
              if (!current) {
                extra.endpoint = d.get("endpoint");
                extra.physicalBucket = d.get("physicalBucket");
              }
              if (d.get("ak")) extra.accessKey = d.get("ak");
              if (d.get("sk")) extra.secretKey = d.get("sk");
            } else if (!current) {
              extra.diskId = d.get("diskId");
              extra.localPath = d.get("localPath");
            }
            await api(
              current ? "/buckets/" + current.id : "/buckets",
              current ? "PUT" : "POST",
              {
                name: d.get("name"),
                description: d.get("description"),
                quota: Number(d.get("quota")) * 2 ** 20,
                enabled: d.get("enabled") === "on",
                mode,
                ...extra,
              },
            );
            close();
            refresh();
          })
        }
      >
        <div className="modal-body">
          <Field label="桶名">
            <input
              required
              name="name"
              defaultValue={current?.name}
              placeholder="product-assets"
            />
          </Field>
          <Field label="说明">
            <input name="description" defaultValue={current?.description} />
          </Field>
          <div className="form-grid">
            <Field label="存储模式">
              <select
                value={mode}
                disabled={!!current}
                onChange={(e) =>
                  setMode(e.target.value as ServerBucket["mode"])
                }
              >
                <option value="local">本地磁盘</option>
                <option value="remote">远程 S3 代理</option>
              </select>
            </Field>
            <Field label="配额（MiB）" hint="0 表示未设配额。">
              <input
                required
                type="number"
                step="any"
                min="0"
                name="quota"
                defaultValue={(current?.quota ?? 0) / 2 ** 20}
              />
            </Field>
          </div>
          {mode === "local" ? (
            <>
              <Field label="受控磁盘">
                <select
                  name="diskId"
                  required
                  disabled={!!current}
                  defaultValue={current?.diskId ?? "data"}
                >
                  {disks.map((d) => (
                    <option key={d.id} value={d.id}>
                      {d.name} · 剩余 {formatBytes(d.free)}
                    </option>
                  ))}
                </select>
              </Field>
              {diskError && <Feedback error={diskError} />}
              <Field
                label="本地子目录"
                hint="位于选定挂载根下。平台为每个桶分配独立目录。"
              >
                <input
                  name="localPath"
                  disabled={!!current}
                  defaultValue={current?.localPath}
                  placeholder="默认使用桶名"
                />
              </Field>
            </>
          ) : (
            <>
              <Field label="Endpoint">
                <input
                  type="url"
                  required
                  name="endpoint"
                  disabled={!!current}
                  defaultValue={current?.endpoint}
                  placeholder="https://s3.example.com"
                />
              </Field>
              <div className="form-grid">
                <Field label="区域">
                  <input
                    required
                    name="region"
                    defaultValue={current?.region ?? "us-east-1"}
                  />
                </Field>
                <Field label="物理桶名">
                  <input
                    name="physicalBucket"
                    required
                    disabled={!!current}
                    defaultValue={current?.physicalBucket}
                  />
                </Field>
              </div>
              <Field label="访问密钥 ID">
                <input
                  autoComplete="off"
                  name="ak"
                  required={!current}
                  placeholder={current ? "留空保留已配置凭据" : undefined}
                />
              </Field>
              <Field label="访问密钥 Secret">
                <input
                  type="password"
                  autoComplete="new-password"
                  name="sk"
                  required={!current}
                  placeholder={current ? "留空保留已配置凭据" : undefined}
                />
              </Field>
              <Field label="索引间隔（分钟）">
                <input
                  min={1}
                  max={43200}
                  required
                  type="number"
                  name="minutes"
                  defaultValue={current?.indexMinutes ?? 15}
                />
              </Field>
            </>
          )}
          <label className="check-label">
            <input
              type="checkbox"
              name="enabled"
              defaultChecked={current?.enabled ?? true}
            />
            启用此桶
          </label>
          <Feedback {...action} />
        </div>
        <SaveBar
          text={current ? "保存设置" : "创建存储桶"}
          busy={action.busy}
          onClose={close}
        />
      </Form>
    </Modal>
  );
}
const inspectionText = {
  passed: "已放行",
  indexed: "已索引",
  pending: "核查中",
  blocked: "已拦截",
};
export function LiveBucketFiles({ buckets, revision }: LiveProps) {
  const { id = "" } = useParams();
  const bucket = buckets.find((item) => item.id === id);
  const [q, setQ] = useState("");
  const [selected, setSelected] = useState<ServerFile>();
  const [review, setReview] = useState("");
  const [page, setPage] = useState(1);
  const files = useResource<{ files: ServerFile[] }>(
    "/buckets/" + encodeURIComponent(id) + "/files",
    revision,
  );
  const [params, setParams] = useSearchParams();
  const prefix = params.get("prefix") ?? "";
  const all = (files.data?.files ?? []).filter(
    (file) => !review || (file.inspection ?? "passed") === review,
  );
  const scoped = all.filter((file) => file.path.startsWith(prefix));
  const folders = q
    ? []
    : [
        ...new Set(
          scoped
            .map((file) => file.path.slice(prefix.length))
            .filter((name) => name.includes("/"))
            .map((name) => name.split("/")[0]),
        ),
      ].sort();
  const list = q
    ? all.filter((file) => file.path.toLowerCase().includes(q.toLowerCase()))
    : scoped.filter((file) => !file.path.slice(prefix.length).includes("/"));
  const entries = [
    ...folders.map((name) => ({
      name,
      file: undefined as ServerFile | undefined,
    })),
    ...list.map((file) => ({ name: file.path, file })),
  ];
  const pages = Math.max(1, Math.ceil(entries.length / 15));
  const pageNum = Math.min(page, pages);
  const visible = entries.slice((pageNum - 1) * 15, pageNum * 15);
  const visit = (next: string) => {
    setPage(1);
    setQ("");
    setParams(next ? { prefix: next } : {});
  };
  const parts = prefix.split("/").filter(Boolean);
  return (
    <>
      <PageHeader title={bucket?.name ?? "桶内文件"}>
        <Link className="button" to="/live/buckets">
          返回存储桶
        </Link>
      </PageHeader>
      {bucket?.mode === "remote" && (
        <p className="muted">
          {bucket.lastIndexedAt
            ? "最近成功索引 " + new Date(bucket.lastIndexedAt).toLocaleString()
            : "等待首次索引"}{" "}
          · {indexLabels[bucket.indexStatus ?? "pending"]}
        </p>
      )}
      <nav className="button-row" aria-label="桶内目录">
        <button onClick={() => visit("")}>根目录</button>
        {parts.map((part, index) => (
          <button
            key={index}
            onClick={() => visit(parts.slice(0, index + 1).join("/") + "/")}
          >
            {part}
          </button>
        ))}
      </nav>
      <div className="toolbar standalone">
        <SearchInput
          value={q}
          onChange={(value) => {
            setQ(value);
            setPage(1);
          }}
          placeholder="搜索对象路径"
        />
        <select
          aria-label="筛选审核状态"
          value={review}
          onChange={(e) => {
            setReview(e.target.value);
            setPage(1);
          }}
        >
          <option value="">全部审核状态</option>
          {Object.entries(inspectionText).map(([v, name]) => (
            <option value={v} key={v}>
              {name}
            </option>
          ))}
        </select>
      </div>
      <Table
        headers={[
          "对象路径",
          "大小",
          "文件类型",
          "写入时间",
          "审核状态",
          "操作",
        ]}
        error={files.error}
        loading={!files.data}
        empty={!list.length && !folders.length ? "没有匹配的文件" : undefined}
      >
        {visible
          .filter((entry) => !entry.file)
          .map(({ name }) => (
            <tr key={name + "/"}>
              <td>
                <button onClick={() => visit(prefix + name + "/")}>
                  {name}/
                </button>
              </td>
              <td>—</td>
              <td>目录</td>
              <td>—</td>
              <td>—</td>
              <td />
            </tr>
          ))}
        {visible
          .flatMap((entry) => (entry.file ? [entry.file] : []))
          .map((file) => (
            <tr key={file.path}>
              <td title={file.hash}>
                {q ? file.path : file.path.slice(prefix.length)}
              </td>
              <td>{formatBytes(file.size)}</td>
              <td>{file.mime}</td>
              <td>{new Date(file.createdAt).toLocaleString()}</td>
              <td>
                <Badge
                  tone={
                    file.inspection === "blocked"
                      ? "danger"
                      : file.inspection === "pending"
                        ? "warning"
                        : "success"
                  }
                >
                  {inspectionText[file.inspection ?? "passed"]}
                </Badge>
              </td>
              <td>
                <div className="button-row">
                  <button onClick={() => setSelected(file)}>详情</button>
                  {file.inspection !== "blocked" &&
                    file.inspection !== "pending" && (
                      <>
                        <a
                          download
                          href={
                            "/api/v1/buckets/" +
                            encodeURIComponent(id) +
                            "/download?" +
                            new URLSearchParams({ path: file.path })
                          }
                        >
                          下载
                        </a>
                        <Link
                          to={
                            "/live/transfer?" +
                            new URLSearchParams({
                              bucketId: id,
                              path: file.path,
                              operation: "download",
                            })
                          }
                        >
                          通过 Key 下载
                        </Link>
                      </>
                    )}
                </div>
              </td>
            </tr>
          ))}
      </Table>
      {pages > 1 && (
        <div className="table-footer">
          <span>{entries.length} 项</span>
          <div className="pagination">
            <button
              disabled={pageNum <= 1}
              onClick={() => setPage(pageNum - 1)}
            >
              上一页
            </button>
            {pageNum} / {pages}
            <button
              disabled={pageNum >= pages}
              onClick={() => setPage(pageNum + 1)}
            >
              下一页
            </button>
          </div>
        </div>
      )}
      {selected && (
        <Modal title="文件详情" onClose={() => setSelected(undefined)}>
          <div className="modal-body">
            <dl className="details">
              {Object.entries({
                对象路径: selected.path,
                容量: formatBytes(selected.size),
                "MIME 类型": selected.mime,
                写入时间: new Date(selected.createdAt).toLocaleString(),
                审核状态: inspectionText[selected.inspection ?? "passed"],
                "SHA-256": selected.hash || "下游未提供",
                ETag: selected.etag || "—",
              }).map(([k, v]) => (
                <div className="detail-pair" key={k}>
                  <dt>{k}</dt>
                  <dd>{v}</dd>
                </div>
              ))}
            </dl>
          </div>
          <div className="modal-footer">
            <button onClick={() => setSelected(undefined)}>关闭</button>
          </div>
        </Modal>
      )}
    </>
  );
}

interface ServerGroup {
  permissions?: string[];
  id: string;
  name: string;
  memberIds: string[];
}
interface Grants {
  grants: Record<string, AccessMode>;
  groupGrants: Record<string, AccessMode>;
}

export function LiveUsers({
  buckets,
  revision,
  refresh,
  user: actor,
  permissions: actorMenus = [],
}: LiveProps & { permissions?: string[] }) {
  const manageUsers = actor.role === "admin" || actorMenus.includes("users");
  const manageGroups = actor.role === "admin" || actorMenus.includes("groups");
  const [editingUser, setEditingUser] = useState<ServerUser>();
  const users = useResource<{ users: ServerUser[] }>("/users", revision);
  const groups = useResource<{ groups: ServerGroup[] }>("/groups", revision);
  const [create, setCreate] = useState(false);
  const [group, setGroup] = useState<ServerGroup | "new">();
  const [enroll, setEnroll] = useState<{ name: string; secret: string }>();
  const [bucketSelection, setBucket] = useState("");
  const bucketId =
    buckets.find((b) => b.id === bucketSelection)?.id ?? buckets[0]?.id;
  const grantPath = bucketId
    ? "/buckets/" + encodeURIComponent(bucketId) + "/grants"
    : "";
  const grants = useResource<Grants>(grantPath, revision);
  const action = useAction();
  const userRows = users.data?.users ?? [];
  const groupRows = groups.data?.groups ?? [];
  return (
    <>
      <PageHeader title="用户与授权">
        {manageGroups && (
          <button onClick={() => setGroup("new")}>创建用户组</button>
        )}
        {manageUsers && (
          <button className="primary" onClick={() => setCreate(true)}>
            创建用户
          </button>
        )}
      </PageHeader>
      {manageUsers && (
        <Table
          headers={["用户", "邮箱", "角色", "账户状态", "操作"]}
          error={users.error}
          loading={!users.data}
        >
          {userRows.map((user) => (
            <tr key={user.id}>
              <td>{user.name}</td>
              <td>{user.email}</td>
              <td>{user.role === "admin" ? "管理员" : "成员"}</td>
              <td>{user.enabled ? "已启用" : "停用"}</td>
              <td>
                {(actor.role === "admin" || user.role !== "admin") && (
                  <button onClick={() => setEditingUser(user)}>编辑用户</button>
                )}
              </td>
            </tr>
          ))}
        </Table>
      )}
      {editingUser && (
        <EditLiveUser
          row={editingUser}
          admin={actor.role === "admin"}
          refresh={refresh}
          close={() => setEditingUser(undefined)}
        />
      )}
      {manageGroups && (
        <>
          <h2>用户组</h2>
          <Table
            headers={["组名称", "成员", "操作"]}
            error={groups.error}
            loading={!groups.data}
            empty={!groupRows.length ? "暂无用户组" : undefined}
          >
            {groupRows.map((item) => (
              <tr key={item.id}>
                <td>{item.name}</td>
                <td>
                  {(item.memberIds ?? [])
                    .map((id) => userRows.find((u) => u.id === id)?.name ?? id)
                    .join("、") || "暂无成员"}
                </td>
                <td>
                  <button onClick={() => setGroup(item)}>编辑</button>
                </td>
              </tr>
            ))}
          </Table>
        </>
      )}
      <h2>桶授权</h2>
      {!!buckets.length ? (
        <>
          <Field label="存储桶">
            <select
              value={bucketId}
              onChange={(e) => setBucket(e.target.value)}
            >
              {buckets.map((b) => (
                <option key={b.id} value={b.id}>
                  {b.name}
                </option>
              ))}
            </select>
          </Field>
          <Table
            headers={["授权对象", "类型", "直接权限"]}
            loading={!grants.data}
            error={grants.error}
          >
            {[
              ...userRows
                .filter((u) => manageUsers && u.role !== "admin")
                .map((u) => ({ id: u.id, name: u.name, group: false })),
              ...groupRows
                .filter(() => manageGroups)
                .map((g) => ({
                  id: g.id,
                  name: g.name,
                  group: true,
                })),
            ].map((principal) => (
              <tr key={(principal.group ? "g" : "u") + principal.id}>
                <td>{principal.name}</td>
                <td>{principal.group ? "用户组" : "用户"}</td>
                <td>
                  <select
                    aria-label={principal.name + " 桶权限"}
                    disabled={action.busy}
                    value={
                      (principal.group
                        ? grants.data?.groupGrants
                        : grants.data?.grants)?.[principal.id] ?? "none"
                    }
                    onChange={(e) => {
                      const mode = e.target.value;
                      void action.run(async () => {
                        await api(grantPath, "PUT", {
                          [principal.group ? "groupId" : "userId"]:
                            principal.id,
                          mode,
                        });
                        refresh();
                      }, "桶授权已更新");
                    }}
                  >
                    <option value="none">未授权</option>
                    {Object.entries(accessModeLabels).map(([value, label]) => (
                      <option key={value} value={value}>
                        {label}
                      </option>
                    ))}
                  </select>
                </td>
              </tr>
            ))}
          </Table>
        </>
      ) : (
        <p>创建存储桶后即可分配权限。</p>
      )}
      {!create && !group && <Feedback {...action} />}
      {create && (
        <Modal
          title="创建用户"
          onClose={() => {
            if (!action.busy) setCreate(false);
          }}
        >
          <Form
            onSubmit={(data) =>
              void action.run(async () => {
                const name = String(data.get("name")).trim();
                const password = String(data.get("password"));
                if (!validPassword(password))
                  throw new Error(
                    "请输入 32 位密码，含大小写字母、数字和符号。",
                  );
                const created = await api<{ totpSecret: string }>(
                  "/users",
                  "POST",
                  { name, email: String(data.get("email")).trim(), password },
                );
                setCreate(false);
                setEnroll({ name, secret: created.totpSecret });
                refresh();
              })
            }
          >
            <div className="modal-body">
              <Field label="姓名">
                <input name="name" required />
              </Field>
              <Field label="邮箱">
                <input name="email" type="email" required />
              </Field>
              <Field
                label="初始密码"
                hint="固定 32 位，含大小写字母、数字和符号。"
              >
                <input
                  type="password"
                  name="password"
                  minLength={32}
                  maxLength={32}
                  required
                  autoComplete="new-password"
                />
              </Field>
              <Feedback error={action.error} />
            </div>
            <SaveBar
              busy={action.busy}
              text="创建"
              onClose={() => {
                if (!action.busy) setCreate(false);
              }}
            />
          </Form>
        </Modal>
      )}
      {enroll && (
        <Modal title="绑定身份验证器" onClose={() => setEnroll(undefined)}>
          <div className="modal-body">
            <p>
              请将以下设置密钥交给 {enroll.name}
              ，在身份验证器中手动添加基于时间的账户。
            </p>
            <Field label="一次性显示的 TOTP 设置密钥">
              <input
                readOnly
                value={enroll.secret}
                onFocus={(e) => e.currentTarget.select()}
              />
            </Field>
          </div>
          <div className="modal-footer">
            <button onClick={() => setEnroll(undefined)}>已保存</button>
          </div>
        </Modal>
      )}
      {group && (
        <GroupForm
          group={group === "new" ? undefined : group}
          users={userRows}
          close={() => setGroup(undefined)}
          refresh={refresh}
        />
      )}
    </>
  );
}
function GroupForm({
  group,
  users,
  close,
  refresh,
}: {
  group?: ServerGroup;
  users: ServerUser[];
  close: () => void;
  refresh: () => void;
}) {
  const [members, setMembers] = useState(group?.memberIds ?? []);
  const [menus, setMenus] = useState<string[]>(group?.permissions ?? []);
  const action = useAction();
  return (
    <Modal title={group ? "编辑用户组" : "创建用户组"} onClose={close}>
      <Form
        onSubmit={(data) =>
          void action.run(async () => {
            await api(
              group ? "/groups/" + encodeURIComponent(group.id) : "/groups",
              group ? "PUT" : "POST",
              {
                name: String(data.get("name")).trim(),
                memberIds: members,
                permissions: menus,
              },
            );
            close();
            refresh();
          })
        }
      >
        <div className="modal-body">
          <Field label="组名称">
            <input name="name" defaultValue={group?.name} required />
          </Field>
          <fieldset>
            <legend>组成员</legend>
            {users.map((u) => (
              <Toggle
                key={u.id}
                label={u.name + " · " + u.email}
                checked={members.includes(u.id)}
                onChange={(on) =>
                  setMembers((list) =>
                    on ? [...list, u.id] : list.filter((id) => id !== u.id),
                  )
                }
              />
            ))}
          </fieldset>
          <fieldset>
            <legend>管理菜单</legend>
            {Object.entries(permissionLabels).map(([id, label]) => (
              <Toggle
                key={id}
                label={label}
                checked={menus.includes(id)}
                onChange={(enabled) =>
                  setMenus((prev) =>
                    enabled ? [...prev, id] : prev.filter((p) => p !== id),
                  )
                }
              />
            ))}
          </fieldset>
          <Feedback {...action} />
        </div>
        <SaveBar busy={action.busy} onClose={close} />
      </Form>
    </Modal>
  );
}
