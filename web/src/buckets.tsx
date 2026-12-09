import { useEffect, useState } from "react";
import { Link, useParams, useSearchParams } from "react-router-dom";
import {
  ArrowLeft,
  ArrowRight,
  Box,
  Cloud,
  Folder,
  HardDrive,
  Plus,
  RefreshCw,
  Settings2,
} from "lucide-react";
import {
  Badge,
  Capacity,
  Empty,
  Field,
  Form,
  Modal,
  Notice,
  PageHeader,
  SaveBar,
  SearchInput,
  Select,
  Status,
  Toggle,
} from "./components";
import {
  bucketUsage,
  diskUsage,
  formatBytes,
  formatDate,
  GiB,
  grantFor,
  grantLabel,
} from "./domain";
import { newId, service } from "./service";
import { useStore, useUser } from "./store";
import type { Bucket } from "./types";
export function BucketForm({
  bucket,
  onClose,
}: {
  bucket?: Bucket;
  onClose: () => void;
}) {
  const { db, run, busy, userId } = useStore();
  const [mode, setMode] = useState<"local" | "remote">(bucket?.mode ?? "local");
  const [error, setError] = useState("");
  return (
    <Modal title={bucket ? "编辑存储桶" : "创建存储桶"} onClose={onClose}>
      <Form
        onSubmit={async (data) => {
          const quota = Number(data.get("quota")) * GiB;
          if (bucket && quota && quota < bucketUsage(db, bucket).bytes) {
            setError("配额不能小于已用空间。");
            return;
          }
          const next: Bucket = {
            id: bucket?.id ?? newId(),
            name: String(data.get("name")).trim(),
            description: String(data.get("description")).trim(),
            mode,
            enabled: bucket?.enabled ?? true,
            quota,
            indexMinutes:
              mode === "remote" ? Number(data.get("indexMinutes")) : 30,
            indexStatus: bucket?.indexStatus ?? "ready",
            indexJobId: bucket?.indexJobId,
            indexedAt: bucket?.indexedAt,
            indexError: bucket?.indexError,
          };
          if (mode === "local") {
            next.diskId = String(data.get("diskId"));
            next.path = String(data.get("path")).trim();
          } else {
            next.endpoint = String(data.get("endpoint")).trim();
            next.region = String(data.get("region")).trim();
            next.physicalBucket = String(data.get("physicalBucket")).trim();
          }
          if (
            await run(
              service.saveBucket(userId!, next),
              bucket ? "桶配置已更新" : "存储桶已创建",
            )
          )
            onClose();
        }}
      >
        <div className="modal-body">
          <div className="field">
            <span>桶类型</span>
            <div className="mode-options">
              <button
                type="button"
                className={mode === "local" ? "active" : ""}
                onClick={() => !bucket && setMode("local")}
                disabled={!!bucket}
              >
                <HardDrive size={20} />
                <strong>本地存储</strong>
                <small>服务器磁盘目录</small>
              </button>
              <button
                type="button"
                className={mode === "remote" ? "active" : ""}
                onClick={() => !bucket && setMode("remote")}
                disabled={!!bucket}
              >
                <Cloud size={20} />
                <strong>远程代理</strong>
                <small>S3 兼容存储</small>
              </button>
            </div>
          </div>
          <Field label="桶名称">
            <input
              required
              name="name"
              pattern="[a-z0-9][a-z0-9.-]{2,62}"
              title="3–63 位小写字母、数字、点或连字符"
              placeholder="例如 product-assets"
              defaultValue={bucket?.name}
            />
          </Field>
          <Field label="描述">
            <input
              name="description"
              placeholder="简要描述用途"
              defaultValue={bucket?.description}
              maxLength={120}
            />
          </Field>
          {mode === "local" ? (
            <>
              <Field label="存储磁盘">
                <select
                  name="diskId"
                  defaultValue={bucket?.diskId ?? db.disks[0].id}
                >
                  {db.disks.map((disk) => (
                    <option value={disk.id} key={disk.id}>
                      {disk.name} · 剩余{" "}
                      {formatBytes(diskUsage(db, disk.id).free)}
                    </option>
                  ))}
                </select>
              </Field>
              <Field
                label="存储目录"
                hint="服务器上的绝对路径；原型中使用模拟磁盘。"
              >
                <input
                  required
                  name="path"
                  pattern="/.*"
                  defaultValue={bucket?.path}
                  placeholder="/data/steward/bucket-name"
                />
              </Field>
            </>
          ) : (
            <>
              <Field label="S3 Endpoint">
                <input
                  type="url"
                  required
                  name="endpoint"
                  defaultValue={bucket?.endpoint}
                  placeholder="https://s3.example.com"
                />
              </Field>
              <div className="form-grid">
                <Field label="Region">
                  <input
                    required
                    name="region"
                    defaultValue={bucket?.region ?? "us-east-1"}
                  />
                </Field>
                <Field label="物理桶名称">
                  <input
                    required
                    name="physicalBucket"
                    defaultValue={bucket?.physicalBucket}
                    placeholder="existing-bucket"
                  />
                </Field>
              </div>
              <div className="form-grid">
                <Field label="Access Key">
                  <input
                    autoComplete="off"
                    placeholder={
                      bucket ? "•••••••• 已配置（演示）" : "演示凭据，无需填写"
                    }
                  />
                </Field>
                <Field label="Secret Key">
                  <input
                    type="password"
                    autoComplete="new-password"
                    placeholder="填写内容仅用于本次演示"
                  />
                </Field>
              </div>
              <Field label="索引周期">
                <select
                  name="indexMinutes"
                  defaultValue={bucket?.indexMinutes ?? 30}
                >
                  {[5, 15, 30, 60, 360].map((value) => (
                    <option value={value} key={value}>
                      每 {value} 分钟
                    </option>
                  ))}
                </select>
              </Field>
            </>
          )}
          <Field label="容量配额（GB）" hint="填写 0 表示未设置桶配额。">
            <input
              required
              type="number"
              min="0"
              max="1048576"
              name="quota"
              defaultValue={bucket ? bucket.quota / GiB : 256}
            />
          </Field>
          {error && <Notice warning>{error}</Notice>}
        </div>
        <SaveBar
          onClose={onClose}
          busy={busy}
          text={bucket ? "保存更改" : "创建存储桶"}
        />
      </Form>
    </Modal>
  );
}
export function Buckets({ personal = false }: { personal?: boolean }) {
  const { db } = useStore();
  const user = useUser()!;
  const [params, setParams] = useSearchParams();
  const [search, setSearch] = useState(params.get("q") ?? "");
  useEffect(() => {
    setSearch(params.get("q") ?? "");
  }, [params.get("q")]);
  const [mode, setMode] = useState("all");
  const [status, setStatus] = useState("all");
  const [editing, setEditing] = useState<Bucket>();
  const [create, setCreate] = useState(params.get("create") === "1");
  const close = () => {
    setCreate(false);
    setEditing(undefined);
    if (params.has("create")) {
      params.delete("create");
      setParams(params, { replace: true });
    }
  };
  const accessible = db.buckets.filter((bucket) => {
    if (!personal) return true;
    const grant = grantFor(db, user, bucket.id);
    return bucket.enabled && (grant.browse || grant.write);
  });
  const buckets = accessible.filter(
    (bucket) =>
      `${bucket.name} ${bucket.description}`
        .toLowerCase()
        .includes(search.toLowerCase()) &&
      (mode === "all" || bucket.mode === mode) &&
      (status === "all" ||
        (status === "enabled" ? bucket.enabled : !bucket.enabled)),
  );
  return (
    <>
      <PageHeader
        title={personal ? "我的存储桶" : "桶管理"}
        description={
          personal
            ? "访问你有权限的文件空间。"
            : "统一管理本地存储与远程 S3 桶。"
        }
      >
        {!personal && (
          <button className="primary" onClick={() => setCreate(true)}>
            <Plus size={16} />
            创建存储桶
          </button>
        )}
      </PageHeader>
      <section className="panel">
        <div className="toolbar">
          <SearchInput
            value={search}
            onChange={setSearch}
            placeholder="搜索存储桶名称或描述"
          />
          <Select
            label="桶类型"
            value={mode}
            onChange={setMode}
            options={[
              { value: "all", label: "全部类型" },
              { value: "local", label: "本地存储" },
              { value: "remote", label: "远程代理" },
            ]}
          />
          {!personal && (
            <Select
              label="运行状态"
              value={status}
              onChange={setStatus}
              options={[
                { value: "all", label: "全部状态" },
                { value: "enabled", label: "已启用" },
                { value: "disabled", label: "已停用" },
              ]}
            />
          )}
          <span className="toolbar-count">{buckets.length} 个存储桶</span>
        </div>
        <div className="table-wrap">
          <table>
            <thead>
              <tr>
                <th>存储桶</th>
                <th>类型</th>
                <th>容量与配额</th>
                <th>文件数</th>
                <th>{personal ? "访问权限" : "运行状态"}</th>
                <th>索引更新</th>
                <th>
                  <span className="sr-only">操作</span>
                </th>
              </tr>
            </thead>
            <tbody>
              {buckets.map((bucket) => {
                const grant = grantFor(db, user, bucket.id);
                const canList = !personal || grant.browse;
                const usage = canList ? bucketUsage(db, bucket) : undefined;
                return (
                  <tr key={bucket.id}>
                    <td>
                      <div className="name-cell">
                        <span className={`bucket-icon ${bucket.mode}`}>
                          <Box size={20} />
                        </span>
                        <div>
                          {canList ? (
                            <Link
                              to={
                                personal
                                  ? `/buckets/${bucket.id}`
                                  : `/admin/buckets/${bucket.id}`
                              }
                            >
                              {bucket.name}
                            </Link>
                          ) : (
                            <strong>{bucket.name}</strong>
                          )}
                          <small>{bucket.description}</small>
                        </div>
                      </div>
                    </td>
                    <td>
                      <Badge>
                        {bucket.mode === "local" ? "本地存储" : "远程代理"}
                      </Badge>
                    </td>
                    <td>
                      {usage ? (
                        <Capacity used={usage.bytes} quota={bucket.quota} />
                      ) : (
                        "—"
                      )}
                    </td>
                    <td>{usage?.count ?? "—"}</td>
                    <td>
                      {personal ? (
                        <Badge tone="info">{grantLabel(grant)}</Badge>
                      ) : (
                        <Status
                          enabled={bucket.enabled}
                          failed={bucket.indexStatus === "failed"}
                          running={bucket.indexStatus === "running"}
                        />
                      )}
                    </td>
                    <td className="muted">
                      {!canList
                        ? "—"
                        : bucket.mode === "local"
                          ? "实时读取"
                          : formatDate(bucket.indexedAt)}
                    </td>
                    <td>
                      {personal ? (
                        <Link
                          aria-label={
                            canList
                              ? `浏览 ${bucket.name}`
                              : `管理 ${bucket.name} 的访问 Key`
                          }
                          to={
                            canList
                              ? `/buckets/${bucket.id}`
                              : `/keys?bucketId=${encodeURIComponent(bucket.id)}`
                          }
                        >
                          {canList ? <ArrowRight size={17} /> : "访问 Key"}
                        </Link>
                      ) : (
                        <button
                          className="icon-button"
                          aria-label={`编辑 ${bucket.name}`}
                          onClick={() => setEditing(bucket)}
                        >
                          <Settings2 size={16} />
                        </button>
                      )}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
          {!buckets.length && (
            <Empty
              title={
                accessible.length ? "没有匹配的存储桶" : "暂无可访问的存储桶"
              }
              description={
                accessible.length
                  ? "调整搜索或筛选条件。"
                  : "请联系管理员分配桶访问权限。"
              }
            />
          )}
        </div>
        <div className="table-footer">
          共 {buckets.length} 个存储桶<span>本地与远程统一管理</span>
        </div>
      </section>
      {(create || editing) && !personal && (
        <BucketForm bucket={editing} onClose={close} />
      )}
    </>
  );
}
export function BucketDetail() {
  const user = useUser()!;
  const { id } = useParams();
  const { db, run, busy, userId } = useStore();
  const [editing, setEditing] = useState(false);
  const [simulateFailure, setSimulateFailure] = useState(false);
  const [confirm, setConfirm] = useState(false);
  const bucket = db.buckets.find((item) => item.id === id);
  if (!bucket) return <Empty title="存储桶不存在" />;
  const usage = bucketUsage(db, bucket);
  const disk = bucket.diskId ? diskUsage(db, bucket.diskId) : undefined;
  const index = async () => {
    const jobId = newId();
    if (
      await run(service.startIndex(userId!, bucket.id, jobId), "目录索引已启动")
    ) {
      await new Promise((resolve) => setTimeout(resolve, 1400));
      await run(
        service.finishIndex(userId!, bucket.id, jobId, !simulateFailure),
        simulateFailure ? "索引失败，已保留上次快照" : "目录索引已更新",
        simulateFailure,
      );
    }
  };
  return (
    <>
      <Link className="back-link" to="/admin/buckets">
        <ArrowLeft size={14} />
        返回桶管理
      </Link>
      <PageHeader title={bucket.name} description={bucket.description}>
        <button onClick={() => setEditing(true)}>
          <Settings2 size={15} />
          编辑配置
        </button>
        {bucket.enabled && grantFor(db, user, bucket.id).browse && (
          <Link className="button primary" to={`/buckets/${bucket.id}`}>
            <Folder size={15} />
            浏览文件
          </Link>
        )}
      </PageHeader>
      <div className="detail-summary">
        <Badge>{bucket.mode === "local" ? "本地存储" : "远程 S3 代理"}</Badge>
        <Status
          enabled={bucket.enabled}
          failed={bucket.indexStatus === "failed"}
          running={bucket.indexStatus === "running"}
        />
        <span>{usage.count} 个文件</span>
      </div>
      <div className="dashboard-grid">
        <section className="panel">
          <div className="panel-heading">
            <h2>存储配置</h2>
          </div>
          <dl className="details">
            <dt>桶 ID</dt>
            <dd className="mono">{bucket.id}</dd>
            <dt>{bucket.mode === "local" ? "存储目录" : "Endpoint"}</dt>
            <dd className="mono">{bucket.path || bucket.endpoint}</dd>
            {bucket.mode === "remote" && (
              <>
                <dt>Region</dt>
                <dd>{bucket.region}</dd>
                <dt>物理桶</dt>
                <dd>{bucket.physicalBucket}</dd>
                <dt>连接凭据</dt>
                <dd>
                  •••••••• <span className="muted">演示配置</span>
                </dd>
              </>
            )}
            <dt>桶配额</dt>
            <dd>{bucket.quota ? formatBytes(bucket.quota) : "未设置"}</dd>
            <dt>已用空间</dt>
            <dd>{formatBytes(usage.bytes)}</dd>
            <dt>配额剩余</dt>
            <dd>
              {bucket.quota
                ? formatBytes(Math.max(0, bucket.quota - usage.bytes))
                : "未知"}
            </dd>
            {disk && (
              <>
                <dt>磁盘剩余空间</dt>
                <dd>{formatBytes(disk.free)}</dd>
              </>
            )}
          </dl>
        </section>
        <section className="panel">
          <div className="panel-heading">
            <h2>{bucket.mode === "remote" ? "目录索引" : "访问管理"}</h2>
          </div>
          <div className="panel-body">
            {bucket.mode === "remote" ? (
              <>
                <p>
                  索引周期 <strong>每 {bucket.indexMinutes} 分钟</strong>
                </p>
                <p>
                  上次成功 <strong>{formatDate(bucket.indexedAt)}</strong>
                </p>
                {bucket.indexError && (
                  <Notice warning>{bucket.indexError}</Notice>
                )}
                <Toggle
                  label="模拟本次索引失败"
                  checked={simulateFailure}
                  onChange={setSimulateFailure}
                />
                <div className="button-row">
                  <button
                    onClick={index}
                    disabled={
                      busy ||
                      bucket.indexStatus === "running" ||
                      !bucket.enabled
                    }
                  >
                    <RefreshCw
                      size={15}
                      className={bucket.indexStatus === "running" ? "spin" : ""}
                    />
                    {bucket.indexStatus === "running"
                      ? "正在索引…"
                      : bucket.indexStatus === "failed"
                        ? "重试索引"
                        : "立即索引"}
                  </button>
                  <button
                    disabled={busy}
                    onClick={async () => {
                      await run(
                        service.testConnection(
                          userId!,
                          "buckets",
                          bucket.name,
                          !simulateFailure,
                        ),
                        simulateFailure ? "演示连接失败" : "演示连接成功",
                        simulateFailure,
                      );
                    }}
                  >
                    测试连接
                  </button>
                </div>
                <small className="muted">
                  原型按手动操作模拟任务；定时调度将在 Go 后端接入。
                </small>
              </>
            ) : (
              <>
                <p>本地文件通过服务器目录直接读取。</p>
                <p className="muted">
                  桶启用后，仅获得授权的用户和用户组可访问。
                </p>
              </>
            )}
            <div className="divider" />
            <button
              className={bucket.enabled ? "danger-text" : ""}
              onClick={() => setConfirm(true)}
            >
              {bucket.enabled ? "停用访问" : "启用访问"}
            </button>
          </div>
        </section>
      </div>
      {editing && (
        <BucketForm bucket={bucket} onClose={() => setEditing(false)} />
      )}
      {confirm && (
        <Modal
          title={bucket.enabled ? "停用桶访问" : "启用桶访问"}
          onClose={() => setConfirm(false)}
        >
          <div className="modal-body">
            <p>
              {bucket.enabled
                ? "停用后，用户端将无法浏览或下载该桶的文件。"
                : "启用后，已授权的用户即可访问此桶。"}
            </p>
          </div>
          <div className="modal-footer">
            <button onClick={() => setConfirm(false)}>取消</button>
            <button
              className="primary"
              disabled={busy}
              onClick={async () => {
                if (
                  await run(
                    service.saveBucket(userId!, {
                      ...bucket,
                      enabled: !bucket.enabled,
                    }),
                    "访问状态已更新",
                  )
                )
                  setConfirm(false);
              }}
            >
              确认
            </button>
          </div>
        </Modal>
      )}
    </>
  );
}
