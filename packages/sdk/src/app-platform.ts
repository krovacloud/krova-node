/**
 * App-platform resources for Spaces with `productMode: "app_platform"`.
 *
 * These routes live under `/api/v1/spaces/{spaceId}/...` (apps, deployments,
 * projects, cube capacity, spend cap, templates, previews, backups, databases and
 * schedules). They return a FLAT resource object on success and
 * `{ error, code, details? }` on refusal, like the rest of the v1 API; cursor
 * lists return `{ items, nextCursor }`.
 *
 * The app-platform routes are now in the committed OpenAPI snapshot (ahead of
 * the API deploy, listed in openapi-pending.json), but the helpers keep their
 * hand-written types and small fetch transport that matches the rest of the
 * SDK: same base URL, auth scheme, error mapping and retry policy.
 */
import { KrovaError, krovaErrorFrom } from "./error.js";
import { MAX_IDEMPOTENCY_KEY_LENGTH } from "./idempotency.js";

export { MAX_IDEMPOTENCY_KEY_LENGTH };

export type AuthSchemeValue = "x-api-key" | "bearer";

/** One page of a cursor-paginated app-platform list. */
export interface CursorPage<T> {
  items: T[];
  nextCursor: string | null;
}

export interface RequestOptions {
  /** Optional `Idempotency-Key` (1 to 255 characters). */
  idempotencyKey?: string;
}

/** A refusal body the app-platform routes share. */
export interface AppPlatformErrorBody {
  error?: string | { code?: string; message?: string };
  code?: string;
  details?: unknown;
  [key: string]: unknown;
}

// ── Apps ─────────────────────────────────────────────────────────────────────

export type AppKind = "app" | "compose" | "database";
export type AppStatus = "stopped" | "deploying" | "running" | "failed" | string;

export interface GitAppSource {
  type: "git";
  provider: string;
  owner: string;
  repo: string;
  ref: string;
  commit?: string;
  build?: { type?: string; [key: string]: unknown };
}

export interface ImageAppSource {
  type: "image";
  image: string;
}

export interface ComposeAppSource {
  type: "compose";
  [key: string]: unknown;
}

/** An uploaded zip/tar.gz archive (`type: "drop"`). `archiveKey` is sent on create/update; responses omit it. */
export interface DropAppSource {
  type: "drop";
  archiveKey?: string;
  filename: string;
  bytes: number;
  sha256: string;
  contentType?: string;
  build?: { type?: string; [key: string]: unknown };
}

export type AppSource = GitAppSource | ImageAppSource | ComposeAppSource | DropAppSource;

/** Where an env variable is visible: the serving container, build inputs, or both. */
export type AppEnvScope = "runtime" | "build" | "both";

export interface AppEnvKey {
  key: string;
  scope: AppEnvScope;
  secret: boolean;
  updatedAt: string;
}

export interface AppDomain {
  id: string;
  appId: string;
  hostname: string;
  kind: "default" | "custom" | string;
  isPrimary: boolean;
  status: string;
  url: string;
  port: number | null;
  /** The container port the hostname routes to. */
  containerPort?: number | null;
  appPortId?: string | null;
  service?: string | null;
  renameCount: number;
  renamedAt: string | null;
  createdAt: string | null;
  /** Present when the server returns the DNS records to publish. */
  records?: DnsRecord[];
}

export interface DnsRecord {
  id?: string;
  type: string;
  name: string;
  value: string;
  purpose?: string;
  note?: string | null;
  proxyOk?: boolean;
  mustBeGrey?: boolean;
  satisfied?: boolean;
  state?: string;
  detail?: string;
  observed?: string[];
}

export interface AppReleaseSummary {
  id: string;
  number: number;
  imageDigest: string | null;
  createdAt: string;
}

export interface AppDeploymentSummary {
  id: string;
  result?: string;
  status?: string;
  phase?: string | null;
  createdAt: string;
}

export interface AppSummary {
  id: string;
  name: string;
  kind: AppKind | string;
  status: AppStatus;
  health: string | null;
  statusReason?: string | null;
  revision: number;
  autoDeploy?: boolean;
  triggerTags?: string[];
  projectId: string;
  projectName: string | null;
  projectSlug: string | null;
  defaultUrl: string | null;
  hostnames: string[];
  sourceSummary: string;
  updatedAt: string;
  createdAt: string;
  source?: AppSource;
  currentRelease?: AppReleaseSummary | null;
  lastDeployment?: AppDeploymentSummary | null;
}

export interface AppPort {
  id: string;
  containerPort: number;
  service: string | null;
  primary: boolean;
  protocol: string;
  expose: boolean;
}

export type AppMountKind = "volume" | "bind" | "file";

export interface AppMountBackup {
  enabled: boolean;
  lastRunAt: string | null;
  policyId: string;
}

export interface AppMount {
  id: string;
  appId: string;
  kind: AppMountKind | string;
  name: string | null;
  mountPath: string;
  hostPath: string | null;
  content: string | null;
  readOnly: boolean;
  sizeLimitMb: number | null;
  backup: AppMountBackup | null;
  createdAt: string;
  updatedAt: string;
}

export interface CreateAppMountInput {
  kind: AppMountKind;
  mountPath: string;
  /** Named volume name (`kind: "volume"`) or relative file path (`kind: "file"`). */
  name?: string;
  /** Relative data path (`kind: "bind"`) or relative file path (`kind: "file"`). */
  path?: string;
  /** Data path for a bind mount; the `path` field is preferred. */
  hostPath?: string;
  content?: string;
  readOnly?: boolean;
  sizeLimitMb?: number | null;
  /** Reject the write unless the app is still on this revision. */
  revision?: number;
}

export type UpdateAppMountInput = Partial<Omit<CreateAppMountInput, "kind">>;

export interface AppMountWriteResult {
  mount: AppMount;
}

export interface App extends AppSummary {
  port?: number | null;
  ports?: AppPort[];
  limits?: { vcpu?: number | null; ramMb?: number | null };
  healthCheck?: Record<string, unknown> | null;
  restartPolicy?: string | null;
  command?: string | null;
  args?: string[];
  pidsLimit?: number | null;
  stopGraceSeconds?: number | null;
  logMaxSizeMb?: number | null;
  logMaxFiles?: number | null;
  appliedRevision?: number | null;
  envKeys?: AppEnvKey[];
  domains?: AppDomain[];
  labels?: Record<string, string>;
  mounts?: AppMount[];
  volumes?: AppMount[];
  currentRelease?: AppReleaseSummary | null;
  inFlightDeployment?: { id: string; status: string; phase: string | null } | null;
  passwordEnabled?: boolean;
  allowTerminal?: boolean;
  applied?: boolean;
  note?: string;
}

export interface CreateAppInput {
  name: string;
  kind?: AppKind;
  projectId?: string;
  source?: AppSource;
  port?: number;
  limits?: { vcpu?: number; ramMb?: number };
  healthCheck?: Record<string, unknown> | null;
  restartPolicy?: string;
  labels?: Record<string, string>;
  envKeys?: Array<{ key: string; secret?: boolean }>;
  /** For `kind: "database"`. */
  engine?: "postgres" | "redis" | "mysql" | "mariadb" | "mongo" | string;
  engineVersion?: string;
}

export interface AppPreviewSettings {
  enabled: boolean;
  defaultTtlSeconds?: number;
}

export interface UpdateAppInput {
  revision: number;
  name?: string;
  projectId?: string;
  source?: AppSource;
  port?: number;
  limits?: { vcpu?: number; ramMb?: number };
  healthCheck?: Record<string, unknown> | null;
  restartPolicy?: string;
  command?: string | null;
  args?: string[] | null;
  pidsLimit?: number | null;
  stopGraceSeconds?: number;
  logMaxSizeMb?: number;
  logMaxFiles?: number;
  labels?: Record<string, string>;
  autoDeploy?: boolean;
  triggerTags?: string[];
  preview?: AppPreviewSettings | null;
}

export interface AppLogsOptions {
  /** Number of recent lines (1 to 500; default 200). */
  tail?: number;
  /** Return lines after this line number (poll cursor). Cannot be combined with beforeLine. */
  afterLine?: number;
  /** Return lines before this line number (load older). Cannot be combined with afterLine. */
  beforeLine?: number;
  /** Character cap on the returned page (1 to 100000; default 100000). */
  maxChars?: number;
  /** 15m, 1h, 6h, 24h or an ISO 8601 timestamp. */
  since?: string;
  /** ISO 8601 timestamp. */
  until?: string;
  /** Compose service name (app runtime logs only). */
  service?: string;
}

export interface DeleteAppResult {
  deleted: boolean;
  id: string;
  backupsKept?: number;
}

export interface AppPowerResult {
  appId: string;
  state: string;
  jobId?: string;
  alreadyRunning?: boolean;
}

export interface AppRollbackResult {
  deploymentId: string;
  appId: string;
  status: string;
  phase: string | null;
  rollbackOf: { deploymentId: string; releaseId: string | null };
  createdAt: string;
}

export interface AppListOptions {
  limit?: number;
  cursor?: string;
  kind?: AppKind | string;
  status?: string;
  projectId?: string;
  name?: string;
}

// ── Deployments ──────────────────────────────────────────────────────────────

export interface DeploymentStep {
  key: "build" | "publish" | "start" | "verify" | "live" | string;
  label: string;
  state: "pending" | "current" | "done" | "failed" | "skipped" | string;
}

export interface DeploymentActor {
  kind: string;
  label: string;
  userId: string | null;
  name: string | null;
}

export interface DeploymentTrigger {
  kind: string;
  label: string;
  repository: string | null;
  branch: string | null;
  commit: string | null;
  via: string | null;
}

export interface DeploymentSourceDetail {
  kind: string;
  provider: string | null;
  repository: string | null;
  branch: string | null;
  commit: string | null;
  shortCommit: string | null;
  image: string | null;
  digest: string | null;
  shortDigest: string | null;
}

export interface DeploymentRelease {
  id: string;
  number: number;
  imageDigest: string | null;
  shortDigest: string | null;
  imageRef: string | null;
  sourceCommit: string | null;
  shortCommit: string | null;
}

export interface DeploymentErrorDetail {
  code: string;
  message: string;
  title: string;
  body: string;
  action: string | null;
  nextStep: { action: string; label: string } | null;
}

export interface DeploymentVerify {
  state: string;
  hostname: string | null;
  via: string | null;
  attempts: number;
  lastHttpStatus: number | null;
  lastErrorCode: string | null;
  durationMs: number | null;
}

