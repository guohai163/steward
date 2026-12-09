import { useMemo, useState } from "react";
import { Link, useParams, useSearchParams } from "react-router-dom";
import {
  ArrowLeft,
  ChevronRight,
  Download,
  File,
  FileImage,
  FileText,
  Folder,
  Home,
  KeyRound,
  Info,
  Video,
} from "lucide-react";
import {
  Badge,
  Empty,
  Modal,
  Notice,
  PageHeader,
  SearchInput,
  Select,
} from "./components";
import { formatBytes, formatDate, grantFor, grantLabel } from "./domain";
import { service } from "./service";
import { useStore, useUser } from "./store";
import type { FileEntry } from "./types";
const inspectionLabels = {
  passed: "核查通过",
  pending: "等待核查",
  blocked: "已拦截",
};
function FileIcon({ name }: { name: string }) {
  const Icon = /\.(png|jpg|jpeg)$/.test(name)
    ? FileImage
    : /\.(mp4|mov)$/.test(name)
      ? Video
      : /\.(pdf|txt|csv)$/.test(name)
        ? FileText
        : File;
  return <Icon size={17} />;
}
export function FilesPage() {
  const { id } = useParams();
  const { db, run, busy, userId } = useStore();
  const user = useUser()!;
  const [params, setParams] = useSearchParams();
  const prefix = params.get("prefix") ?? "";
  const query = params.get("q") ?? "";
  const page = Math.max(1, Number(params.get("page")) || 1);
  const [selected, setSelected] = useState<FileEntry>();
  const [inspection, setInspection] = useState("all");
  const bucket = db.buckets.find((item) => item.id === id);
  const permission = grantFor(db, user, id ?? "");
  const files = db.files.filter((file) => file.bucketId === id);
  const folders = useMemo(
    () =>
      [
        ...new Set(
          files.flatMap((file) => {
            const segments = file.key.split("/");
            return segments
              .slice(0, -1)
              .map((_, index) => segments.slice(0, index + 1).join("/") + "/");
          }),
        ),
      ].sort(),
    [db.files, id],
  );
  if (!bucket) return <Empty title="存储桶不存在" />;
  if (!permission.browse || !bucket.enabled)
    return (
      <Empty
        title="无法访问此存储桶"
        description="当前账户没有浏览权限，或此桶已停用。"
      />
    );
  const updateParams = (next: Record<string, string>) => {
    const copy = new URLSearchParams(params);
    Object.entries(next).forEach(([key, value]) =>
      value ? copy.set(key, value) : copy.delete(key),
    );
    setParams(copy);
  };
  const openFolder = (path: string) => {
    setInspection("all");
    updateParams({ prefix: path, q: "", page: "" });
  };
  const matching = files.filter(
    (file) =>
      (query
        ? file.key.toLowerCase().includes(query.toLowerCase())
        : file.key.startsWith(prefix)) &&
      (inspection === "all" || file.inspection === inspection),
  );
  const childFolders =
    !query && inspection === "all"
      ? folders.filter(
          (folder) =>
            folder.startsWith(prefix) &&
            folder !== prefix &&
            !folder.slice(prefix.length, -1).includes("/"),
        )
      : [];
  const visibleFiles =
    query || inspection !== "all"
      ? matching
      : matching.filter((file) => !file.key.slice(prefix.length).includes("/"));
  const entries: (
    | { kind: "folder"; key: string }
    | { kind: "file"; key: string; file: FileEntry }
  )[] = [
    ...childFolders.map((key) => ({ kind: "folder" as const, key })),
    ...visibleFiles.map((file) => ({
      kind: "file" as const,
      key: file.key,
      file,
    })),
  ];
  const pages = Math.max(1, Math.ceil(entries.length / 10));
  const currentPage = Math.min(page, pages);
  const download = async (file: FileEntry) => {
    if (await run(service.download(userId!, file.id), "已下载演示样例文件")) {
      const blob = new Blob(
        [
          `Steward 演示下载\n\n源文件：${bucket.name}/${file.key}\n标记大小：${formatBytes(file.size)}\n\n本文件为前端原型提供的文本样例，实际文件下载将在 Go 后端接入。\n`,
        ],
        { type: "text/plain;charset=utf-8" },
      );
      const url = URL.createObjectURL(blob);
      const anchor = document.createElement("a");
      anchor.href = url;
      anchor.download = `${file.key.split("/").pop()}.sample.txt`;
      anchor.click();
      setTimeout(() => URL.revokeObjectURL(url), 1000);
    }
  };
  const parts = prefix.split("/").filter(Boolean);
  return (
    <>
      <Link className="back-link" to="/buckets">
        <ArrowLeft size={14} />
        我的存储桶
      </Link>
      <PageHeader title={bucket.name} description={bucket.description}>
        <Badge tone="info">{grantLabel(permission)}</Badge>
        {(permission.read || permission.write) && (
          <Link
            className="button"
            to={
              "/keys?" +
              new URLSearchParams({ bucketId: bucket.id, prefix }).toString()
            }
          >
            <KeyRound size={15} />
            {prefix ? "为此目录创建 Key" : "为此桶创建 Key"}
          </Link>
        )}
      </PageHeader>
      {bucket.mode === "remote" ? (
        <Notice warning={bucket.indexStatus === "failed"}>
          远程目录快照 · 上次成功索引 {formatDate(bucket.indexedAt)}
          {bucket.indexStatus === "failed"
            ? " · 最近索引失败，当前展示上次快照。"
            : ` · 每 ${bucket.indexMinutes} 分钟更新（演示）`}
        </Notice>
      ) : (
        <div className="inline source-label">
          <span className="status-dot success" />
          本地存储 · 直接读取目录
        </div>
      )}
      <section className="panel file-panel">
        <aside className="file-tree">
          <div className="tree-heading">文件目录</div>
          <button
            className={!prefix ? "active" : ""}
            onClick={() => openFolder("")}
          >
            <Home size={15} />
            全部文件
          </button>
          {folders.map((folder) => (
            <button
              key={folder}
              className={prefix === folder ? "active" : ""}
              style={{
                paddingLeft: `${16 + (folder.split("/").length - 2) * 13}px`,
              }}
              onClick={() => openFolder(folder)}
            >
              <Folder size={15} />
              {folder.split("/").at(-2)}
            </button>
          ))}
        </aside>
        <div className="file-content">
          <div className="file-breadcrumb">
            <button onClick={() => openFolder("")}>
              <Home size={14} />
              根目录
            </button>
            {parts.map((part, index) => (
              <span key={index}>
                <ChevronRight size={13} />
                <button
                  onClick={() =>
                    openFolder(parts.slice(0, index + 1).join("/") + "/")
                  }
                >
                  {part}
                </button>
              </span>
            ))}
          </div>
          <div className="toolbar">
            <SearchInput
              value={query}
              onChange={(value) => updateParams({ q: value, page: "" })}
              placeholder="搜索桶内全部文件"
            />
            <Select
              label="核查状态"
              value={inspection}
              onChange={(value) => {
                setInspection(value);
                updateParams({ page: "" });
              }}
              options={[
                { value: "all", label: "全部核查状态" },
                ...Object.entries(inspectionLabels).map(([value, label]) => ({
                  value,
                  label,
                })),
              ]}
            />
          </div>
          <div className="table-wrap">
            <table>
              <thead>
                <tr>
                  <th>名称</th>
                  <th>大小</th>
                  <th>修改时间</th>
                  <th>核查状态</th>
                  <th>操作</th>
                </tr>
              </thead>
              <tbody>
                {entries
                  .slice((currentPage - 1) * 10, currentPage * 10)
                  .map((entry) =>
                    entry.kind === "folder" ? (
                      <tr key={entry.key}>
                        <td>
                          <button
                            className="text-button filename"
                            onClick={() => openFolder(entry.key)}
                          >
                            <Folder size={17} className="folder-color" />
                            {entry.key.slice(prefix.length, -1)}
                          </button>
                        </td>
                        <td className="muted">—</td>
                        <td className="muted">—</td>
                        <td className="muted">—</td>
                        <td>
                          <button
                            className="icon-button"
                            aria-label={`打开目录 ${entry.key}`}
                            onClick={() => openFolder(entry.key)}
                          >
                            <ChevronRight size={16} />
                          </button>
                        </td>
                      </tr>
                    ) : (
                      <tr key={entry.key}>
                        <td>
                          <button
                            className="text-button filename"
                            onClick={() => setSelected(entry.file)}
                          >
                            <FileIcon name={entry.key} />
                            {query ? entry.key : entry.key.slice(prefix.length)}
                          </button>
                        </td>
                        <td className="numeric">
                          {formatBytes(entry.file.size)}
                        </td>
                        <td className="muted">
                          {formatDate(entry.file.modifiedAt)}
                        </td>
                        <td>
                          <Badge
                            tone={
                              entry.file.inspection === "passed"
                                ? "success"
                                : entry.file.inspection === "blocked"
                                  ? "danger"
                                  : "warning"
                            }
                          >
                            {inspectionLabels[entry.file.inspection]}
                          </Badge>
                        </td>
                        <td>
                          <div className="button-row">
                            <button
                              className="icon-button"
                              onClick={() => setSelected(entry.file)}
                              aria-label={`查看 ${entry.key}`}
                            >
                              <Info size={16} />
                            </button>
                            {permission.read && (
                              <button
                                className="icon-button"
                                aria-label={`下载 ${entry.key}`}
                                disabled={
                                  busy || entry.file.inspection !== "passed"
                                }
                                onClick={() => download(entry.file)}
                              >
                                <Download size={16} />
                              </button>
                            )}
                          </div>
                        </td>
                      </tr>
                    ),
                  )}
              </tbody>
            </table>
            {!entries.length && (
              <Empty
                title="此处没有文件"
                description={
                  query
                    ? "尝试搜索其他文件名或路径。"
                    : "此目录为空，或没有符合核查条件的文件。"
                }
              />
            )}
          </div>
          <div className="table-footer">
            <span>共 {entries.length} 项</span>
            <div className="pagination">
              <button
                disabled={currentPage === 1}
                onClick={() => updateParams({ page: String(currentPage - 1) })}
              >
                上一页
              </button>
              <span>
                {currentPage} / {pages}
              </span>
              <button
                disabled={currentPage >= pages}
                onClick={() => updateParams({ page: String(currentPage + 1) })}
              >
                下一页
              </button>
            </div>
          </div>
        </div>
      </section>
      {selected && (
        <Modal title="文件详情" onClose={() => setSelected(undefined)}>
          <div className="modal-body">
            <dl className="details">
              <dt>文件名</dt>
              <dd>{selected.key.split("/").pop()}</dd>
              <dt>逻辑路径</dt>
              <dd className="mono">{selected.key}</dd>
              <dt>大小</dt>
              <dd>{formatBytes(selected.size)}</dd>
              <dt>内容类型</dt>
              <dd>{selected.contentType}</dd>
              <dt>修改时间</dt>
              <dd>{formatDate(selected.modifiedAt)}</dd>
              {bucket.mode === "remote" && (
                <>
                  <dt>索引发现时间</dt>
                  <dd>{formatDate(selected.discoveredAt)}</dd>
                </>
              )}
              <dt>SHA-256</dt>
              <dd className="mono break-word">{selected.hash}</dd>
              <dt>核查状态</dt>
              <dd>{inspectionLabels[selected.inspection]}</dd>
            </dl>
          </div>
          <div className="modal-footer">
            <button onClick={() => setSelected(undefined)}>关闭</button>
            {permission.read && (
              <button
                className="primary"
                disabled={busy || selected.inspection !== "passed"}
                onClick={() => download(selected)}
              >
                <Download size={15} />
                下载样例
              </button>
            )}
          </div>
        </Modal>
      )}
    </>
  );
}
