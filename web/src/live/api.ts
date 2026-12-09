import { useEffect, useRef, useState } from "react";
import type { AccessMode } from "../types";

export interface ServerUser {
  id: string;
  name: string;
  email: string;
  role: "admin" | "member";
  enabled: boolean;
  totp: boolean;
}
export interface ServerBucket {
  id: string;
  name: string;
  quota: number;
  used?: number;
  count?: number;
  mode: "local" | "remote";
  enabled: boolean;
  description?: string;
  diskId?: string;
  localPath?: string;
  endpoint?: string;
  region?: string;
  physicalBucket?: string;
  credentialSet?: boolean;
  indexMinutes?: number;
  indexStatus?: string;
  lastIndexedAt?: string;
  indexError?: string;
  access: AccessMode;
}
export interface ServerFile {
  inspection?: "passed" | "indexed" | "pending" | "blocked";
  path: string;
  size: number;
  hash: string;
  etag?: string;
  mime: string;
  createdAt: string;
}
export interface ServerKey {
  id: string;
  bucketId: string;
  prefix: string;
  mode: AccessMode;
  protocol: "post" | "s3";
  inspection?: "header" | "ai";
  promptIds?: string[];
  ruleIds: string[];
  expiresAt: string;
  note: string;
  revokedAt?: string;
}
export interface ServerRule {
  id: string;
  name: string;
  mime: string;
  signature: string;
  offset: number;
  enabled: boolean;
}
export interface ServerEvent {
  id: string;
  at: string;
  actor: string;
  action: string;
  target: string;
  result: string;
  detail: string;
  keyId?: string;
}
export class ApiError extends Error {
  readonly status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}
export function errorText(error: unknown) {
  return error instanceof Error ? error.message : "请求失败，请重试。";
}
export async function requireOk(response: Response) {
  if (response.ok) return;
  const body = await response.json().catch(() => null);
  throw new ApiError(
    response.status,
    typeof body?.error === "string"
      ? body.error
      : "无法完成请求（HTTP " + response.status + "），请检查服务连接。",
  );
}
export async function api<T = void>(
  path: string,
  method = "GET",
  body?: unknown,
  signal?: AbortSignal,
): Promise<T> {
  const response = await fetch("/api/v1" + path, {
    method,
    signal,
    credentials: "same-origin",
    cache: "no-store",
    headers:
      body === undefined ? undefined : { "Content-Type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  if (response.status === 401 && !path.startsWith("/auth/"))
    window.dispatchEvent(new Event("steward-session-expired"));
  await requireOk(response);
  if (response.status === 204) return undefined as T;
  return response.json();
}
export function useResource<T>(
  path: string,
  revision = 0,
  retainOnRefresh = false,
): { data?: T; error?: string } {
  const [state, setState] = useState<{
    path: string;
    revision: number;
    data?: T;
    error?: string;
  }>();
  useEffect(() => {
    if (!path) return;
    const controller = new AbortController();
    api<T>(path, "GET", undefined, controller.signal)
      .then((data) => {
        if (!controller.signal.aborted) setState({ path, revision, data });
      })
      .catch((error) => {
        if (!controller.signal.aborted)
          setState({ path, revision, error: errorText(error) });
      });
    return () => controller.abort();
  }, [path, revision]);
  return state?.path === path &&
    (state.revision === revision || retainOnRefresh)
    ? state
    : {};
}
export function useAction() {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [message, setMessage] = useState("");
  const pending = useRef(false);
  const run = async (work: () => Promise<void>, success = "") => {
    if (pending.current) return;
    pending.current = true;
    setBusy(true);
    setError("");
    setMessage("");
    try {
      await work();
      setMessage(success);
    } catch (error) {
      setError(errorText(error));
    } finally {
      pending.current = false;
      setBusy(false);
    }
  };
  return { busy, error, message, run };
}
export function localDateInput(date: Date) {
  return new Date(date.getTime() - date.getTimezoneOffset() * 60000)
    .toISOString()
    .slice(0, 16);
}
export const keyActive = (key: ServerKey) =>
  !key.revokedAt && Date.parse(key.expiresAt) > Date.now();
