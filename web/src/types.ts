import type { AccessKey } from "./access-keys";
import type { HeaderRule, PromptRule } from "./inspection";

export type Permission =
  | "overview"
  | "buckets"
  | "users"
  | "groups"
  | "monitor"
  | "audit"
  | "models"
  | "inspection"
  | "notifications";
export type BucketMode = "local" | "remote";
export type AccessMode = "read" | "write" | "readwrite";
export interface Grant {
  bucketId: string;
  mode: AccessMode | "list"; // The previous prototype allowed directory listing without downloads.
}
export interface User {
  id: string;
  name: string;
  email: string;
  role: "admin" | "member";
  enabled: boolean;
  groupIds: string[];
  grants: Grant[];
  totp: boolean;
}
export interface Group {
  id: string;
  name: string;
  description: string;
  permissions: Permission[];
  grants: Grant[];
}
export interface Bucket {
  id: string;
  name: string;
  description: string;
  mode: BucketMode;
  enabled: boolean;
  quota: number;
  diskId?: string;
  path?: string;
  endpoint?: string;
  region?: string;
  physicalBucket?: string;
  indexMinutes: number;
  indexedAt?: string;
  indexStatus: "ready" | "failed" | "running";
  indexJobId?: string;
  indexError?: string;
}
export interface Disk {
  id: string;
  name: string;
  capacity: number;
  otherUsed: number;
}
export interface FileEntry {
  id: string;
  bucketId: string;
  key: string;
  size: number;
  modifiedAt: string;
  discoveredAt: string;
  hash: string;
  contentType: string;
  inspection: "passed" | "pending" | "blocked";
}
export type AuditKind =
  "管理操作" | "身份认证" | "访问控制" | "异常请求" | "文件访问" | "索引任务";
export interface AuditEvent {
  keyId?: string;
  ownerId?: string;
  id: string;
  at: string;
  actor: string;
  kind: AuditKind;
  action: string;
  target: string;
  result: "success" | "failure" | "blocked";
  ip: string;
  detail: string;
  requestId: string;
}
export interface InspectionModel {
  id: string;
  name: string;
  kind?: "moderation" | "multimodal";
  purpose: "文本核查" | "图片核查" | "OCR 敏感信息" | "多媒体内容核查";
  endpoint: string;
  model: string;
  enabled: boolean;
  credentialSet: boolean;
}
export interface NotificationSettings {
  host: string;
  port: number;
  encryption: "STARTTLS" | "TLS";
  username: string;
  from: string;
  recipients: string;
  credentialSet: boolean;
  capacityEnabled: boolean;
  threshold: number;
  indexFailure: boolean;
  maliciousRequests: boolean;
}
export interface Database {
  version: 1;
  accessKeys: AccessKey[];
  headerRules: HeaderRule[];
  promptRules: PromptRule[];
  buckets: Bucket[];
  disks: Disk[];
  files: FileEntry[];
  users: User[];
  groups: Group[];
  audits: AuditEvent[];
  models: InspectionModel[];
  notifications: NotificationSettings;
}
