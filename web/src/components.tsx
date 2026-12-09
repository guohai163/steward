import {
  useEffect,
  useId,
  useRef,
  type ReactNode,
  type FormEvent,
} from "react";
import { AlertTriangle, ChevronDown, Search, X, Inbox } from "lucide-react";
import {
  accessModes,
  accessModeLabels,
  formatBytes,
  permissionLabels,
} from "./domain";
import type { Bucket, Grant, Permission } from "./types";
export function Badge({
  children,
  tone = "neutral",
}: {
  children: ReactNode;
  tone?: string;
}) {
  return <span className={`badge ${tone}`}>{children}</span>;
}
export function PageHeader({
  title,
  description,
  children,
}: {
  title: string;
  description?: string;
  children?: ReactNode;
}) {
  return (
    <div className="page-heading">
      <div>
        <h1>{title}</h1>
        {description && <p>{description}</p>}
      </div>
      <div className="heading-actions">{children}</div>
    </div>
  );
}
export function Empty({
  title = "暂无数据",
  description = "试试调整筛选条件。",
}: {
  title?: string;
  description?: string;
}) {
  return (
    <div className="empty">
      <Inbox size={32} strokeWidth={1.2} />
      <h3>{title}</h3>
      <p>{description}</p>
    </div>
  );
}
export function SearchInput({
  value,
  onChange,
  placeholder = "搜索…",
}: {
  value: string;
  onChange: (value: string) => void;
  placeholder?: string;
}) {
  return (
    <div className="search-input">
      <Search size={16} />
      <input
        aria-label={placeholder}
        placeholder={placeholder}
        value={value}
        onChange={(event) => onChange(event.target.value)}
      />
      {value && (
        <button aria-label="清除搜索" onClick={() => onChange("")}>
          <X size={14} />
        </button>
      )}
    </div>
  );
}
export function Modal({
  title,
  children,
  onClose,
  wide = false,
}: {
  title: string;
  children: ReactNode;
  onClose: () => void;
  wide?: boolean;
}) {
  const ref = useRef<HTMLDialogElement>(null);
  const titleId = useId();
  useEffect(() => {
    const previous = document.activeElement as HTMLElement;
    ref.current?.showModal();
    return () => previous?.focus();
  }, []);
  return (
    <dialog
      className={`modal ${wide ? "wide" : ""}`}
      ref={ref}
      aria-labelledby={titleId}
      onCancel={onClose}
      onClick={(event) => {
        if (event.target === event.currentTarget) {
          const rect = event.currentTarget.getBoundingClientRect();
          if (
            event.clientX < rect.left ||
            event.clientX > rect.right ||
            event.clientY < rect.top ||
            event.clientY > rect.bottom
          )
            onClose();
        }
      }}
    >
      <div className="modal-header">
        <h2 id={titleId}>{title}</h2>
        <button className="icon-button" aria-label="关闭弹窗" onClick={onClose}>
          <X size={20} />
        </button>
      </div>
      {children}
    </dialog>
  );
}
export function Field({
  label,
  children,
  hint,
}: {
  label: string;
  children: ReactNode;
  hint?: string;
}) {
  return (
    <label className="field">
      <span>{label}</span>
      {children}
      {hint && <small>{hint}</small>}
    </label>
  );
}
export function Form({
  children,
  onSubmit,
}: {
  children: ReactNode;
  onSubmit: (data: FormData) => void;
}) {
  return (
    <form
      onSubmit={(event: FormEvent<HTMLFormElement>) => {
        event.preventDefault();
        onSubmit(new FormData(event.currentTarget));
      }}
    >
      {children}
    </form>
  );
}
export function Toggle({
  checked,
  onChange,
  label,
  disabled = false,
}: {
  checked: boolean;
  onChange: (checked: boolean) => void;
  label: string;
  disabled?: boolean;
}) {
  return (
    <label className="check-label">
      <input
        type="checkbox"
        checked={checked}
        onChange={(event) => onChange(event.target.checked)}
        disabled={disabled}
      />
      <span>{label}</span>
    </label>
  );
}
export function SaveBar({
  onClose,
  busy,
  text = "保存更改",
}: {
  onClose: () => void;
  busy: boolean;
  text?: string;
}) {
  return (
    <div className="modal-footer">
      <button type="button" onClick={onClose}>
        取消
      </button>
      <button type="submit" className="primary" disabled={busy}>
        {busy ? "保存中…" : text}
      </button>
    </div>
  );
}
export function Capacity({ used, quota }: { used: number; quota: number }) {
  const percent = quota ? Math.min(100, (used / quota) * 100) : 0;
  return (
    <div className="capacity">
      <div>
        <span>{formatBytes(used)}</span>
        <small>{quota ? `/ ${formatBytes(quota)}` : "未设配额"}</small>
      </div>
      {quota > 0 && (
        <div className="progress">
          <span
            className={percent > 85 ? "warning" : ""}
            style={{ width: `${percent}%` }}
          />
        </div>
      )}
    </div>
  );
}
export function Status({
  enabled,
  failed = false,
  running = false,
}: {
  enabled: boolean;
  failed?: boolean;
  running?: boolean;
}) {
  return (
    <Badge
      tone={
        !enabled ? "neutral" : failed ? "danger" : running ? "info" : "success"
      }
    >
      <span className="status-dot" />
      {!enabled
        ? "已停用"
        : failed
          ? "索引异常"
          : running
            ? "索引中"
            : "运行正常"}
    </Badge>
  );
}
export function GrantEditor({
  grants,
  onChange,
  buckets,
}: {
  grants: Grant[];
  onChange: (grants: Grant[]) => void;
  buckets: Bucket[];
}) {
  const setMode = (bucketId: string, mode: Grant["mode"] | "") => {
    const rest = grants.filter((grant) => grant.bucketId !== bucketId);
    onChange(mode ? [...rest, { bucketId, mode }] : rest);
  };
  return (
    <div className="grant-table">
      <div className="grant-row muted">
        <span>存储桶</span>
        <span>桶访问权限</span>
      </div>
      {buckets.map((bucket) => {
        const mode =
          grants.find((grant) => grant.bucketId === bucket.id)?.mode ?? "";
        return (
          <label className="grant-row" key={bucket.id}>
            <span>{bucket.name}</span>
            <select
              aria-label={`${bucket.name} 桶访问权限`}
              value={mode}
              onChange={(event) =>
                setMode(bucket.id, event.target.value as Grant["mode"] | "")
              }
            >
              <option value="">未授权</option>
              {mode === "list" && (
                <option value="list">仅浏览目录（旧授权）</option>
              )}
              {accessModes.map((access) => (
                <option key={access} value={access}>
                  {accessModeLabels[access]}
                </option>
              ))}
            </select>
          </label>
        );
      })}
    </div>
  );
}
export function PermissionEditor({
  value,
  onChange,
}: {
  value: Permission[];
  onChange: (value: Permission[]) => void;
}) {
  return (
    <div className="permission-grid">
      {(Object.keys(permissionLabels) as Permission[]).map((permission) => (
        <Toggle
          key={permission}
          label={permissionLabels[permission]}
          checked={value.includes(permission)}
          onChange={(checked) =>
            onChange(
              checked
                ? [...value, permission]
                : value.filter((item) => item !== permission),
            )
          }
        />
      ))}
    </div>
  );
}
export function Notice({
  children,
  warning = false,
}: {
  children: ReactNode;
  warning?: boolean;
}) {
  return (
    <div className={`notice ${warning ? "warning" : ""}`}>
      <AlertTriangle size={17} />
      <span>{children}</span>
    </div>
  );
}
export function Avatar({
  name,
  small = false,
}: {
  name: string;
  small?: boolean;
}) {
  return (
    <span className={`avatar ${small ? "small" : ""}`}>
      {name === "Administrator" ? "A" : name.slice(-2)}
    </span>
  );
}
export function Select({
  value,
  onChange,
  options,
  label,
}: {
  value: string;
  onChange: (value: string) => void;
  options: { value: string; label: string }[];
  label: string;
}) {
  return (
    <label className="select-wrap">
      <span className="sr-only">{label}</span>
      <select value={value} onChange={(event) => onChange(event.target.value)}>
        {options.map((option) => (
          <option key={option.value} value={option.value}>
            {option.label}
          </option>
        ))}
      </select>
      <ChevronDown size={14} />
    </label>
  );
}
