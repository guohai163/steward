import { useState } from "react";
import { KeyRound, Plus, ShieldCheck, UsersRound } from "lucide-react";
import {
  Avatar,
  Badge,
  Empty,
  Field,
  Form,
  GrantEditor,
  Modal,
  Notice,
  PageHeader,
  PermissionEditor,
  SaveBar,
  SearchInput,
  Toggle,
} from "./components";
import { grantFor, grantLabel, validPassword } from "./domain";
import { newId, service } from "./service";
import { useStore } from "./store";
import type { Group, User } from "./types";
function UserForm({ user, onClose }: { user?: User; onClose: () => void }) {
  const { db, run, userId, busy } = useStore();
  const [groupIds, setGroupIds] = useState(user?.groupIds ?? []);
  const [grants, setGrants] = useState(user?.grants ?? []);
  const [enabled, setEnabled] = useState(user?.enabled ?? true);
  const [error, setError] = useState("");
  return (
    <Modal title={user ? "编辑用户" : "创建用户"} onClose={onClose} wide>
      <Form
        onSubmit={async (data) => {
          if (!user && !validPassword(String(data.get("password")))) {
            setError(
              "密码需要固定 32 位，同时包含大小写字母、数字和符号，且不含空白。",
            );
            return;
          }
          const next: User = {
            id: user?.id ?? newId(),
            name: String(data.get("name")).trim(),
            email: String(data.get("email")).trim(),
            role: user?.role ?? "member",
            enabled,
            groupIds,
            grants,
            totp: user?.totp ?? false,
          };
          if (await run(service.saveUser(userId!, next), "用户与权限已保存"))
            onClose();
        }}
      >
        <div className="modal-body">
          <div className="form-grid">
            <Field label="姓名">
              <input
                name="name"
                defaultValue={user?.name}
                required
                maxLength={60}
              />
            </Field>
            <Field label="登录邮箱">
              <input
                name="email"
                type="email"
                required
                defaultValue={user?.email}
              />
            </Field>
          </div>
          {!user && (
            <Field
              label="初始密码"
              hint="仅验证复杂度，不保存在浏览器。演示登录统一使用预设密码。"
            >
              <input
                name="password"
                type="password"
                autoComplete="new-password"
                required
                minLength={32}
                maxLength={32}
                placeholder="固定 32 位复杂密码"
              />
            </Field>
          )}
          <Toggle
            label="启用此账户"
            checked={enabled}
            onChange={setEnabled}
            disabled={user?.id === "admin"}
          />
          <h3>用户组</h3>
          <div className="permission-grid">
            {db.groups.map((group) => (
              <Toggle
                key={group.id}
                label={group.name}
                checked={groupIds.includes(group.id)}
                onChange={(checked) =>
                  setGroupIds(
                    checked
                      ? [...groupIds, group.id]
                      : groupIds.filter((id) => id !== group.id),
                  )
                }
              />
            ))}
          </div>
          <h3>直接桶授权</h3>
          <p className="muted small-text">
            直接授权与用户组授权合并。取消直接授权后，用户仍可保留来自组的权限。
          </p>
          <GrantEditor
            buckets={db.buckets}
            grants={grants}
            onChange={setGrants}
          />
          {user && (
            <>
              <h3>当前有效权限</h3>
              <div className="grant-table">
                {db.buckets.map((bucket) => {
                  const effective = grantFor(
                    db,
                    { ...user, grants, groupIds, enabled },
                    bucket.id,
                  );
                  if (!effective.browse && !effective.write) return null;
                  return (
                    <div className="grant-row" key={bucket.id}>
                      <span>{bucket.name}</span>
                      <Badge tone="info">{grantLabel(effective)}</Badge>
                    </div>
                  );
                })}
              </div>
            </>
          )}
          {error && <Notice warning>{error}</Notice>}
        </div>
        <SaveBar onClose={onClose} busy={busy} />
      </Form>
    </Modal>
  );
}
function GroupForm({ group, onClose }: { group?: Group; onClose: () => void }) {
  const { db, run, busy, userId } = useStore();
  const [members, setMembers] = useState(
    db.users
      .filter((user) => group && user.groupIds.includes(group.id))
      .map((user) => user.id),
  );
  const [permissions, setPermissions] = useState(group?.permissions ?? []);
  const [grants, setGrants] = useState(group?.grants ?? []);
  return (
    <Modal title={group ? "编辑用户组" : "创建用户组"} onClose={onClose} wide>
      <Form
        onSubmit={async (data) => {
          const next: Group = {
            id: group?.id ?? newId(),
            name: String(data.get("name")).trim(),
            description: String(data.get("description")).trim(),
            permissions,
            grants,
          };
          if (
            await run(
              service.saveGroup(userId!, next, members),
              "用户组及授权已保存",
            )
          )
            onClose();
        }}
      >
        <div className="modal-body">
          <Field label="用户组名称">
            <input
              required
              name="name"
              defaultValue={group?.name}
              maxLength={60}
            />
          </Field>
          <Field label="描述">
            <input
              name="description"
              defaultValue={group?.description}
              maxLength={120}
            />
          </Field>
          <h3>组成员</h3>
          <div className="permission-grid">
            {db.users.map((user) => (
              <Toggle
                key={user.id}
                label={user.name}
                checked={members.includes(user.id)}
                onChange={(checked) =>
                  setMembers(
                    checked
                      ? [...members, user.id]
                      : members.filter((id) => id !== user.id),
                  )
                }
              />
            ))}
          </div>
          <h3>管理端权限</h3>
          <PermissionEditor value={permissions} onChange={setPermissions} />
          <h3>桶访问权限</h3>
          <GrantEditor
            grants={grants}
            buckets={db.buckets}
            onChange={setGrants}
          />
        </div>
        <SaveBar onClose={onClose} busy={busy} />
      </Form>
    </Modal>
  );
}
export function IdentityPage({ groups = false }: { groups?: boolean }) {
  const { db } = useStore();
  const [search, setSearch] = useState("");
  const [userForm, setUserForm] = useState<User | "new">();
  const [groupForm, setGroupForm] = useState<Group | "new">();
  const filteredUsers = db.users.filter((user) =>
    `${user.name} ${user.email}`.toLowerCase().includes(search.toLowerCase()),
  );
  const filteredGroups = db.groups.filter((group) =>
    `${group.name} ${group.description}`.includes(search),
  );
  return (
    <>
      <PageHeader
        title={groups ? "用户组管理" : "用户管理"}
        description={
          groups
            ? "按团队分配管理权限与桶访问权限。"
            : "管理账户、身份验证与文件访问权限。"
        }
      >
        <button
          className="primary"
          onClick={() => (groups ? setGroupForm("new") : setUserForm("new"))}
        >
          <Plus size={16} />
          {groups ? "创建用户组" : "创建用户"}
        </button>
      </PageHeader>
      {!groups && (
        <div className="security-banner">
          <ShieldCheck size={20} />
          <div>
            <strong>密码与 TOTP 双重验证</strong>
            <p>固定 32 位复杂密码，并使用身份验证器提供一次性验证码。</p>
          </div>
          <Badge tone="success">安全策略已启用</Badge>
        </div>
      )}
      <section className="panel">
        <div className="toolbar">
          <SearchInput
            value={search}
            onChange={setSearch}
            placeholder={groups ? "搜索用户组" : "搜索姓名或邮箱"}
          />
          <span className="toolbar-count">
            {groups ? filteredGroups.length : filteredUsers.length}{" "}
            {groups ? "个用户组" : "位用户"}
          </span>
        </div>
        <div className="table-wrap">
          {groups ? (
            <table>
              <thead>
                <tr>
                  <th>用户组</th>
                  <th>成员</th>
                  <th>管理权限</th>
                  <th>桶访问</th>
                  <th>操作</th>
                </tr>
              </thead>
              <tbody>
                {filteredGroups.map((group) => (
                  <tr key={group.id}>
                    <td>
                      <div className="name-cell">
                        <span className="bucket-icon">
                          <UsersRound size={19} />
                        </span>
                        <div>
                          <strong>{group.name}</strong>
                          <small>{group.description}</small>
                        </div>
                      </div>
                    </td>
                    <td>
                      {
                        db.users.filter((user) =>
                          user.groupIds.includes(group.id),
                        ).length
                      }{" "}
                      位成员
                    </td>
                    <td>
                      {group.permissions.length
                        ? `${group.permissions.length} 项功能`
                        : "用户端"}
                    </td>
                    <td>{group.grants.length} 个存储桶</td>
                    <td>
                      <button onClick={() => setGroupForm(group)}>
                        编辑授权
                      </button>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          ) : (
            <table>
              <thead>
                <tr>
                  <th>用户</th>
                  <th>角色 / 用户组</th>
                  <th>账户状态</th>
                  <th>双重验证</th>
                  <th>操作</th>
                </tr>
              </thead>
              <tbody>
                {filteredUsers.map((user) => (
                  <tr key={user.id}>
                    <td>
                      <div className="name-cell">
                        <Avatar name={user.name} small />
                        <div>
                          <strong>{user.name}</strong>
                          <small>{user.email}</small>
                        </div>
                      </div>
                    </td>
                    <td>
                      {user.role === "admin" ? (
                        <Badge tone="info">系统管理员</Badge>
                      ) : (
                        db.groups
                          .filter((group) => user.groupIds.includes(group.id))
                          .map((group) => (
                            <Badge key={group.id}>{group.name}</Badge>
                          ))
                      )}
                    </td>
                    <td>
                      <Badge tone={user.enabled ? "success" : "neutral"}>
                        {user.enabled ? "已启用" : "已停用"}
                      </Badge>
                    </td>
                    <td>
                      <span className="inline">
                        <KeyRound size={14} />
                        {user.totp ? "已绑定 TOTP" : "待绑定"}
                      </span>
                    </td>
                    <td>
                      <button onClick={() => setUserForm(user)}>
                        编辑用户
                      </button>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
          {!(groups ? filteredGroups.length : filteredUsers.length) && (
            <Empty />
          )}
        </div>
      </section>
      {userForm && (
        <UserForm
          user={userForm === "new" ? undefined : userForm}
          onClose={() => setUserForm(undefined)}
        />
      )}
      {groupForm && (
        <GroupForm
          group={groupForm === "new" ? undefined : groupForm}
          onClose={() => setGroupForm(undefined)}
        />
      )}
    </>
  );
}