export interface Deployment {
  id: string;
  appId: string;
  appName?: string;
  status: "queued" | "building" | "deploying" | "succeeded" | "failed" | "cancelled" | string;
  phase: string | null;
  source: Record<string, unknown>;
  message: string | null;
  durationMs?: number | null;
  timings: {
    queuedAt: string;
    startedAt: string | null;
    finishedAt: string | null;
    durationMs?: number | null;
  };
  steps?: DeploymentStep[];
  currentStep?: string | null;
  failedStep?: string | null;
  trigger?: DeploymentTrigger;
  actor?: DeploymentActor;
  sourceDetail?: DeploymentSourceDetail;
  release?: DeploymentRelease | null;
  releaseNumber?: number | null;
  rollbackOf?: { deploymentId: string; releaseNumber: number | null } | null;
  attempt?: number;
  errorCode?: string | null;
  errorMessage?: string | null;
  error:
    | {
        code?: string;
        message?: string;
        stage?: string;
        why?: unknown;
        title?: string;
        body?: string;
        action?: string | null;
        nextStep?: { action: string; label: string } | null;
      }
    | null;
  releaseId: string | null;
  servedProbeAt?: string | null;
  verifyState?: string | null;
  verifyHostname?: string | null;
  verifyVia?: string | null;
  verifyAttempts?: number;
  verifyLastHttpStatus?: number | null;
  verifyLastErrorCode?: string | null;
  verify?: DeploymentVerify | Record<string, unknown> | null;
  createdAt: string;
}

export interface CreateDeploymentInput {
  source?: { commit?: string; image?: string };
  message?: string;
}

export interface DeploymentQueued {
  deploymentId: string;
  appId: string;
  status: string;
  phase: string | null;
  source?: Record<string, unknown>;
  createdAt: string;
}

export interface LogLine {
  line: number;
  at: string | null;
  stream: "stdout" | "stderr" | "system" | "combined" | string;
  text: string;
  service?: string;
  phase?: string;
  stage?: "build" | "deploy" | string;
}

export interface LogPage {
  lines: LogLine[];
  nextLine?: number;
  oldestLine?: number;
  newestLine?: number;
  maxLine?: number;
  reset?: boolean;
  truncated: boolean;
  done?: boolean;
  retentionHours?: number | null;
}

export type DeploymentLogLine = LogLine;

export interface DeploymentLogs extends LogPage {
  deploymentId: string;
  /** Legacy alias for the next line cursor; new servers return `nextLine`. */
  nextAfterLine?: number | null;
}

export interface AppLogs extends LogPage {
  appId: string;
}

export interface DeploymentLogsOptions extends Omit<AppLogsOptions, "service"> {
  /** Legacy alias for `tail`; the API prefers `tail` when both are sent. */
  limit?: number;
}

export interface BuildLogLine {
  line: number;
  at: string;
  text: string;
}

export interface BuildLogPage {
  buildId: string;
  complete: boolean;
  lines: BuildLogLine[];
  nextAfterLine: number;
  retentionHours: number;
  stream: "build" | string;
  totalBytes: number;
  truncated: boolean;
}

export interface DeploymentBuildLogs extends BuildLogPage {
  deploymentId: string;
}

export interface BuildLogsOptions {
  /** Number of recent lines (1 to 500; default 100). */
  tail?: number;
  /** Return lines after this line number (poll cursor). */
  afterLine?: number;
}

// ── Env ──────────────────────────────────────────────────────────────────────

export interface AppEnv {
  appId: string;
  revision: number;
  keys: AppEnvKey[];
  redeployRequired: boolean;
}

export interface AppEnvWriteResult {
  appId: string;
  applied: { set: string[]; unset: string[] };
  keys: AppEnvKey[];
  redeployRequired: boolean;
}

export type AppEnvExportFormat = "dotenv" | "json";

/** A names-only env template export: empty values; values are never read or returned. */
export interface AppEnvExport {
  appId: string;
  format: AppEnvExportFormat;
  content: string;
  keys: AppEnvKey[];
}

export interface WriteEnvInput {
  set?: Record<string, string>;
  unset?: string[];
  /** Mark every key in `set` as secret (or explicitly not secret). */
  secret?: boolean;
  /** Per-key secret flag edits without a value. */
  secretFlags?: Record<string, boolean>;
  /** Scope for every key in `set` when it is not in `scopeFlags`. */
  scope?: AppEnvScope;
  /** Per-key scope edits without a value. */
  scopeFlags?: Record<string, AppEnvScope>;
}

export interface SpaceEnvKey {
  key: string;
  scope: AppEnvScope;
  secret: boolean;
  description: string | null;
  updatedAt: string;
}

export interface SpaceEnv {
  spaceId: string;
  keys: SpaceEnvKey[];
  redeployRequired: boolean;
}

export interface SpaceEnvWriteResult {
  spaceId: string;
  applied: { set: string[]; unset: string[] };
  keys: SpaceEnvKey[];
  redeployRequired: boolean;
}

export interface WriteSpaceEnvInput {
  set?: Record<string, string>;
  unset?: string[];
  /** Mark every key in `set` as secret (or explicitly not secret). */
  secret?: boolean;
  /** Per-key secret flag edits without a value. */
  secretFlags?: Record<string, boolean>;
  /** Scope for every key in `set` when it is not in `scopeFlags`. */
  scope?: AppEnvScope;
  /** Per-key scope edits without a value. */
  scopeFlags?: Record<string, AppEnvScope>;
  /** Optional description per key; `null` clears it. */
  descriptions?: Record<string, string | null>;
}

// ── Builds ──────────────────────────────────────────────────────────────────

export interface BuildEstimateCapState {
  appActive: number;
  workspaceActive: number;
  appLimit: number;
  workspaceLimit: number;
  cacheAvailable: boolean;
}

export interface BuildEstimateDetected {
  builder: string;
  framework: string;
  lockfileMb?: number;
}

export interface BuildEstimate {
  availableMb: number;
  buildLease: { vcpus: number; ramMb: number; diskGb: number };
  detected: BuildEstimateDetected;
  estimateMb: number | null;
  note: string;
  source: "table" | "measured" | "none" | string;
  version: number;
  capState: BuildEstimateCapState | null;
}

export interface BuildCachePurgeQueued {
  appId: string;
  state: "purging" | string;
  jobId: string;
}

export interface BuildCachePurgeSkipped {
  purged: false;
  reason: "no_cache" | string;
}

export type BuildCachePurgeResult = BuildCachePurgeQueued | BuildCachePurgeSkipped;

// ── Usage, capacity, spend cap ──────────────────────────────────────────────

export interface AppUsage {
  period: string;
  month: string;
  hoursSoFar: number;
  sold: { vcpus: number; ramMb: number; diskGb: number };
  base: unknown;
  included: { vcpuHours: number; ramGbHours: number; diskGbHours: number };
  realUsage: unknown;
  ratesVersion: string;
  ceilings: unknown;
  overageByResource?: {
    vcpu: { hours: number; rate: number; amountUsd: number };
    ram: { hours: number; rate: number; amountUsd: number };
    disk: { hours: number; rate: number; amountUsd: number };
  };
  subtotalOverageUsd?: number;
  baseUsd?: number;
  estimatedTotalUsd?: number;
  cap?: {
    usageBasedScalingEnabled: boolean;
    spendCapUsd: number;
    usageUsedUsd: number;
    usedPct: number;
    state: string;
    alertsFiredPct: number[];
    carryForwardUsd: number;
  };
}

export interface CubeCapacity {
  current: { vcpus: number; ramMb: number; diskGb: number };
  included: { vcpus: number; ramMb: number; diskGb: number };
  autoScaled: { vcpus: number; ramMb: number; diskGb: number };
  autoScale: {
    enabled: boolean;
    state: string;
    limitedByCap: boolean;
    lastChangeAt: string | null;
    pausedReason: string | null;
    restartScheduled: string | null;
  };
  usage: Record<string, unknown>;
  limits: Record<string, unknown>;
  estimate: { hourlyUsd: number; monthUsd: number };
  historyHref: string;
}

export interface CubeCapacityChange {
  id: string;
  at: string;
  resource: string;
  from: number;
  to: number;
  reason: string;
  status: string;
  scheduledFor: string | null;
  effectiveAt: string | null;
  restartRequired: boolean;
  downtimeEstimateSeconds: number | null;
  errorCode: string | null;
}

export type SpendCapStateName = "scaling_off" | "ok" | "warning" | "reached" | string;

export interface SpendCapState {
  usageBasedScalingEnabled: boolean;
  spendCapUsd: number;
  usageUsedUsd: number;
  state: SpendCapStateName;
  alertsPct: number[];
  carryForwardUsd: number;
}

export interface SetSpendCapInput {
  spendCapUsd?: number;
  capUsd?: number;
  usageBasedScalingEnabled?: boolean;
  enabled?: boolean;
  alertsPct?: number[];
}

export interface SetUsageScalingInput {
  enabled: boolean;
  spendCapUsd?: number;
  capUsd?: number;
}

// ── Projects ─────────────────────────────────────────────────────────────────

export interface ProjectCounts {
  apps: number;
  databases: number;
  compose: number;
  services: number;
}

export interface Project {
  id: string;
  name: string;
  slug: string;
  description: string | null;
  isDefault: boolean;
  counts: ProjectCounts;
  createdAt: string;
  updatedAt: string;
}

export interface DatabaseSummary {
  engine: string;
  engineVersion: string;
  internalHost: string;
  port: number;
  externalEnabled: boolean;
}

export type ProjectDatabase = App & { database: DatabaseSummary };

export interface CreateProjectInput {
  name: string;
  slug?: string;
  description?: string;
}

export interface UpdateProjectInput {
  name?: string;
  description?: string | null;
}

// ── Databases ────────────────────────────────────────────────────────────────

export interface DatabaseCredentials {
  engine: string;
  engineVersion: string;
  credentialVersion: number;
  password: string;
  url: string;
  connectionString: string;
  internal: {
    host: string;
    port: number;
    database: string | null;
    user: string | null;
  };
  external: { enabled: boolean; allowlist: string[] };
}

export interface DatabaseRotateResult {
  jobId: string | null;
  credentialVersion: number;
  linkedAppsUpdated: number;
}

export interface DatabaseExternalAccess {
  enabled: boolean;
  allowlist: string[];
  external?: {
    enabled: boolean;
    host: string | null;
    port: number | null;
    allowlist: string[];
  };
}

export interface AppDatabaseLink {
  id: string;
  databaseAppId: string;
  targetAppId: string;
  targetAppName: string | null;
  envKey: string;
  credentialVersion: number;
  createdAt: string;
  updatedAt: string;
}

export interface CreateDatabaseLinkInput {
  targetAppId: string;
  envKey?: string;
  redeploy?: boolean;
}

export interface CreateDatabaseLinkResult {
  link: AppDatabaseLink;
  appliesOn: string;
  redeployJobId: string | null;
}

// ── Backups ──────────────────────────────────────────────────────────────────

