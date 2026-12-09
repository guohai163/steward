import { useState } from "react";
import { Link, useParams } from "react-router-dom";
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
import { accessModeLabels, formatBytes, validPassword } from "../domain";
import type { AccessMode } from "../types";
import {
  api,
  useAction,
  useResource,
  type ServerFile,
  type ServerUser,
} from "./api";
import { Feedback, Table } from "./shared";
import type { LiveProps } from "./workspace";

export function LiveBuckets({
  user,
  buckets,
  refresh,
  loading,
}: LiveProps & { loading: boolean }) {
  const [create, setCreate] = useState(false);
  const action = useAction();
  return (
    <>
      <PageHeader
        title="存储桶"
        description="查看服务器上的本地桶、配额和当前授权。"
      >
        {user.role === "admin" && (
          <button className="primary" onClick={() => setCreate(true)}>
            创建本地桶
          </button>
        )}
      </PageHeader>
      <Table
        headers={["存储桶", "权限", "已用容量", "配额", "文件数", "操作"]}
        loading={loading}
        empty={!buckets.length ? "暂无已授权的桶" : undefined}
      >
        {buckets.map((bucket) => (
          <tr key={bucket.id}>
            <td>
              <strong>{bucket.name}</strong>
            </td>
            <td>
              <Badge>{accessModeLabels[bucket.access]}</Badge>
            </td>
            <td>{bucket.used == null ? "—" : formatBytes(bucket.used)}</td>
            <td>{bucket.quota ? formatBytes(bucket.quota) : "未设配额"}</td>
            <td>{bucket.count ?? "—"}</td>
            <td>
              {bucket.access !== "write" && (
                <Link to={"/live/buckets/" + bucket.id}>查看文件</Link>
              )}{" "}
              <Link to={"/live/keys?bucketId=" + encodeURIComponent(bucket.id)}>
                签发 Key
              </Link>
            </td>
          </tr>
        ))}
      </Table>
      {create && (
        <Modal title="创建本地桶" onClose={() => setCreate(false)}>
          <Form
            onSubmit={(data) =>
              void action.run(async () => {
                await api("/buckets", "POST", {
                  name: String(data.get("name")).trim(),
                  quota: Number(data.get("quota")) * 1024 ** 2,
                });
                setCreate(false);
                refresh();
              })
            }
          >
            <div className="modal-body">
              <Field label="桶名">
                <input required name="name" placeholder="product-assets" />
              </Field>
              <Field label="配额（MiB）" hint="填 0 表示未设置配额。">
                <input
                  required
                  min="0"
                  max={Math.floor(Number.MAX_SAFE_INTEGER / 1024 ** 2)}
                  type="number"
                  name="quota"
                  defaultValue={0}
                />
              </Field>
              <Feedback {...action} />
            </div>
            <SaveBar
              text="创建桶"
              busy={action.busy}
              onClose={() => setCreate(false)}
            />
          </Form>
        </Modal>
      )}
    </>
  );
}
export function LiveBucketFiles({ buckets, revision }: LiveProps) {
  const { id = "" } = useParams();
  const bucket = buckets.find((item) => item.id === id);
  const [q, setQ] = useState("");
  const files = useResource<{ files: ServerFile[] }>(
    "/buckets/" + encodeURIComponent(id) + "/files",
    revision,
  );
  const list = (files.data?.files ?? []).filter((file) =>
    file.path.toLowerCase().includes(q.toLowerCase()),
  );
  return (
    <>
      <PageHeader title={bucket?.name ?? "桶内文件"}>
        <Link className="button" to="/live/buckets">
          返回存储桶
        </Link>
      </PageHeader>
      <div className="toolbar standalone">
        <SearchInput value={q} onChange={setQ} placeholder="搜索对象路径" />
      </div>
      <Table
        headers={["对象路径", "大小", "文件类型", "写入时间", "操作"]}
        error={files.error}
        loading={!files.data}
        empty={!list.length ? "没有匹配的文件" : undefined}
      >
        {list.map((file) => (
          <tr key={file.path}>
            <td title={file.hash}>{file.path}</td>
            <td>{formatBytes(file.size)}</td>
            <td>{file.mime}</td>
            <td>{new Date(file.createdAt).toLocaleString()}</td>
            <td>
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
            </td>
          </tr>
        ))}
      </Table>
    </>
  );
}

interface ServerGroup {
  id: string;
  name: string;
  memberIds: string[];
}
interface Grants {
  grants: Record<string, AccessMode>;
  groupGrants: Record<string, AccessMode>;
}

export function LiveUsers({ buckets, revision, refresh }: LiveProps) {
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
        <button onClick={() => setGroup("new")}>创建用户组</button>
        <button className="primary" onClick={() => setCreate(true)}>
          创建用户
        </button>
      </PageHeader>
      <Table
        headers={["用户", "邮箱", "角色", "账户状态"]}
        error={users.error}
        loading={!users.data}
      >
        {userRows.map((user) => (
          <tr key={user.id}>
            <td>{user.name}</td>
            <td>{user.email}</td>
            <td>{user.role === "admin" ? "管理员" : "成员"}</td>
            <td>{user.enabled ? "已启用" : "停用"}</td>
          </tr>
        ))}
      </Table>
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
                .filter((u) => u.role !== "admin")
                .map((u) => ({ id: u.id, name: u.name, group: false })),
              ...groupRows.map((g) => ({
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
  const action = useAction();
  return (
    <Modal title={group ? "编辑用户组" : "创建用户组"} onClose={close}>
      <Form
        onSubmit={(data) =>
          void action.run(async () => {
            await api(
              group ? "/groups/" + encodeURIComponent(group.id) : "/groups",
              group ? "PUT" : "POST",
              { name: String(data.get("name")).trim(), memberIds: members },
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
          <Feedback {...action} />
        </div>
        <SaveBar busy={action.busy} onClose={close} />
      </Form>
    </Modal>
  );
}