export interface AppBackup {
  id: string;
  appId: string;
  appName: string;
  status: string;
  targetKind: string;
  policyId: string | null;
  destinationId: string | null;
  sizeBytes: number | null;
  createdAt: string;
  startedAt: string | null;
  finishedAt: string | null;
  expiresAt: string | null;
  error: string | null;
}

export interface CreateBackupInput {
  destinationId?: string;
  targetKind?: "volume_archive" | "db_dump" | string;
  target?: {
    kind?: string;
    volumeId?: string;
    dbService?: string;
    dbEngine?: string;
  };
}

export interface BackupQueued {
  backupId: string;
  status: string;
}

export interface BackupPolicyRunResult {
  backupId: string;
  id: string;
  status: string;
}

export interface AppBackupDownload {
  url: string;
  expiresAt: string;
  filename: string;
  sizeBytes: number | null;
}

export interface AppBackupLogLine {
  sequence: number;
  level: string;
  message: string;
  createdAt: string;
}

export interface AppBackupLog {
  backupId: string;
  lines: AppBackupLogLine[];
}

export interface BackupRestoreQueued {
  restoreId: string;
  status: string;
}

export interface AppBackupPolicy {
  id: string;
  appId: string;
  destinationId: string;
  targetKind: string;
  targetVolumeId: string | null;
  dbService: string | null;
  dbEngine: string | null;
  cron: string;
  timezone: string | null;
  keepLatestCount: number | null;
  keepDaily: number;
  keepWeekly: number;
  keepMonthly: number;
  enabled: boolean;
  nextRunAt: string | null;
  lastRunAt: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface CreateBackupPolicyInput {
  destinationId: string;
  targetKind: "volume_archive" | "db_dump" | string;
  cron: string;
  timezone?: string;
  keepLatestCount?: number;
  keepDaily?: number;
  keepWeekly?: number;
  keepMonthly?: number;
  enabled?: boolean;
  volumeId?: string;
  dbService?: string;
  dbEngine?: string;
}

export type UpdateBackupPolicyInput = Partial<Omit<CreateBackupPolicyInput, "destinationId">> & {
  destinationId?: string;
};

export interface BackupDestination {
  id: string;
  name: string;
  provider: string;
  bucket: string;
  region: string;
  endpoint: string | null;
  pathPrefix: string | null;
  encryption: string;
  status: string;
  lastCheckedAt: string | null;
  createdAt: string;
}

export interface CreateBackupDestinationInput {
  name: string;
  provider: string;
  bucket: string;
  region: string;
  accessKeyId: string;
  secretAccessKey: string;
  endpoint?: string;
  pathPrefix?: string;
  encryption?: string;
}

export type UpdateBackupDestinationInput = Partial<CreateBackupDestinationInput>;

export interface BackupDestinationTestResult {
  ok?: boolean;
  status?: string;
  [key: string]: unknown;
}

// ── Templates ────────────────────────────────────────────────────────────────

export interface TemplateRequires {
  vcpu: number;
  ramMb: number;
  diskGb: number;
}

export interface AppTemplateSummary {
  slug: string;
  name: string;
  version: number;
  category: string;
  summary: string;
  icon: string | null;
  tags: string[];
  requires: TemplateRequires;
  heavy?: boolean;
  shortfall?: TemplateRequires;
  cube?: { vcpus: number; ramMb: number; diskGb: number } | null;
  kind?: string;
  serviceCount: number;
  services: Array<Record<string, unknown>>;
  inputs?: unknown;
  stack?: Record<string, unknown>;
  fitsCurrentCube: boolean;
}

export interface AppTemplateDetail extends Omit<AppTemplateSummary, "fitsCurrentCube"> {
  description: string;
  license: string | null;
  links: unknown;
  screenshots: unknown[];
  source: unknown;
  inputs: unknown;
  fitsCurrentCube: boolean;
  readyForCube: Record<string, unknown>;
}

export interface DeployTemplateInput {
  inputs?: Record<string, unknown>;
  names?: Record<string, string>;
  /** Deploy only the database services of a services-kind template. */
  databaseOnly?: boolean;
  /** Confirm growing the Cube to the template's required size when it exceeds the current Cube. */
  confirmRequires?: boolean;
}

export interface DeployTemplateResult {
  templateRunId: string;
  projectId: string;
  state: string;
  links: { run?: string };
}

export interface TemplateRunService {
  serviceKey: string;
  kind: string;
  name: string;
  appId?: string;
  status: string;
  attempts?: number;
  errorCode?: string;
}

export interface TemplateRun {
  id: string;
  projectId: string;
  templateSlug: string;
  templateVersion: string;
  state: string;
  attempt: number;
  inputs?: unknown;
  services: TemplateRunService[];
  error: { code?: string; message?: string } | null;
  createdBy: string | null;
  startedAt: string | null;
  finishedAt: string | null;
  createdAt: string;
}

export interface TemplateRetryResult {
  templateRunId: string;
  state: string;
  attempt: number;
}

export interface TemplateCancelResult {
  templateRunId: string;
  state: string;
}

// ── Previews ─────────────────────────────────────────────────────────────────

export interface AppPreviewLinkSummary {
  id: string;
  state: string;
  expiresAt: string;
  updatedAt: string;
}

export interface AppPreview {
  id: string;
  baseAppId: string | null;
  ref: string;
  refType: "branch" | "tag" | "commit" | "image" | "pr" | string;
  status: string;
  hostname: string | null;
  link: AppPreviewLinkSummary | null;
  expiresAt: string | null;
  createdAt: string;
  readyAt: string | null;
  commitSha: string | null;
  pullRequestNumber: number | null;
  pullRequestUrl: string | null;
  title: string | null;
  deployment: { id: string; status: string; commitSha: string | null } | null;
}

export interface CreateAppPreviewInput {
  ref: string;
  refType?: "branch" | "tag" | "commit" | "image" | "pr";
  port?: number;
  ttlSeconds?: number;
  /** Set false to create the preview without running its first deployment. */
  deploy?: boolean;
  /** Optional 40-hex head SHA for a pull request preview only. */
  commitSha?: string;
  /** Per-preview env overrides (values are write-only and never returned). */
  env?: WriteEnvInput;
}

export interface CreateAppPreviewResult {
  preview: AppPreview;
  /** The private link, shown once on creation; null on an existing preview or an idempotent replay. */
  link: string | null;
  linkShownOnce?: boolean;
  /** True when a pull request update reused and redeployed the live preview for a new head SHA. */
  updated?: boolean;
  deploymentId?: string;
  envKeys?: AppEnvKey[];
}

export interface RotatePreviewLinkResult {
  link: string;
  hostname: string;
}

export interface RevokePreviewLinkResult {
  link: null;
  revoking?: boolean;
}

// ── Schedules ────────────────────────────────────────────────────────────────

export interface AppSchedule {
  id: string;
  appId: string;
  name: string;
  command: string;
  cron: string;
  timezone: string | null;
  enabled: boolean;
  shell: string | null;
  timeoutSeconds: number;
  nextRunAt: string | null;
  lastRunAt: string | null;
  lastStatus: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface CreateScheduleInput {
  name: string;
  command: string;
  cron: string;
  timezone?: string;
  enabled?: boolean;
  timeoutSeconds?: number;
}

export type UpdateScheduleInput = Partial<Omit<CreateScheduleInput, "timeoutSeconds">> & {
  timeoutSeconds?: number;
};

export interface ScheduleRun {
  id: string;
  status: string;
  startedAt: string | null;
  finishedAt: string | null;
  exitCode: number | null;
}

export interface ScheduleRunQueued {
  runId: string;
}

// ── Access tokens and files ─────────────────────────────────────────────────

export type AccessTokenOp = "terminal" | "files.read" | "files.write";

export interface CreateAccessTokenInput {
  ops: AccessTokenOp[];
  service?: string;
  shell?: "sh" | "bash" | "ash" | "zsh";
  purpose?: string;
}

export interface AppAccessToken {
  token: string;
  expiresAt: string;
  url: string;
  jti?: string;
  sessionId?: string;
  container?: { service: string; label: string };
}

export interface FileRoot {
  id: string;
  kind: string;
  name: string;
  containerPath: string;
  readOnly: boolean;
  ready: boolean;
}

export interface FileRoots {
  roots: FileRoot[];
}

export type FileListResult = {
  root: string;
  path: string;
  entries?: Array<Record<string, unknown>>;
  nextCursor?: string | null;
  [key: string]: unknown;
};

export type FileContentResult = {
  root?: string;
  path?: string;
  content?: string;
  sha256?: string;
  size?: number;
  mtime?: string;
  [key: string]: unknown;
};

export type FileWriteResult = {
  sha256?: string;
  size?: number;
  mtime?: string;
  path?: string;
  [key: string]: unknown;
};

export interface FileQueryOptions {
  root?: string;
  path?: string;
}

export interface ListFilesOptions extends FileQueryOptions {
  cursor?: string;
  hidden?: string;
}

export interface WriteFileInput extends FileQueryOptions {
  content: string;
  expectedSha256?: string;
}

// ── Transport ────────────────────────────────────────────────────────────────

export interface AppPlatformTransportOptions {
  baseUrl: string;
  apiKey: string;
  authScheme: AuthSchemeValue;
  fetch: typeof fetch;
  maxRetries: number;
}

export interface AppPlatformRequestOptions {
  query?: Record<string, unknown>;
  body?: unknown;
  idempotencyKey?: string;
  /** Return the raw Response instead of parsing JSON (for downloads). */
  raw?: boolean;
}

const RETRYABLE_STATUSES = new Set([429, 503]);
const MAX_BACKOFF_MS = 10_000;
const BASE_BACKOFF_MS = 500;
const MAX_LIST_PAGES = 1000;

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

function parseRetryAfterMs(headerValue: string | null): number | null {
  if (!headerValue) return null;
  const seconds = Number(headerValue);
  if (Number.isFinite(seconds)) return Math.max(0, seconds * 1000);
  const dateMs = Date.parse(headerValue);
  if (Number.isFinite(dateMs)) return Math.max(0, dateMs - Date.now());
  return null;
}

function checkIdempotencyKey(key: string | undefined): string | undefined {
  if (key === undefined) return undefined;
  if (typeof key !== "string") {
    throw new TypeError("idempotencyKey must be a string of 1 to 255 characters.");
  }
  const length = key.trim().length;
  if (length < 1 || length > MAX_IDEMPOTENCY_KEY_LENGTH) {
    throw new TypeError(
      `idempotencyKey must be 1 to ${MAX_IDEMPOTENCY_KEY_LENGTH} characters (got ${length}): the API ignores any other key and the action would run with no dedupe.`,
    );
  }
  return key;
}

function buildQuery(query: Record<string, unknown> | undefined): string {
  if (!query) return "";
  const params = new URLSearchParams();
  for (const [key, value] of Object.entries(query)) {
    if (value === undefined || value === null) continue;
    if (Array.isArray(value)) {
      for (const item of value) {
        if (item !== undefined && item !== null) params.append(key, String(item));
      }
    } else if (typeof value === "object") {
      params.append(key, JSON.stringify(value));
    } else {
      params.append(key, String(value));
    }
  }
  const text = params.toString();
  return text ? `?${text}` : "";
}

const segment = (value: string): string => encodeURIComponent(value);

function makeHeaders(
  options: AppPlatformTransportOptions,
  idempotencyKey: string | undefined,
  hasJsonBody: boolean,
): Record<string, string> {
  const headers: Record<string, string> = { Accept: "application/json" };
  if (options.authScheme === "bearer") {
    headers.Authorization = `Bearer ${options.apiKey}`;
  } else {
    headers["X-API-KEY"] = options.apiKey;
  }
  if (hasJsonBody) headers["Content-Type"] = "application/json";
  if (idempotencyKey) headers["Idempotency-Key"] = idempotencyKey;
  return headers;
}

/**
 * Turn a cursor list endpoint into an array, walking `nextCursor` until it is
 * null. Throws on a failed page; never returns a partial list.
 */
async function collectCursor<T>(
  fetchPage: (cursor: string | undefined) => Promise<CursorPage<T>>,
  startCursor?: string,
): Promise<T[]> {
  const all: T[] = [];
  let cursor = startCursor;
  const seenCursors = new Set<string>();
  for (let page = 0; page < MAX_LIST_PAGES; page++) {
    const body = await fetchPage(cursor);
    all.push(...body.items);
    if (!body.nextCursor) return all;
    if (seenCursors.has(body.nextCursor)) return all;
    seenCursors.add(body.nextCursor);
    cursor = body.nextCursor;
  }
  return all;
}

// ── Client ───────────────────────────────────────────────────────────────────

/**
 * App-platform resources. Reach it through `client.appPlatform` (and the
 * `client.apps`, `client.deployments`, `client.projects` shortcuts).
 */
export class AppPlatform {
  readonly #options: AppPlatformTransportOptions;
  readonly #fetch: typeof fetch;
  readonly #baseUrl: string;

  constructor(options: AppPlatformTransportOptions) {
    this.#options = options;
    this.#fetch = options.fetch;
    this.#baseUrl = options.baseUrl.replace(/\/+$/, "");
  }

  async request<T>(
    method: "GET" | "POST" | "PUT" | "PATCH" | "DELETE",
    path: string,
    opts: AppPlatformRequestOptions = {},
  ): Promise<T> {
    const idempotencyKey = checkIdempotencyKey(opts.idempotencyKey);
    const url = `${this.#baseUrl}${path}${buildQuery(opts.query)}`;
    const hasBody = opts.body !== undefined;
    const init: RequestInit = {
      method,
      headers: makeHeaders(this.#options, idempotencyKey, hasBody),
      redirect: "manual",
      ...(hasBody ? { body: JSON.stringify(opts.body) } : {}),
    };

    const maxRetries = Math.max(0, this.#options.maxRetries);
    let response = await this.#fetch(url, init);
    for (let attempt = 1; attempt <= maxRetries; attempt++) {
      if (!RETRYABLE_STATUSES.has(response.status)) break;
      const canRetry =
        response.status === 429 ||
        method === "GET" ||
        idempotencyKey !== undefined;
      if (!canRetry) break;
      const retryAfterMs = parseRetryAfterMs(response.headers.get("retry-after"));
      const backoff = Math.min(BASE_BACKOFF_MS * 2 ** (attempt - 1), MAX_BACKOFF_MS);
      await sleep(Math.min(retryAfterMs ?? backoff, MAX_BACKOFF_MS));
      response = await this.#fetch(url, init);
    }

    if (opts.raw) {
      if (!response.ok) {
        const body = await readErrorBody(response);
        throw krovaErrorFrom(response, body);
      }
      return response as unknown as T;
    }

    const text = await response.text();
    let parsed: unknown;
    if (text) {
      try {
        parsed = JSON.parse(text);
      } catch {
        parsed = undefined;
      }
    }
    if (!response.ok) {
      throw krovaErrorFrom(
        response,
        parsed ?? { error: `Request failed with HTTP ${response.status}.` },
      );
    }
    if (parsed === undefined && text) {
      throw new KrovaError("The server returned a response that is not JSON.", {
        status: response.status,
        response,
      });
    }
    return parsed as T;
  }

  // ── Apps ─────────────────────────────────────────────────────────────────

  readonly apps = {
    /** Every app matching the filters, across cursor pages. */
    list: async (spaceId: string, opts: AppListOptions = {}): Promise<AppSummary[]> => {
      const { cursor, ...filters } = opts;
      const limit = opts.limit;
      const items: AppSummary[] = [];
      const seen = new Set<string>();
      let next = cursor;
      const seenCursors = new Set<string>();
      for (let page = 0; page < MAX_LIST_PAGES; page++) {
        const body = await this.apps.listPage(spaceId, {
          ...filters,
          ...(limit !== undefined ? { limit } : {}),
          ...(next !== undefined ? { cursor: next } : {}),
        });
        for (const item of body.items) {
          if (seen.has(item.id)) continue;
          seen.add(item.id);
          items.push(item);
        }
        if (!body.nextCursor || seenCursors.has(body.nextCursor)) break;
        seenCursors.add(body.nextCursor);
        next = body.nextCursor;
      }
      return items;
    },

    /** One page of apps, with the cursor for the next page. */
    listPage: async (
      spaceId: string,
      opts: AppListOptions = {},
    ): Promise<CursorPage<AppSummary>> => {
      const body = await this.request<CursorPage<AppSummary>>(
        "GET",
        `/spaces/${segment(spaceId)}/apps`,
        { query: { ...opts } },
      );
      return { items: body.items ?? [], nextCursor: body.nextCursor ?? null };
    },

    create: (spaceId: string, body: CreateAppInput, opts?: RequestOptions): Promise<App> =>
      this.request<App>("POST", `/spaces/${segment(spaceId)}/apps`, {
        body,
        ...(opts?.idempotencyKey ? { idempotencyKey: opts.idempotencyKey } : {}),
      }),

    get: (spaceId: string, appId: string): Promise<App> =>
      this.request<App>("GET", `/spaces/${segment(spaceId)}/apps/${segment(appId)}`),

    update: (
      spaceId: string,
      appId: string,
      body: UpdateAppInput,
      opts?: RequestOptions,
    ): Promise<App> =>
      this.request<App>("PATCH", `/spaces/${segment(spaceId)}/apps/${segment(appId)}`, {
        body,
        ...(opts?.idempotencyKey ? { idempotencyKey: opts.idempotencyKey } : {}),
      }),

    /**
     * Delete an app. `confirm` must be the app's exact name; `force` deletes it
     * even while it is running (otherwise the API refuses with `app_not_stopped`).
     */
    delete: (
      spaceId: string,
      appId: string,
      confirm: string,
      opts?: RequestOptions & { force?: boolean },
    ): Promise<DeleteAppResult> =>
      this.request<DeleteAppResult>(
        "DELETE",
        `/spaces/${segment(spaceId)}/apps/${segment(appId)}`,
        {
          body: { confirm },
          ...(opts?.force ? { query: { force: true } } : {}),
          ...(opts?.idempotencyKey ? { idempotencyKey: opts.idempotencyKey } : {}),
        },
      ),

    start: (spaceId: string, appId: string, opts?: RequestOptions): Promise<AppPowerResult> =>
      this.request<AppPowerResult>(
        "POST",
        `/spaces/${segment(spaceId)}/apps/${segment(appId)}/start`,
        {
          ...(opts?.idempotencyKey ? { idempotencyKey: opts.idempotencyKey } : {}),
        },
      ),

    stop: (
      spaceId: string,
      appId: string,
      opts: { confirm: true; idempotencyKey?: string },
    ): Promise<AppPowerResult> =>
      this.request<AppPowerResult>(
        "POST",
        `/spaces/${segment(spaceId)}/apps/${segment(appId)}/stop`,
        {
          body: { confirm: opts.confirm === true },
          ...(opts.idempotencyKey ? { idempotencyKey: opts.idempotencyKey } : {}),
        },
      ),

    restart: (spaceId: string, appId: string, opts?: RequestOptions): Promise<AppPowerResult> =>
      this.request<AppPowerResult>(
        "POST",
        `/spaces/${segment(spaceId)}/apps/${segment(appId)}/restart`,
        {
          ...(opts?.idempotencyKey ? { idempotencyKey: opts.idempotencyKey } : {}),
        },
      ),

    /** Roll back to a prior succeeded deployment. Requires `confirm: true`. */
    rollback: (
      spaceId: string,
      appId: string,
      deploymentId: string,
      opts: { confirm: true; idempotencyKey?: string },
    ): Promise<AppRollbackResult> =>
      this.request<AppRollbackResult>(
        "POST",
        `/spaces/${segment(spaceId)}/apps/${segment(appId)}/rollback`,
        {
          body: { deploymentId, confirm: opts.confirm === true },
          ...(opts.idempotencyKey ? { idempotencyKey: opts.idempotencyKey } : {}),
        },
      ),

    /** Workspace usage for the Cube that hosts this app. */
    usage: (spaceId: string, appId: string, opts?: { month?: string }): Promise<AppUsage> =>
      this.request<AppUsage>(
        "GET",
        `/spaces/${segment(spaceId)}/apps/${segment(appId)}/usage`,
        { query: { ...(opts?.month ? { month: opts.month } : {}) } },
      ),

    /** Exposed container ports of an app, primary first. */
    ports: async (spaceId: string, appId: string): Promise<AppPort[]> => {
      const body = await this.request<CursorPage<AppPort>>(
        "GET",
        `/spaces/${segment(spaceId)}/apps/${segment(appId)}/ports`,
      );
      return body.items ?? [];
    },

    /** Runtime log page for an app, newest last. Poll with `afterLine`; there is no stream. */
    logs: (
      spaceId: string,
      appId: string,
      opts: AppLogsOptions = {},
    ): Promise<AppLogs> =>
      this.request<AppLogs>(
        "GET",
        `/spaces/${segment(spaceId)}/apps/${segment(appId)}/logs`,
        { query: { ...opts } },
      ),
  };

  // ── Mounts and volumes ───────────────────────────────────────────────────

  readonly mounts = {
    /** Every mount of an app (volumes, bind directories and inline files). */
    list: async (spaceId: string, appId: string): Promise<AppMount[]> => {
      const body = await this.request<CursorPage<AppMount>>(
        "GET",
        `/spaces/${segment(spaceId)}/apps/${segment(appId)}/mounts`,
      );
      return body.items ?? [];
    },

    /** Add a mount. It applies on the next deploy. */
    create: (
      spaceId: string,
      appId: string,
      body: CreateAppMountInput,
      opts?: RequestOptions,
    ): Promise<AppMountWriteResult> =>
      this.request<AppMountWriteResult>(
        "POST",
        `/spaces/${segment(spaceId)}/apps/${segment(appId)}/mounts`,
        {
          body,
          ...(opts?.idempotencyKey ? { idempotencyKey: opts.idempotencyKey } : {}),
        },
      ),

    /** Change a mount's path, flags or content (`kind` is immutable). */
    update: (
      spaceId: string,
      appId: string,
      mountId: string,
      body: UpdateAppMountInput,
      opts?: RequestOptions,
    ): Promise<AppMountWriteResult> =>
      this.request<AppMountWriteResult>(
        "PATCH",
        `/spaces/${segment(spaceId)}/apps/${segment(appId)}/mounts/${segment(mountId)}`,
        {
          body,
          ...(opts?.idempotencyKey ? { idempotencyKey: opts.idempotencyKey } : {}),
        },
      ),

    /** Remove a mount. Requires `confirm: true`. */
    delete: (
      spaceId: string,
      appId: string,
      mountId: string,
      opts: { confirm: true; revision?: number; idempotencyKey?: string },
    ): Promise<{ deleted: boolean; id: string }> =>
      this.request<{ deleted: boolean; id: string }>(
        "DELETE",
        `/spaces/${segment(spaceId)}/apps/${segment(appId)}/mounts/${segment(mountId)}`,
        {
          body: {
            confirm: opts.confirm === true,
            ...(opts.revision !== undefined ? { revision: opts.revision } : {}),
          },
          ...(opts.idempotencyKey ? { idempotencyKey: opts.idempotencyKey } : {}),
        },
      ),
  };

  readonly volumes = {
    /** The app's named volume mounts, each with its backup pointer. */
    list: async (spaceId: string, appId: string): Promise<AppMount[]> => {
      const body = await this.request<CursorPage<AppMount>>(
        "GET",
        `/spaces/${segment(spaceId)}/apps/${segment(appId)}/volumes`,
      );
      return body.items ?? [];
    },
  };

  // ── Builds ───────────────────────────────────────────────────────────────

  readonly build = {
    /** Versioned build-memory estimate for the app's repository. */
    estimate: (spaceId: string, appId: string): Promise<BuildEstimate> =>
      this.request<BuildEstimate>(
        "GET",
        `/spaces/${segment(spaceId)}/apps/${segment(appId)}/build-estimate`,
      ),

    /** Clean the app's saved build cache on every host; `purged: false` means there was none. */
    purgeCache: (
      spaceId: string,
      appId: string,
      opts?: RequestOptions,
    ): Promise<BuildCachePurgeResult> =>
      this.request<BuildCachePurgeResult>(
        "POST",
        `/spaces/${segment(spaceId)}/apps/${segment(appId)}/build-cache/purge`,
        {
          ...(opts?.idempotencyKey ? { idempotencyKey: opts.idempotencyKey } : {}),
        },
      ),
  };

  // ── Deployments ──────────────────────────────────────────────────────────

  readonly deployments = {
    /** Every deployment matching the filters, across cursor pages. */
    list: async (
      spaceId: string,
      opts: { app?: string; status?: string; limit?: number; cursor?: string } = {},
    ): Promise<Deployment[]> => {
      const { cursor, ...filters } = opts;
      const items: Deployment[] = [];
      const seen = new Set<string>();
      const seenCursors = new Set<string>();
      let next = cursor;
      for (let page = 0; page < MAX_LIST_PAGES; page++) {
        const body = await this.deployments.listPage(spaceId, {
          ...filters,
          ...(next !== undefined ? { cursor: next } : {}),
        });
        for (const item of body.items) {
          if (seen.has(item.id)) continue;
          seen.add(item.id);
          items.push(item);
        }
        if (!body.nextCursor || seenCursors.has(body.nextCursor)) break;
        seenCursors.add(body.nextCursor);
        next = body.nextCursor;
      }
      return items;
    },

    listPage: async (
      spaceId: string,
      opts: { app?: string; status?: string; limit?: number; cursor?: string } = {},
    ): Promise<CursorPage<Deployment>> => {
      const body = await this.request<CursorPage<Deployment>>(
        "GET",
        `/spaces/${segment(spaceId)}/deployments`,
        { query: { ...opts } },
      );
      return { items: body.items ?? [], nextCursor: body.nextCursor ?? null };
    },

    /** Deployments of one app, across cursor pages. */
    listForApp: async (
      spaceId: string,
      appId: string,
      opts: { limit?: number; cursor?: string } = {},
    ): Promise<Deployment[]> => {
      const { cursor, ...filters } = opts;
      const items: Deployment[] = [];
      const seen = new Set<string>();
      const seenCursors = new Set<string>();
      let next = cursor;
      for (let page = 0; page < MAX_LIST_PAGES; page++) {
        const body = await this.deployments.listForAppPage(spaceId, appId, {
          ...filters,
          ...(next !== undefined ? { cursor: next } : {}),
        });
        for (const item of body.items) {
          if (seen.has(item.id)) continue;
          seen.add(item.id);
          items.push(item);
        }
        if (!body.nextCursor || seenCursors.has(body.nextCursor)) break;
        seenCursors.add(body.nextCursor);
        next = body.nextCursor;
      }
      return items;
    },

    listForAppPage: async (
      spaceId: string,
      appId: string,
      opts: { limit?: number; cursor?: string } = {},
    ): Promise<CursorPage<Deployment>> => {
      const body = await this.request<CursorPage<Deployment>>(
        "GET",
        `/spaces/${segment(spaceId)}/apps/${segment(appId)}/deployments`,
        { query: { ...opts } },
      );
      return { items: body.items ?? [], nextCursor: body.nextCursor ?? null };
    },

    create: (
      spaceId: string,
      appId: string,
      body: CreateDeploymentInput = {},
      opts?: RequestOptions,
    ): Promise<DeploymentQueued> =>
      this.request<DeploymentQueued>(
        "POST",
        `/spaces/${segment(spaceId)}/apps/${segment(appId)}/deployments`,
        {
          body,
          ...(opts?.idempotencyKey ? { idempotencyKey: opts.idempotencyKey } : {}),
        },
      ),

    get: (spaceId: string, deploymentId: string): Promise<Deployment> =>
      this.request<Deployment>(
        "GET",
        `/spaces/${segment(spaceId)}/deployments/${segment(deploymentId)}`,
      ),

    cancel: (
      spaceId: string,
      deploymentId: string,
      opts?: RequestOptions,
    ): Promise<{ deploymentId: string; status: string }> =>
      this.request<{ deploymentId: string; status: string }>(
        "POST",
        `/spaces/${segment(spaceId)}/deployments/${segment(deploymentId)}/cancel`,
        {
          ...(opts?.idempotencyKey ? { idempotencyKey: opts.idempotencyKey } : {}),
        },
      ),

    logs: (
      spaceId: string,
      deploymentId: string,
      opts: DeploymentLogsOptions = {},
    ): Promise<DeploymentLogs> =>
      this.request<DeploymentLogs>(
        "GET",
        `/spaces/${segment(spaceId)}/deployments/${segment(deploymentId)}/logs`,
        { query: { ...opts } },
      ),

    /** Build log page for a deployment: numbered lines, newest last, capped at 500 lines. */
    buildLogs: (
      spaceId: string,
      deploymentId: string,
      opts: BuildLogsOptions = {},
    ): Promise<DeploymentBuildLogs> =>
      this.request<DeploymentBuildLogs>(
        "GET",
        `/spaces/${segment(spaceId)}/deployments/${segment(deploymentId)}/build-logs`,
        { query: { ...opts } },
      ),
  };

  // ── Env ──────────────────────────────────────────────────────────────────

  readonly env = {
    list: (spaceId: string, appId: string): Promise<AppEnv> =>
      this.request<AppEnv>("GET", `/spaces/${segment(spaceId)}/apps/${segment(appId)}/env`),

    write: (
      spaceId: string,
      appId: string,
      body: WriteEnvInput,
      opts?: RequestOptions,
    ): Promise<AppEnvWriteResult> =>
      this.request<AppEnvWriteResult>(
        "PUT",
        `/spaces/${segment(spaceId)}/apps/${segment(appId)}/env`,
        {
          body,
          ...(opts?.idempotencyKey ? { idempotencyKey: opts.idempotencyKey } : {}),
        },
      ),

    set: (
      spaceId: string,
      appId: string,
      key: string,
      value: string,
      opts?: RequestOptions & { secret?: boolean; scope?: AppEnvScope },
    ): Promise<AppEnvWriteResult> =>
      this.env.write(
        spaceId,
        appId,
        {
          set: { [key]: value },
          ...(opts?.secret !== undefined ? { secret: opts.secret } : {}),
          ...(opts?.scope !== undefined ? { scope: opts.scope } : {}),
        },
        opts?.idempotencyKey ? { idempotencyKey: opts.idempotencyKey } : undefined,
      ),

    unset: (
      spaceId: string,
      appId: string,
      key: string,
      opts?: RequestOptions,
    ): Promise<AppEnvWriteResult> => this.env.write(spaceId, appId, { unset: [key] }, opts),

    import: (
      spaceId: string,
      appId: string,
      values: Record<string, string>,
      opts?: RequestOptions,
    ): Promise<AppEnvWriteResult> => this.env.write(spaceId, appId, { set: values }, opts),

    /** Names-only `.env.example`/JSON template export (empty values; values are never read or returned). */
    export: (
      spaceId: string,
      appId: string,
      format: AppEnvExportFormat = "dotenv",
    ): Promise<AppEnvExport> =>
      this.request<AppEnvExport>("GET", `/spaces/${segment(spaceId)}/apps/${segment(appId)}/env/export`, {
        query: { format },
      }),
  };

  /** Workspace-shared env variables, merged under every app's own values (the app wins). */
  readonly spaceEnv = {
    list: (spaceId: string): Promise<SpaceEnv> =>
      this.request<SpaceEnv>("GET", `/spaces/${segment(spaceId)}/env`),

    write: (
      spaceId: string,
      body: WriteSpaceEnvInput,
      opts?: RequestOptions,
    ): Promise<SpaceEnvWriteResult> =>
      this.request<SpaceEnvWriteResult>("PUT", `/spaces/${segment(spaceId)}/env`, {
        body,
        ...(opts?.idempotencyKey ? { idempotencyKey: opts.idempotencyKey } : {}),
      }),

    set: (
      spaceId: string,
      key: string,
      value: string,
      opts?: RequestOptions & { secret?: boolean; scope?: AppEnvScope; description?: string | null },
    ): Promise<SpaceEnvWriteResult> =>
      this.spaceEnv.write(
        spaceId,
        {
          set: { [key]: value },
          ...(opts?.secret !== undefined ? { secret: opts.secret } : {}),
          ...(opts?.scope !== undefined ? { scope: opts.scope } : {}),
          ...(opts?.description !== undefined ? { descriptions: { [key]: opts.description } } : {}),
        },
        opts?.idempotencyKey ? { idempotencyKey: opts.idempotencyKey } : undefined,
      ),

    unset: (
      spaceId: string,
      key: string,
      opts?: RequestOptions,
    ): Promise<SpaceEnvWriteResult> =>
      this.spaceEnv.write(spaceId, { unset: [key] }, opts),
  };

  // ── Domains ──────────────────────────────────────────────────────────────

  readonly domains = {
    list: async (spaceId: string, appId: string): Promise<AppDomain[]> => {
      const body = await this.domains.listPage(spaceId, appId);
      return body.items;
    },

    listPage: async (spaceId: string, appId: string): Promise<CursorPage<AppDomain>> => {
      const body = await this.request<CursorPage<AppDomain>>(
        "GET",
        `/spaces/${segment(spaceId)}/apps/${segment(appId)}/domains`,
      );
      return { items: body.items ?? [], nextCursor: body.nextCursor ?? null };
    },

    add: (
      spaceId: string,
      appId: string,
      body: { hostname: string; port?: number },
      opts?: RequestOptions,
    ): Promise<{ domain: AppDomain; records?: DnsRecord[] }> =>
      this.request<{ domain: AppDomain; records?: DnsRecord[] }>(
        "POST",
        `/spaces/${segment(spaceId)}/apps/${segment(appId)}/domains`,
        {
          body,
          ...(opts?.idempotencyKey ? { idempotencyKey: opts.idempotencyKey } : {}),
        },
      ),

    delete: (
      spaceId: string,
      appId: string,
      domainId: string,
      opts?: RequestOptions,
    ): Promise<{ deleted: boolean; id: string }> =>
      this.request<{ deleted: boolean; id: string }>(
        "DELETE",
        `/spaces/${segment(spaceId)}/apps/${segment(appId)}/domains/${segment(domainId)}`,
        {
          ...(opts?.idempotencyKey ? { idempotencyKey: opts.idempotencyKey } : {}),
        },
      ),

    verify: (
      spaceId: string,
      appId: string,
      domainId: string,
      opts?: RequestOptions,
    ): Promise<{ domainId: string; status: string }> =>
      this.request<{ domainId: string; status: string }>(
        "POST",
        `/spaces/${segment(spaceId)}/apps/${segment(appId)}/domains/${segment(domainId)}/verify`,
        {
          ...(opts?.idempotencyKey ? { idempotencyKey: opts.idempotencyKey } : {}),
        },
      ),
  };

  // ── Usage and capacity ───────────────────────────────────────────────────

  readonly usage = {
    get: (spaceId: string, opts?: { month?: string }): Promise<AppUsage> =>
      this.request<AppUsage>("GET", `/spaces/${segment(spaceId)}/apps/usage`, {
        query: { ...(opts?.month ? { month: opts.month } : {}) },
      }),
  };

  readonly capacity = {
    get: (spaceId: string): Promise<CubeCapacity> =>
      this.request<CubeCapacity>("GET", `/spaces/${segment(spaceId)}/cube/capacity`),

    historyPage: async (
      spaceId: string,
      opts: { limit?: number; cursor?: string } = {},
    ): Promise<CursorPage<CubeCapacityChange>> => {
      const body = await this.request<CursorPage<CubeCapacityChange>>(
        "GET",
        `/spaces/${segment(spaceId)}/cube/capacity/history`,
        { query: { ...opts } },
      );
      return { items: body.items ?? [], nextCursor: body.nextCursor ?? null };
    },

    history: (
      spaceId: string,
      opts: { limit?: number; cursor?: string } = {},
    ): Promise<CubeCapacityChange[]> => {
      const { cursor, ...filters } = opts;
      return collectCursor(
        (next) => this.capacity.historyPage(spaceId, { ...filters, ...(next ? { cursor: next } : {}) }),
        cursor,
      );
    },
  };

  readonly spendCap = {
    get: (spaceId: string): Promise<SpendCapState> =>
      this.request<SpendCapState>("GET", `/spaces/${segment(spaceId)}/cube/spend-cap`),

    set: (
      spaceId: string,
      body: SetSpendCapInput,
      opts?: RequestOptions,
    ): Promise<SpendCapState> =>
      this.request<SpendCapState>("PUT", `/spaces/${segment(spaceId)}/cube/spend-cap`, {
        body,
        ...(opts?.idempotencyKey ? { idempotencyKey: opts.idempotencyKey } : {}),
      }),
  };

  readonly usageScaling = {
    /** Toggle usage-based scaling and optionally set the spend cap. */
    set: (
      spaceId: string,
      body: SetUsageScalingInput,
      opts?: RequestOptions,
    ): Promise<SpendCapState> =>
      this.request<SpendCapState>(
        "PATCH",
        `/spaces/${segment(spaceId)}/cube/usage-scaling`,
        {
          body,
          ...(opts?.idempotencyKey ? { idempotencyKey: opts.idempotencyKey } : {}),
        },
      ),
  };

  // ── Projects ─────────────────────────────────────────────────────────────

  readonly projects = {
    list: (
      spaceId: string,
      opts: { q?: string; limit?: number; cursor?: string } = {},
    ): Promise<Project[]> => {
      const { cursor, ...filters } = opts;
      return collectCursor(
        (next) =>
          this.projects.listPage(spaceId, {
            ...filters,
            ...(next ? { cursor: next } : {}),
          }),
        cursor,
      );
    },

    listPage: async (
      spaceId: string,
      opts: { q?: string; limit?: number; cursor?: string } = {},
    ): Promise<CursorPage<Project>> => {
      const body = await this.request<CursorPage<Project>>(
        "GET",
        `/spaces/${segment(spaceId)}/projects`,
        { query: { ...opts } },
      );
      return { items: body.items ?? [], nextCursor: body.nextCursor ?? null };
    },

    create: async (
      spaceId: string,
      body: CreateProjectInput,
      opts?: RequestOptions,
    ): Promise<Project> => {
      const data = await this.request<{ project: Project }>(
        "POST",
        `/spaces/${segment(spaceId)}/projects`,
        {
          body,
          ...(opts?.idempotencyKey ? { idempotencyKey: opts.idempotencyKey } : {}),
        },
      );
      return data.project;
    },

    get: (spaceId: string, projectId: string): Promise<Project> =>
      this.request<Project>(
        "GET",
        `/spaces/${segment(spaceId)}/projects/${segment(projectId)}`,
      ),

    update: (
      spaceId: string,
      projectId: string,
      body: UpdateProjectInput,
      opts?: RequestOptions,
    ): Promise<Project> =>
      this.request<Project>(
        "PATCH",
        `/spaces/${segment(spaceId)}/projects/${segment(projectId)}`,
        {
          body,
          ...(opts?.idempotencyKey ? { idempotencyKey: opts.idempotencyKey } : {}),
        },
      ),

    /** Delete a project; `confirm` must be the project's exact name. */
    delete: (
      spaceId: string,
      projectId: string,
      confirm: string,
      opts?: RequestOptions,
    ): Promise<{ deleted: boolean; id: string }> =>
      this.request<{ deleted: boolean; id: string }>(
        "DELETE",
        `/spaces/${segment(spaceId)}/projects/${segment(projectId)}`,
        {
          body: { confirm },
          ...(opts?.idempotencyKey ? { idempotencyKey: opts.idempotencyKey } : {}),
        },
      ),

    apps: async (
      spaceId: string,
      projectId: string,
      opts: { kind?: string; limit?: number; cursor?: string } = {},
    ): Promise<AppSummary[]> => {
      const { cursor, ...filters } = opts;
      return collectCursor(
        (next) =>
          this.projects.appsPage(spaceId, projectId, {
            ...filters,
            ...(next ? { cursor: next } : {}),
          }),
        cursor,
      );
    },

    appsPage: async (
      spaceId: string,
      projectId: string,
      opts: { kind?: string; limit?: number; cursor?: string } = {},
    ): Promise<CursorPage<AppSummary>> => {
      const body = await this.request<CursorPage<AppSummary>>(
        "GET",
        `/spaces/${segment(spaceId)}/projects/${segment(projectId)}/apps`,
        { query: { ...opts } },
      );
      return { items: body.items ?? [], nextCursor: body.nextCursor ?? null };
    },

    databases: async (spaceId: string, projectId: string): Promise<ProjectDatabase[]> => {
      const body = await this.request<{ items: ProjectDatabase[]; nextCursor: string | null }>(
        "GET",
        `/spaces/${segment(spaceId)}/projects/${segment(projectId)}/databases`,
      );
      return body.items ?? [];
    },
  };

  // ── Databases ────────────────────────────────────────────────────────────

  readonly databases = {
    /** Reveal credentials. Session/OAuth only; API keys get 403 `forbidden_key_scope`. */
    credentials: (spaceId: string, appId: string): Promise<DatabaseCredentials> =>
      this.request<DatabaseCredentials>(
        "GET",
        `/spaces/${segment(spaceId)}/apps/${segment(appId)}/credentials`,
      ),

    /** Rotate the database password. Session/OAuth only; requires `confirm: true`. */
    rotatePassword: (
      spaceId: string,
      appId: string,
      opts: { confirm: true; idempotencyKey?: string },
    ): Promise<DatabaseRotateResult> =>
      this.request<DatabaseRotateResult>(
        "POST",
        `/spaces/${segment(spaceId)}/apps/${segment(appId)}/rotate-password`,
        {
          body: { confirm: opts.confirm === true },
          ...(opts.idempotencyKey ? { idempotencyKey: opts.idempotencyKey } : {}),
        },
      ),

    /**
     * Enable external database access with an allowlist. `confirm` must be the
     * app's exact name. Session/OAuth only.
     */
    enableExternalAccess: (
      spaceId: string,
      appId: string,
      body: { allowlist: string[]; confirm: string },
      opts?: RequestOptions,
    ): Promise<DatabaseExternalAccess> =>
      this.request<DatabaseExternalAccess>(
        "POST",
        `/spaces/${segment(spaceId)}/apps/${segment(appId)}/external-access`,
        {
          body: { enabled: true, allowlist: body.allowlist, confirm: body.confirm },
          ...(opts?.idempotencyKey ? { idempotencyKey: opts.idempotencyKey } : {}),
        },
      ),

    disableExternalAccess: (
      spaceId: string,
      appId: string,
      opts: { confirm: true; idempotencyKey?: string },
    ): Promise<DatabaseExternalAccess> =>
      this.request<DatabaseExternalAccess>(
        "DELETE",
        `/spaces/${segment(spaceId)}/apps/${segment(appId)}/external-access`,
        {
          body: { confirm: opts.confirm === true },
          ...(opts.idempotencyKey ? { idempotencyKey: opts.idempotencyKey } : {}),
        },
      ),

    listLinks: async (spaceId: string, appId: string): Promise<AppDatabaseLink[]> => {
      const body = await this.databases.listLinksPage(spaceId, appId);
      return body.items;
    },

    listLinksPage: async (
      spaceId: string,
      appId: string,
    ): Promise<CursorPage<AppDatabaseLink>> => {
      const body = await this.request<CursorPage<AppDatabaseLink>>(
        "GET",
        `/spaces/${segment(spaceId)}/apps/${segment(appId)}/links`,
      );
      return { items: body.items ?? [], nextCursor: body.nextCursor ?? null };
    },

    link: (
      spaceId: string,
      appId: string,
      body: CreateDatabaseLinkInput,
      opts?: RequestOptions,
    ): Promise<CreateDatabaseLinkResult> =>
      this.request<CreateDatabaseLinkResult>(
        "POST",
        `/spaces/${segment(spaceId)}/apps/${segment(appId)}/links`,
        {
          body,
          ...(opts?.idempotencyKey ? { idempotencyKey: opts.idempotencyKey } : {}),
        },
      ),

    unlink: (
      spaceId: string,
      appId: string,
      linkId: string,
      opts?: RequestOptions,
    ): Promise<{ deleted: boolean; id: string }> =>
      this.request<{ deleted: boolean; id: string }>(
        "DELETE",
        `/spaces/${segment(spaceId)}/apps/${segment(appId)}/links/${segment(linkId)}`,
        {
          ...(opts?.idempotencyKey ? { idempotencyKey: opts.idempotencyKey } : {}),
        },
      ),
  };

  // ── Backups ──────────────────────────────────────────────────────────────

  readonly backups = {
    list: async (spaceId: string, appId: string): Promise<AppBackup[]> => {
      const body = await this.request<CursorPage<AppBackup>>(
        "GET",
        `/spaces/${segment(spaceId)}/apps/${segment(appId)}/backups`,
      );
      return body.items ?? [];
    },

    create: (
      spaceId: string,
      appId: string,
      body: CreateBackupInput = {},
      opts?: RequestOptions,
    ): Promise<BackupQueued> =>
      this.request<BackupQueued>(
        "POST",
        `/spaces/${segment(spaceId)}/apps/${segment(appId)}/backups`,
        {
          body,
          ...(opts?.idempotencyKey ? { idempotencyKey: opts.idempotencyKey } : {}),
        },
      ),

    get: (spaceId: string, appId: string, backupId: string): Promise<AppBackup> =>
      this.request<AppBackup>(
        "GET",
        `/spaces/${segment(spaceId)}/apps/${segment(appId)}/backups/${segment(backupId)}`,
      ),

    /** Short-lived (15 min) download link for a succeeded app backup. */
    download: (spaceId: string, appId: string, backupId: string): Promise<AppBackupDownload> =>
      this.request<AppBackupDownload>(
        "GET",
        `/spaces/${segment(spaceId)}/apps/${segment(appId)}/backups/${segment(backupId)}/download`,
      ),

    /** Run log lines for an app backup job (up to 500, oldest first). */
    log: (spaceId: string, appId: string, backupId: string): Promise<AppBackupLog> =>
      this.request<AppBackupLog>(
        "GET",
        `/spaces/${segment(spaceId)}/apps/${segment(appId)}/backups/${segment(backupId)}/log`,
      ),

    delete: (
      spaceId: string,
      appId: string,
      backupId: string,
      opts: { confirm: true; idempotencyKey?: string },
    ): Promise<{ deleted: boolean; id: string }> =>
      this.request<{ deleted: boolean; id: string }>(
        "DELETE",
        `/spaces/${segment(spaceId)}/apps/${segment(appId)}/backups/${segment(backupId)}`,
        {
          body: { confirm: opts.confirm === true },
          ...(opts.idempotencyKey ? { idempotencyKey: opts.idempotencyKey } : {}),
        },
      ),

    /** Restore a succeeded backup. The confirmation word is the literal `"restore"`. */
    restore: (
      spaceId: string,
      appId: string,
      backupId: string,
      opts: { confirm: "restore"; idempotencyKey?: string },
    ): Promise<BackupRestoreQueued> =>
      this.request<BackupRestoreQueued>(
        "POST",
        `/spaces/${segment(spaceId)}/apps/${segment(appId)}/backups/${segment(backupId)}/restore`,
        {
          body: { confirm: opts.confirm },
          ...(opts.idempotencyKey ? { idempotencyKey: opts.idempotencyKey } : {}),
        },
      ),
  };

  readonly backupPolicies = {
    list: async (spaceId: string, appId: string): Promise<AppBackupPolicy[]> => {
      const body = await this.request<CursorPage<AppBackupPolicy>>(
        "GET",
        `/spaces/${segment(spaceId)}/apps/${segment(appId)}/backup-policies`,
      );
      return body.items ?? [];
    },

    create: async (
      spaceId: string,
      appId: string,
      body: CreateBackupPolicyInput,
      opts?: RequestOptions,
    ): Promise<AppBackupPolicy> => {
      const data = await this.request<{ policy: AppBackupPolicy }>(
        "POST",
        `/spaces/${segment(spaceId)}/apps/${segment(appId)}/backup-policies`,
        {
          body,
          ...(opts?.idempotencyKey ? { idempotencyKey: opts.idempotencyKey } : {}),
        },
      );
      return data.policy;
    },

    update: async (
      spaceId: string,
      appId: string,
      policyId: string,
      body: UpdateBackupPolicyInput,
      opts?: RequestOptions,
    ): Promise<AppBackupPolicy> => {
      const data = await this.request<{ policy: AppBackupPolicy }>(
        "PATCH",
        `/spaces/${segment(spaceId)}/apps/${segment(appId)}/backup-policies/${segment(policyId)}`,
        {
          body,
          ...(opts?.idempotencyKey ? { idempotencyKey: opts.idempotencyKey } : {}),
        },
      );
      return data.policy;
    },

    delete: (
      spaceId: string,
      appId: string,
      policyId: string,
      opts?: RequestOptions,
    ): Promise<{ deleted: boolean; id: string }> =>
      this.request<{ deleted: boolean; id: string }>(
        "DELETE",
        `/spaces/${segment(spaceId)}/apps/${segment(appId)}/backup-policies/${segment(policyId)}`,
        {
          ...(opts?.idempotencyKey ? { idempotencyKey: opts.idempotencyKey } : {}),
        },
      ),

    /** Queue a backup from this policy now; the policy's own schedule is kept. */
    run: (
      spaceId: string,
      appId: string,
      policyId: string,
      opts?: RequestOptions,
    ): Promise<BackupPolicyRunResult> =>
      this.request<BackupPolicyRunResult>(
        "POST",
        `/spaces/${segment(spaceId)}/apps/${segment(appId)}/backup-policies/${segment(policyId)}/run`,
        {
          ...(opts?.idempotencyKey ? { idempotencyKey: opts.idempotencyKey } : {}),
        },
      ),
  };

  readonly backupDestinations = {
    list: async (spaceId: string): Promise<BackupDestination[]> => {
      const body = await this.request<CursorPage<BackupDestination>>(
        "GET",
        `/spaces/${segment(spaceId)}/backup-destinations`,
      );
      return body.items ?? [];
    },

    create: async (
      spaceId: string,
      body: CreateBackupDestinationInput,
      opts?: RequestOptions,
    ): Promise<BackupDestination> => {
      const data = await this.request<{ destination: BackupDestination }>(
        "POST",
        `/spaces/${segment(spaceId)}/backup-destinations`,
        {
          body,
          ...(opts?.idempotencyKey ? { idempotencyKey: opts.idempotencyKey } : {}),
        },
      );
      return data.destination;
    },

    update: async (
      spaceId: string,
      destinationId: string,
      body: UpdateBackupDestinationInput,
      opts?: RequestOptions,
    ): Promise<BackupDestination> => {
      const data = await this.request<{ destination: BackupDestination }>(
        "PATCH",
        `/spaces/${segment(spaceId)}/backup-destinations/${segment(destinationId)}`,
        {
          body,
          ...(opts?.idempotencyKey ? { idempotencyKey: opts.idempotencyKey } : {}),
        },
      );
      return data.destination;
    },

    delete: (
      spaceId: string,
      destinationId: string,
      opts?: RequestOptions,
    ): Promise<{ deleted: boolean; id: string }> =>
      this.request<{ deleted: boolean; id: string }>(
        "DELETE",
        `/spaces/${segment(spaceId)}/backup-destinations/${segment(destinationId)}`,
        {
          ...(opts?.idempotencyKey ? { idempotencyKey: opts.idempotencyKey } : {}),
        },
      ),

    test: (
      spaceId: string,
      destinationId: string,
      opts?: RequestOptions,
    ): Promise<BackupDestinationTestResult> =>
      this.request<BackupDestinationTestResult>(
        "POST",
        `/spaces/${segment(spaceId)}/backup-destinations/${segment(destinationId)}/test`,
        {
          ...(opts?.idempotencyKey ? { idempotencyKey: opts.idempotencyKey } : {}),
        },
      ),
  };

  // ── Templates ────────────────────────────────────────────────────────────

  readonly templates = {
    /** The stack template catalogue. The route returns up to `limit` items (max 50). */
    listPage: async (
      spaceId: string,
      opts: { limit?: number; category?: string; q?: string } = {},
    ): Promise<CursorPage<AppTemplateSummary>> => {
      const body = await this.request<CursorPage<AppTemplateSummary>>(
        "GET",
        `/spaces/${segment(spaceId)}/templates`,
        { query: { ...opts } },
      );
      return { items: body.items ?? [], nextCursor: body.nextCursor ?? null };
    },

    list: async (
      spaceId: string,
      opts: { limit?: number; category?: string; q?: string } = {},
    ): Promise<AppTemplateSummary[]> => {
      const body = await this.templates.listPage(spaceId, opts);
      return body.items;
    },

    get: (
      spaceId: string,
      slug: string,
      opts: { version?: number } = {},
    ): Promise<AppTemplateDetail> =>
      this.request<AppTemplateDetail>(
        "GET",
        `/spaces/${segment(spaceId)}/templates/${segment(slug)}`,
        { query: { ...opts } },
      ),

    deploy: (
      spaceId: string,
      projectId: string,
      slug: string,
      body: DeployTemplateInput = {},
      opts?: RequestOptions,
    ): Promise<DeployTemplateResult> =>
      this.request<DeployTemplateResult>(
        "POST",
        `/spaces/${segment(spaceId)}/projects/${segment(projectId)}/templates/${segment(slug)}/deploy`,
        {
          body,
          ...(opts?.idempotencyKey ? { idempotencyKey: opts.idempotencyKey } : {}),
        },
      ),

    run: (spaceId: string, runId: string): Promise<TemplateRun> =>
      this.request<TemplateRun>(
        "GET",
        `/spaces/${segment(spaceId)}/template-runs/${segment(runId)}`,
      ),

    retryRun: (spaceId: string, runId: string, opts?: RequestOptions): Promise<TemplateRetryResult> =>
      this.request<TemplateRetryResult>(
        "POST",
        `/spaces/${segment(spaceId)}/template-runs/${segment(runId)}/retry`,
        {
          ...(opts?.idempotencyKey ? { idempotencyKey: opts.idempotencyKey } : {}),
        },
      ),

    /** Cancel a queued or deploying template run. Requires `confirm: true`. */
    cancelRun: (
      spaceId: string,
      runId: string,
      opts: { confirm: true; idempotencyKey?: string },
    ): Promise<TemplateCancelResult> =>
      this.request<TemplateCancelResult>(
        "POST",
        `/spaces/${segment(spaceId)}/template-runs/${segment(runId)}/cancel`,
        {
          body: { confirm: opts.confirm === true },
          ...(opts.idempotencyKey ? { idempotencyKey: opts.idempotencyKey } : {}),
        },
      ),
  };

  // ── Previews ─────────────────────────────────────────────────────────────

  readonly previews = {
    list: async (spaceId: string, appId: string): Promise<AppPreview[]> => {
      const body = await this.request<CursorPage<AppPreview>>(
        "GET",
        `/spaces/${segment(spaceId)}/apps/${segment(appId)}/previews`,
      );
      return body.items ?? [];
    },

    create: (
      spaceId: string,
      appId: string,
      body: CreateAppPreviewInput,
      opts?: RequestOptions,
    ): Promise<CreateAppPreviewResult> =>
      this.request<CreateAppPreviewResult>(
        "POST",
        `/spaces/${segment(spaceId)}/apps/${segment(appId)}/previews`,
        {
          body,
          ...(opts?.idempotencyKey ? { idempotencyKey: opts.idempotencyKey } : {}),
        },
      ),

    get: async (spaceId: string, previewId: string): Promise<AppPreview> => {
      const data = await this.request<{ preview: AppPreview }>(
        "GET",
        `/spaces/${segment(spaceId)}/apps/previews/${segment(previewId)}`,
      );
      return data.preview;
    },

    delete: (
      spaceId: string,
      previewId: string,
      opts: { confirm: true; idempotencyKey?: string },
    ): Promise<{ deleted: boolean; id: string }> =>
      this.request<{ deleted: boolean; id: string }>(
        "DELETE",
        `/spaces/${segment(spaceId)}/apps/previews/${segment(previewId)}`,
        {
          query: { confirm: opts.confirm === true ? true : undefined },
          ...(opts.idempotencyKey ? { idempotencyKey: opts.idempotencyKey } : {}),
        },
      ),

    rotateLink: (
      spaceId: string,
      previewId: string,
      opts?: RequestOptions,
    ): Promise<RotatePreviewLinkResult> =>
      this.request<RotatePreviewLinkResult>(
        "POST",
        `/spaces/${segment(spaceId)}/apps/previews/${segment(previewId)}/link`,
        {
          ...(opts?.idempotencyKey ? { idempotencyKey: opts.idempotencyKey } : {}),
        },
      ),

    revokeLink: (
      spaceId: string,
      previewId: string,
      opts?: RequestOptions,
    ): Promise<RevokePreviewLinkResult> =>
      this.request<RevokePreviewLinkResult>(
        "DELETE",
        `/spaces/${segment(spaceId)}/apps/previews/${segment(previewId)}/link`,
        {
          ...(opts?.idempotencyKey ? { idempotencyKey: opts.idempotencyKey } : {}),
        },
      ),
  };

  // ── Schedules ────────────────────────────────────────────────────────────

  readonly schedules = {
    list: async (spaceId: string, appId: string): Promise<AppSchedule[]> => {
      const body = await this.request<CursorPage<AppSchedule>>(
        "GET",
        `/spaces/${segment(spaceId)}/apps/${segment(appId)}/schedules`,
      );
      return body.items ?? [];
    },

    create: async (
      spaceId: string,
      appId: string,
      body: CreateScheduleInput,
      opts?: RequestOptions,
    ): Promise<AppSchedule> => {
      const data = await this.request<{ schedule: AppSchedule }>(
        "POST",
        `/spaces/${segment(spaceId)}/apps/${segment(appId)}/schedules`,
        {
          body,
          ...(opts?.idempotencyKey ? { idempotencyKey: opts.idempotencyKey } : {}),
        },
      );
      return data.schedule;
    },

    update: async (
      spaceId: string,
      appId: string,
      scheduleId: string,
      body: UpdateScheduleInput,
      opts?: RequestOptions,
    ): Promise<AppSchedule> => {
      const data = await this.request<{ schedule: AppSchedule }>(
        "PATCH",
        `/spaces/${segment(spaceId)}/apps/${segment(appId)}/schedules/${segment(scheduleId)}`,
        {
          body,
          ...(opts?.idempotencyKey ? { idempotencyKey: opts.idempotencyKey } : {}),
        },
      );
      return data.schedule;
    },

    delete: (
      spaceId: string,
      appId: string,
      scheduleId: string,
      opts?: RequestOptions,
    ): Promise<{ deleted: boolean; id: string }> =>
      this.request<{ deleted: boolean; id: string }>(
        "DELETE",
        `/spaces/${segment(spaceId)}/apps/${segment(appId)}/schedules/${segment(scheduleId)}`,
        {
          ...(opts?.idempotencyKey ? { idempotencyKey: opts.idempotencyKey } : {}),
        },
      ),

    run: (
      spaceId: string,
      appId: string,
      scheduleId: string,
      opts?: RequestOptions,
    ): Promise<ScheduleRunQueued> =>
      this.request<ScheduleRunQueued>(
        "POST",
        `/spaces/${segment(spaceId)}/apps/${segment(appId)}/schedules/${segment(scheduleId)}/run`,
        {
          ...(opts?.idempotencyKey ? { idempotencyKey: opts.idempotencyKey } : {}),
        },
      ),

    runs: async (
      spaceId: string,
      appId: string,
      scheduleId: string,
    ): Promise<ScheduleRun[]> => {
      const body = await this.request<CursorPage<ScheduleRun>>(
        "GET",
        `/spaces/${segment(spaceId)}/apps/${segment(appId)}/schedules/${segment(scheduleId)}/runs`,
      );
      return body.items ?? [];
    },
  };

  // ── Access tokens and files ──────────────────────────────────────────────

  readonly accessTokens = {
    create: (
      spaceId: string,
      appId: string,
      body: CreateAccessTokenInput,
      opts?: RequestOptions,
    ): Promise<AppAccessToken> =>
      this.request<AppAccessToken>(
        "POST",
        `/spaces/${segment(spaceId)}/apps/${segment(appId)}/access-token`,
        {
          body,
          ...(opts?.idempotencyKey ? { idempotencyKey: opts.idempotencyKey } : {}),
        },
      ),
  };

  readonly files = {
    roots: (spaceId: string, appId: string): Promise<FileRoots> =>
      this.request<FileRoots>(
        "GET",
        `/spaces/${segment(spaceId)}/apps/${segment(appId)}/files/roots`,
      ),

    list: (
      spaceId: string,
      appId: string,
      opts: ListFilesOptions = {},
    ): Promise<FileListResult> =>
      this.request<FileListResult>(
        "GET",
        `/spaces/${segment(spaceId)}/apps/${segment(appId)}/files`,
        { query: { ...opts } },
      ),

    read: (
      spaceId: string,
      appId: string,
      opts: FileQueryOptions,
    ): Promise<FileContentResult> =>
      this.request<FileContentResult>(
        "GET",
        `/spaces/${segment(spaceId)}/apps/${segment(appId)}/files/content`,
        { query: { ...opts } },
      ),

    write: (
      spaceId: string,
      appId: string,
      body: WriteFileInput,
      opts?: RequestOptions,
    ): Promise<FileWriteResult> =>
      this.request<FileWriteResult>(
        "PUT",
        `/spaces/${segment(spaceId)}/apps/${segment(appId)}/files/content`,
        {
          body,
          ...(opts?.idempotencyKey ? { idempotencyKey: opts.idempotencyKey } : {}),
        },
      ),

    mkdir: (
      spaceId: string,
      appId: string,
      body: { root: string; path: string },
      opts?: RequestOptions,
    ): Promise<{ path: string }> =>
      this.request<{ path: string }>(
        "POST",
        `/spaces/${segment(spaceId)}/apps/${segment(appId)}/files/mkdir`,
        {
          body,
          ...(opts?.idempotencyKey ? { idempotencyKey: opts.idempotencyKey } : {}),
        },
      ),

    rename: (
      spaceId: string,
      appId: string,
      body: { root: string; path: string; to: string },
      opts?: RequestOptions,
    ): Promise<{ path: string }> =>
      this.request<{ path: string }>(
        "POST",
        `/spaces/${segment(spaceId)}/apps/${segment(appId)}/files/rename`,
        {
          body,
          ...(opts?.idempotencyKey ? { idempotencyKey: opts.idempotencyKey } : {}),
        },
      ),

    delete: (
      spaceId: string,
      appId: string,
      body: { root: string; path: string; recursive?: boolean; confirm?: string },
      opts?: RequestOptions,
    ): Promise<{ deleted: boolean }> =>
      this.request<{ deleted: boolean }>(
        "DELETE",
        `/spaces/${segment(spaceId)}/apps/${segment(appId)}/files`,
        {
          body,
          ...(opts?.idempotencyKey ? { idempotencyKey: opts.idempotencyKey } : {}),
        },
      ),

    /** Download a file. Resolves to the raw fetch Response (the body streams the file). */
    download: (
      spaceId: string,
      appId: string,
      opts: FileQueryOptions,
    ): Promise<Response> =>
      this.request<Response>(
        "GET",
        `/spaces/${segment(spaceId)}/apps/${segment(appId)}/files/download`,
        { query: { ...opts }, raw: true },
      ),
  };
}

async function readErrorBody(response: Response): Promise<unknown> {
  try {
    const text = await response.text();
    return text ? JSON.parse(text) : undefined;
  } catch {
    return undefined;
  }
}
