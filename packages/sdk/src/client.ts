import createClient, { type Client, type Middleware } from "openapi-fetch";
import {
  ExtendRefusedError,
  type ExtendRefusal,
  krovaErrorFrom,
  terminationProtectedFrom,
} from "./error.js";
import { AppPlatform } from "./app-platform.js";
import type { components, paths } from "./generated/types.js";
import { CubeGuest } from "./guest.js";
import { idempotencyParams } from "./idempotency.js";

/** The Cube resource, as defined in the Krova Cloud OpenAPI spec. */
export type Cube = components["schemas"]["Cube"];

/** A region with available capacity (from the catalog). */
export type Region = components["schemas"]["Region"];

/** A selectable OS image (from the catalog). */
export type Image = components["schemas"]["Image"];

/** A volume-pricing tier (from the catalog). */
export type PricingTier = components["schemas"]["PricingTier"];

/** Pagination envelope returned alongside a Cube list. */
export type Pagination = components["schemas"]["Pagination"];

/** A Space — the tenancy an API key is scoped to. */
export type Space = components["schemas"]["Space"];

/** A Cube's SSH connection info (host, port, user, and pinned host keys). */
export type CubeSshInfo = components["schemas"]["CubeSshInfo"];

/** A custom domain attached to a Cube. */
export type Domain = components["schemas"]["Domain"];

/**
 * One DNS record you must publish for a domain to work.
 *
 * An ordinary subdomain needs one CNAME. A wildcard needs three: an ownership
 * TXT, the routing CNAME, and an `_acme-challenge` CNAME that lets Krova issue
 * and renew its certificate.
 *
 * ⛔ `mustBeGrey` and `proxyOk` are deliberate OPPOSITES, and automation needs
 * both. The routing record may sit behind Cloudflare's proxy (orange); the
 * `_acme-challenge` record must not, because a proxied one answers with
 * Cloudflare's addresses and the certificate authority finds nothing there.
 */
export type DnsRecord = components["schemas"]["DnsRecord"];

/**
 * A {@link DnsRecord} plus what Krova can currently see in public DNS.
 *
 * ⛔ `state: "missing"` means NOT PUBLISHED YET — the expected state before you
 * create the record, never an error. `state: "unknown"` means Krova could not
 * complete the lookup, which is never a statement about your DNS. Surfacing
 * either to your own users as a failure would be wrong.
 */
export type DnsRecordStatus = components["schemas"]["DnsRecordStatus"];

/** A snapshot of a Cube's disk. */
export type Snapshot = components["schemas"]["Snapshot"];

/** A template as `templates.delete` needs it: a {@link Snapshot} from `templates.list` fits. */
export type TemplateRef = Pick<Snapshot, "id" | "sourceCubeId"> & { isTemplate?: boolean };

/** `templates.delete`: pass a template, or the Cube it was made from and its snapshot id. */
export interface DeleteTemplate {
  (spaceId: string, template: TemplateRef): Promise<{ success: boolean }>;
  (spaceId: string, sourceCubeId: string, snapshotId: string): Promise<{ success: boolean }>;
}

/** A TCP port mapping exposing a Cube port on the host. */
export type TcpMapping = components["schemas"]["TcpMapping"];

/**
 * A private preview link of one Cube port. A read shows the hostname and the
 * status; the link itself (with its token) is returned once, by `previews.create`.
 */
export type Preview = components["schemas"]["Preview"];

/**
 * Request body for `previews.create`: the Cube `port` to open, plus the optional
 * `ttlSeconds` (60 to 604800, default 3600) and `mode` (`"view"` or `"control"`,
 * metadata only).
 */
export type CreatePreviewInput = NonNullable<
  paths["/spaces/{spaceId}/cubes/{cubeId}/previews"]["post"]["requestBody"]
>["content"]["application/json"];

/**
 * The 202 response of `previews.create`. `link` is the private link, shown
 * once: it is `null` on a replay of an idempotent request, which also carries
 * `linkShownOnce: true`.
 */
export type CreatePreviewResult =
  paths["/spaces/{spaceId}/cubes/{cubeId}/previews"]["post"]["responses"][202]["content"]["application/json"];

/**
 * The 200 response of the Cube actions `pause`, `resume`, `powerOff`, `wake`,
 * `restore` and `delete`: `{ success: true, cube }`. The action is applied by a
 * background job, so `cube.state` is the state at the moment of the response
 * (a pause reads `stopping`, with `cube.operation` `"pausing"`). Read the Cube again, or use the webhooks, to follow it to the
 * end. `cube` is `null` only when the Cube could not be read back a moment
 * later; the action is not undone.
 */
export type CubeActionResult =
  paths["/spaces/{spaceId}/cubes/{cubeId}/pause"]["post"]["responses"][200]["content"]["application/json"];

/** The 200 response of `cubes.restart`: a {@link CubeActionResult} plus the id of the queued restart job. */
export type RestartCubeResult =
  paths["/spaces/{spaceId}/cubes/{cubeId}/restart"]["post"]["responses"][200]["content"]["application/json"];

/**
 * A backup: a Cube's disk and configuration, kept after the Cube is gone and
 * redeployable as a new Cube. `sharedFromBackupId` is set on a copy another
 * space shared with this one.
 */
export type Backup = components["schemas"]["Backup"];

/**
 * A request to give another space its own copy of a backup.
 *
 * `counterpartySpaceName` is the other side: the destination on an outgoing
 * share, the source on an incoming one. `copyBackupId` is set once accepted.
 */
export type BackupShare = components["schemas"]["BackupShare"];

/** Pending, unexpired backup shares into and out of a space. */
export interface BackupShareList {
  incoming: BackupShare[];
  outgoing: BackupShare[];
}

/** One page of backup shares, with each direction's own pagination. */
export type BackupSharePage = BackupShareList & {
  pagination: {
    incoming: Pagination;
    outgoing: Pagination;
  };
};

/** One page of backups. */
export type BackupListPage = paths["/spaces/{spaceId}/backups"]["get"]["responses"][200]["content"]["application/json"];

/** One page of custom domains. */
export type DomainListPage = paths["/spaces/{spaceId}/cubes/{cubeId}/domains"]["get"]["responses"][200]["content"]["application/json"];

/** One page of previews. */
export type PreviewListPage = paths["/spaces/{spaceId}/cubes/{cubeId}/previews"]["get"]["responses"][200]["content"]["application/json"];

/** One page of snapshots. */
export type SnapshotListPage = paths["/spaces/{spaceId}/cubes/{cubeId}/snapshots"]["get"]["responses"][200]["content"]["application/json"];

/** One page of templates. */
export interface TemplateListPage {
  templates: Snapshot[];
  pagination?: Partial<Pagination>;
}

/** One page of TCP mappings. */
export type TcpMappingListPage = paths["/spaces/{spaceId}/cubes/{cubeId}/tcp-mappings"]["get"]["responses"][200]["content"]["application/json"];

/** One page of webhooks. */
export type WebhookListPage = paths["/spaces/{spaceId}/webhooks"]["get"]["responses"][200]["content"]["application/json"];

/** An accepted share, and the destination space's new copy. */
export interface AcceptedBackupShare {
  share: BackupShare;
  backup: Backup;
}

/** Request body for attaching a custom domain to a Cube. */
export type CreateDomainInput = NonNullable<
  paths["/spaces/{spaceId}/cubes/{cubeId}/domains"]["post"]["requestBody"]
>["content"]["application/json"];

/** Request body for updating a custom domain's proxy settings. */
export type UpdateDomainInput = NonNullable<
  paths["/spaces/{spaceId}/cubes/{cubeId}/domains/{mappingId}"]["patch"]["requestBody"]
>["content"]["application/json"];

/** Request body for creating a TCP port mapping. */
export type CreateTcpMappingInput = NonNullable<
  paths["/spaces/{spaceId}/cubes/{cubeId}/tcp-mappings"]["post"]["requestBody"]
>["content"]["application/json"];

/**
 * Request body for `POST /spaces/{spaceId}/cubes` as defined in the OpenAPI
 * spec, with `terminationProtection` intersected on because the bundled spec
 * does not declare the field but the v1 API accepts it. A boolean `false` (or
 * omission) leaves the Cube in the documented default-unprotected state; `true`
 * opts the Cube out of customer-initiated deletion until the flag is toggled
 * back via `cubes.setTerminationProtection`.
 */
export type CreateCubeInput = NonNullable<
  paths["/spaces/{spaceId}/cubes"]["post"]["requestBody"]
>["content"]["application/json"] & {
  /** Opt this Cube out of customer-initiated deletion (default `false`). */
  terminationProtection?: boolean;
};

/**
 * Request body for `PATCH /spaces/{spaceId}/cubes/{cubeId}` — the v1 API
 * endpoint the SDK uses to toggle termination protection on an existing Cube.
 * The bundled OpenAPI spec does not declare a PATCH on this path yet, so the
 * type is structurally derived from the {@link Cube} fields the API echoes
 * back. Only `terminationProtection` is exposed by `setTerminationProtection`;
 * future toggles can extend this without breaking the public signature.
 */
export type SetTerminationProtectionInput = {
  terminationProtection: boolean;
};

/**
 * Request body for `PATCH /spaces/{spaceId}/cubes/{cubeId}` as the OpenAPI spec
 * defines it: `name`, `terminationProtection`, `idleTimeoutMinutes` and the
 * sandbox options. Send at least one field. `cubes.setDeleteAfter`,
 * `cubes.setSandbox` and `cubes.setLabels` each send one of them.
 */
export type UpdateCubeInput = NonNullable<
  paths["/spaces/{spaceId}/cubes/{cubeId}"]["patch"]["requestBody"]
>["content"]["application/json"];

/**
 * The dimensions to change in a Cube resize, in the units `POST /cubes` takes:
 * `vcpu`, `ramGb` and `diskGb` are whole numbers: the server accepts RAM in whole
 * GB steps (1 GB) only, so a fraction such as `0.5` is refused. Send only
 * what changes; omitted dimensions keep their current value. Disk can only grow.
 */
export type ResizeCubeInput = NonNullable<
  paths["/spaces/{spaceId}/cubes/{cubeId}/resize"]["post"]["requestBody"]
>["content"]["application/json"]["resources"];

/**
 * The 200 response of `POST /spaces/{spaceId}/cubes/{cubeId}/resize`.
 *
 * `state` is always `"queued"`: the Cube keeps its size until the worker
 * applies the change, so read the {@link Cube} again to see the new one.
 * `isLive` means no restart is needed; `requiresRestart` is its inverse, and the
 * worker power-cycles the Cube.
 */
export type ResizeCubeResult =
  paths["/spaces/{spaceId}/cubes/{cubeId}/resize"]["post"]["responses"][200]["content"]["application/json"];

/**
 * Which rail pays for a Cube: `pool` is a Sandbox drawn from the space's Sandbox Pool,
 * `monthly` a Cube with a flat monthly price, `legacy` the per-second hourly Cube that only
 * spaces already billing by the hour still have. It is not the `sandbox` field (the Cube
 * deletes itself) and has nothing to do with the warm-Cube pool.
 */
export type CubeBilling = Cube["billing"];

/** What `cubes.create` takes for `billing`: `legacy` is never requested, it is only assigned. */
export type RequestableCubeBilling = NonNullable<CreateCubeInput["billing"]>;

/** The 200 response of `cubes.cancel`: the Cube plus `cancelAt` (its cycle end) and `keepBackup`. */
export type CancelCubeResult =
  paths["/spaces/{spaceId}/cubes/{cubeId}/cancel"]["post"]["responses"][200]["content"]["application/json"];

/** The 200 response of `cubes.undoCancel`: the Cube plus `renewsAt` (its cycle end). */
export type UndoCancelCubeResult =
  paths["/spaces/{spaceId}/cubes/{cubeId}/undo-cancel"]["post"]["responses"][200]["content"]["application/json"];

/** The 200 response of `cubes.promote`: the Cube is now `monthly`, with the cycle it just started. */
export type PromoteCubeResult =
  paths["/spaces/{spaceId}/cubes/{cubeId}/promote"]["post"]["responses"][200]["content"]["application/json"];

/** The 200 response of `cubes.migrate`. */
export type MigrateCubeResult =
  paths["/spaces/{spaceId}/cubes/{cubeId}/migrate"]["post"]["responses"][200]["content"]["application/json"];

/** The 200 response of `cubes.demote`: when the Cube moves into the pool. */
export type DemoteCubeResult =
  paths["/spaces/{spaceId}/cubes/{cubeId}/demote"]["post"]["responses"][200]["content"]["application/json"];

/** The 200 response of `cubes.undoDemote`. `cleared` is false when no demote was pending. */
export type UndoDemoteCubeResult =
  paths["/spaces/{spaceId}/cubes/{cubeId}/demote"]["delete"]["responses"][200]["content"]["application/json"];

/** The 200 response of `cubes.convert`: the Cube is now billed from the pool. */
export type ConvertCubeResult =
  paths["/spaces/{spaceId}/cubes/{cubeId}/convert"]["post"]["responses"][200]["content"]["application/json"];

/**
 * A space's Sandbox Pool, as `getSpace().pool` shows it. RAM is always 2 GB per vCPU, so it is
 * read-only. `monthlyPriceUsd` is `null` unless the caller is an owner or holds `billing.view`.
 */
export type Pool = components["schemas"]["Pool"];

/** One fixed pool size in {@link PoolMenu}: a shortcut, since billing is per resource. */
export type PoolMenuEntry = components["schemas"]["PoolMenuEntry"];

/** The 200 response of `pool.get`: the space's billing `state` and its `pool` (`null` with none). */
export type PoolState =
  paths["/spaces/{spaceId}/pool"]["get"]["responses"][200]["content"]["application/json"];

/**
 * The pool size to buy or change to: whole `vcpu` and whole GB of `diskGb` within the bounds in
 * the pricing catalog, or `0` and `0` to cancel the pool at the end of the period. `requestId`
 * (8 to 64 characters) makes an increase idempotent: the same id never charges twice.
 */
export type SetPoolInput = NonNullable<
  paths["/spaces/{spaceId}/pool"]["put"]["requestBody"]
>["content"]["application/json"];

/** The 200 response of `pool.set`: `status` is `purchased`, `increased`, `scheduled` or `unchanged`, and `pool` is the pool after the change. */
export type SetPoolResult =
  paths["/spaces/{spaceId}/pool"]["put"]["responses"][200]["content"]["application/json"];

/** The 200 response of `pool.menu`: the fixed sizes and the bounds a custom size must stay within. */
export type PoolMenu =
  paths["/spaces/{spaceId}/pool/menu"]["get"]["responses"][200]["content"]["application/json"];

/** The 200 response of `pool.preview`: what a size would charge now, what applies at the end of the period and what the next renewal charges. */
export type PoolPreview =
  paths["/spaces/{spaceId}/pool/preview"]["post"]["responses"][200]["content"]["application/json"];

/** The 200 response of `pool.usage`: used against bought for vCPU, RAM and disk, and the Sandbox counts. */
export type PoolUsage =
  paths["/spaces/{spaceId}/pool/usage"]["get"]["responses"][200]["content"]["application/json"];

/** The Sandbox Pool section of `catalog.pricing()`: the monthly rates per vCPU, GB of RAM and GB of disk, the size bounds and the fixed menu. */
export type PricingPool = components["schemas"]["PricingPool"];

/** One of the five sizes a `monthly` Cube comes in, with its flat monthly price in whole US dollars. */
export type CubeSizeClass = components["schemas"]["CubeSizeClass"];

/**
 * A webhook endpoint subscribed to Space events.
 *
 * `description` is the optional label. `GET /spaces/{spaceId}/webhooks/{endpointId}`
 * and the create response include it; the list response omits it.
 */
export type Webhook = components["schemas"]["Webhook"];

/** A recorded webhook delivery attempt (last 30 days of history). */
export type WebhookDelivery = components["schemas"]["WebhookDelivery"];

/**
 * Request body for creating a webhook endpoint.
 *
 * Derived from `paths["/spaces/{spaceId}/webhooks"]["post"]` exactly like
 * {@link CreateDomainInput}; `description` is the optional human-readable label.
 */
export type CreateWebhookInput = NonNullable<
  paths["/spaces/{spaceId}/webhooks"]["post"]["requestBody"]
>["content"]["application/json"];

/** A webhook plus its signing secret. Returned ONLY by {@link KrovaClient.webhooks}.create. */
export type WebhookWithSecret = components["schemas"]["WebhookWithSecret"];

/** Default API base URL — the single `servers[0].url` from the OpenAPI spec. */
export const DEFAULT_BASE_URL = "https://krova.cloud/api/v1";

/** Path appended to a bare origin such as `https://krova.cloud`. */
const API_PATH = "/api/v1";

/** `KROVA_BASE_URL` when this runtime has `process.env`; never throws (browsers, edge runtimes, Deno without env access). */
function readEnvBaseUrl(): string | undefined {
  try {
    if (typeof process !== "undefined" && process.env) return process.env.KROVA_BASE_URL;
  } catch {
    // Reading the env can throw where access is denied (for example Deno without --allow-env).
  }
  return undefined;
}

/** True for `localhost` and any loopback address (`127.0.0.0/8`, `::1`), the hosts a cleartext URL may name. */
function isLoopbackHost(hostname: string): boolean {
  const host = hostname.toLowerCase().replace(/^\[(.*)\]$/, "$1");
  return host === "localhost" || host === "::1" || /^127(\.\d{1,3}){3}$/.test(host);
}

/**
 * Work out the API base URL. Order: the `baseUrl` option, then the
 * `KROVA_BASE_URL` environment variable (where `process.env` exists), then
 * {@link DEFAULT_BASE_URL}. An empty or whitespace-only value counts as unset.
 * Trailing slashes are removed. A bare origin (`https://krova.cloud`) gets
 * `/api/v1` appended; any other path is kept as given.
 *
 * The API key travels in every request, so the URL must be `https`, or `http`
 * to a loopback host (`localhost`, `127.0.0.0/8`, `::1`), or `http` anywhere
 * when `allowInsecure` is set (a local test server or a trusted private
 * network). A URL with no scheme, another scheme or no host throws. The message
 * names the scheme and host only: a URL may carry credentials in its user info.
 */
function resolveBaseUrl(explicit?: string, allowInsecure = false): string {
  const raw = [explicit, readEnvBaseUrl()].find((v) => typeof v === "string" && v.trim() !== "");
  if (raw === undefined) return DEFAULT_BASE_URL;
  const trimmed = raw.trim().replace(/\/+$/, "");
  let url: URL | undefined;
  try {
    url = new URL(trimmed);
  } catch {
    // Reported below with the other bad values.
  }
  const safe =
    url !== undefined &&
    url.hostname !== "" &&
    (url.protocol === "https:" ||
      (url.protocol === "http:" && (allowInsecure || isLoopbackHost(url.hostname))));
  if (url === undefined || !safe) {
    const shown = url
      ? `${url.protocol.replace(/:$/, "")}://${url.hostname || "no host"}`
      : "a value that is not a URL with a scheme and a host";
    throw new Error(
      `KrovaClient: the base URL must be https, or http only for a loopback host (localhost, 127.0.0.1, ::1): refusing ${shown}. The API key travels in every request. Pass allowInsecureBaseUrl: true to permit http for a local test server.`,
    );
  }
  if (url.pathname === "/" && !url.search && !url.hash) return `${trimmed}${API_PATH}`;
  return trimmed;
}

/**
 * How the API key is presented to the server.
 *
 * - `"x-api-key"` (default) — `X-API-KEY: <key>`, matching the spec's
 *   `components.securitySchemes.ApiKeyAuth` (an `apiKey` header named
 *   `X-API-KEY`).
 * - `"bearer"` — `Authorization: Bearer <key>`, for gateways that expect it.
 */
export type AuthScheme = "x-api-key" | "bearer";

export interface KrovaClientOptions {
  /**
   * Your Krova Cloud API key (a `kro_...` token). Keys are scoped per Space
   * and inherit the permissions of the membership that created them.
   */
  apiKey: string;
  /**
   * Override the API base URL. Optional. When omitted, the `KROVA_BASE_URL`
   * environment variable is used if set, else {@link DEFAULT_BASE_URL}. Accepts a
   * full API URL (`https://krova.cloud/api/v1`) or a bare origin (`/api/v1` is added).
   * It must be `https`, or `http` only to a loopback host (`localhost`,
   * `127.0.0.1`, `::1`): the API key is sent with every request, so any other
   * cleartext URL throws unless {@link allowInsecureBaseUrl} is set.
   */
  baseUrl?: string;
  /**
   * Permit an `http://` base URL to a host that is not loopback (a trusted
   * private network, or a test server). Off by default. The key then travels
   * unencrypted, so turn it on only where nobody can read the traffic.
   */
  allowInsecureBaseUrl?: boolean;
  /**
   * Auth header scheme. Defaults to `"x-api-key"` (the spec's scheme).
   */
  authScheme?: AuthScheme;
  /**
   * Max automatic retries on retryable statuses (429, 503).
   * Defaults to 2. Set to 0 to disable retries. A `503` on a call that creates a Cube or moves money (create, set the pool, promote, convert, migrate, resize) is retried only when the call carries an `Idempotency-Key` (or, for the pool, a `requestId`), so a retry never charges twice; a `429` is always retried.
   */
  maxRetries?: number;
  /**
   * A custom `fetch` implementation (e.g. for tests or a proxy). Defaults to
   * the global `fetch`.
   */
  fetch?: typeof fetch;
}

/** Statuses the retry middleware treats as transient. */
const RETRYABLE_STATUSES = new Set([429, 503]);

/**
 * The calls that create a Cube or move money: create a Cube, set the Sandbox Pool, promote, convert or migrate a Cube, and resize one (a bigger `monthly` Cube is charged the difference at once).
 *
 * A `429` is answered before any of them runs, so it is always safe to repeat. A `503` is not proof the call did nothing, so for these it is repeated only when the server can recognize the repeat: an `Idempotency-Key` header, or the `requestId` in the body of a pool change.
 */
const MONEY_PATH =
  /\/spaces\/[^/]+\/(?:cubes|pool)\/?$|\/spaces\/[^/]+\/cubes\/[^/]+\/(?:promote|convert|migrate|resize)\/?$/;

async function mayRetry(request: Request, status: number): Promise<boolean> {
  if (!RETRYABLE_STATUSES.has(status)) return false;
  if (status === 429) return true;
  if (request.method === "GET" || request.method === "HEAD") return true;
  if (!MONEY_PATH.test(new URL(request.url).pathname)) return true;
  if (request.headers.get("idempotency-key")?.trim()) return true;
  if (request.method !== "PUT") return false;
  try {
    const body = (await request.clone().json()) as { requestId?: unknown };
    return typeof body?.requestId === "string" && body.requestId.length > 0;
  } catch {
    return false;
  }
}
/** Fallback backoff (ms) when the server sends no `Retry-After` header. */
const BASE_BACKOFF_MS = 500;
/** Cap on any single backoff wait (ms), to keep retries "small but real". */
const MAX_BACKOFF_MS = 10_000;

// JSON.stringify turns NaN and Infinity into `null`, and `null` removes a Cube's
// delete deadline (or its idle timeout), so a computed value that went wrong
// would silently make a Cube permanent. Refuse it before any request is built.
function assertNotNonFinite(field: string, value: unknown): void {
  if (typeof value === "number" && !Number.isFinite(value)) {
    throw new TypeError(`${field} must be a finite number, got ${String(value)}.`);
  }
}

function assertWholeMinutesOrNull(field: string, value: unknown): void {
  if (value !== null && !(typeof value === "number" && Number.isSafeInteger(value))) {
    throw new TypeError(
      `${field} must be a whole number of minutes, or null; got ${String(value)}.`,
    );
  }
}

/**
 * Why a deadline may not be extended to `minutes` from `now`, or `null` when it
 * may. Only a later deadline passes; no deadline, or an earlier one, is refused.
 */
function checkExtend(
  deleteAt: string | null | undefined,
  minutes: number,
  now: number,
): { reason: ExtendRefusal; message: string } | null {
  const current = typeof deleteAt === "string" ? Date.parse(deleteAt) : Number.NaN;
  if (!Number.isFinite(current)) {
    return {
      reason: "no-deadline",
      message:
        "This Cube has no delete deadline, so there is nothing to extend, and extending would create one. To set a deadline, create the Cube with deleteAfter or set deleteAfter with cubes.setDeleteAfter, `krova cubes update --delete-after`, or a PATCH.",
    };
  }
  if (now + minutes * 60_000 < current) {
    return {
      reason: "earlier",
      message: `That would move the deadline earlier: the Cube is deleted at ${deleteAt}. Extend only makes a deadline later. To shorten it on purpose, set deleteAfter with cubes.setDeleteAfter, \`krova cubes update --delete-after\`, or a PATCH.`,
    };
  }
  return null;
}

// The most items the API returns on one page; `listAll` and every `list` asks for this many.
const LIST_ALL_PAGE_SIZE = 100;

// Query parameters for one page. Omitted values are not sent, so the server defaults apply.
function pageParams(opts: { page?: number; limit?: number } | undefined): { page?: number; limit?: number } {
  return {
    ...(opts?.page !== undefined ? { page: opts.page } : {}),
    ...(opts?.limit !== undefined ? { limit: opts.limit } : {}),
  };
}

/**
 * Walk every page of a list response, 100 at a time, and return one array.
 * A response without `pagination.totalPages` is treated as the last page.
 * An item seen on two pages (offset paging while the list changes) is kept once.
 * A failed page throws, never returning a partial list.
 */
async function collectPages<
  TItem extends { id?: string },
  TPage extends { pagination?: Partial<Pagination> },
>(
  fetchPage: (page: number, limit: number) => Promise<TPage>,
  itemsOf: (page: TPage) => TItem[],
): Promise<TItem[]> {
  const all: TItem[] = [];
  const seen = new Set<string>();
  for (let page = 1; ; page++) {
    const body = await fetchPage(page, LIST_ALL_PAGE_SIZE);
    const items = itemsOf(body);
    for (const item of items) {
      if (typeof item.id === "string") {
        if (seen.has(item.id)) continue;
        seen.add(item.id);
      }
      all.push(item);
    }
    const totalPages: unknown = body.pagination?.totalPages;
    if (items.length === 0 || typeof totalPages !== "number" || page >= totalPages) return all;
  }
}

// One `label=key=value` term per pair, the shape the list endpoint's `label`
// query parameter takes. openapi-fetch repeats the parameter for an array.
function labelTerms(labels: Record<string, string> | undefined): string[] {
  return Object.entries(labels ?? {}).map(([key, value]) => `${key}=${value}`);
}

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Parse a `Retry-After` header (RFC 7231): either delta-seconds or an
 * HTTP-date. Returns milliseconds to wait, or `null` if absent/unparseable.
 */
function parseRetryAfterMs(headerValue: string | null): number | null {
  if (!headerValue) return null;
  const seconds = Number(headerValue);
  if (Number.isFinite(seconds)) return Math.max(0, seconds * 1000);
  const dateMs = Date.parse(headerValue);
  if (Number.isFinite(dateMs)) return Math.max(0, dateMs - Date.now());
  return null;
}

function authMiddleware(apiKey: string, scheme: AuthScheme): Middleware {
  return {
    onRequest({ request }) {
      if (scheme === "bearer") {
        request.headers.set("Authorization", `Bearer ${apiKey}`);
      } else {
        request.headers.set("X-API-KEY", apiKey);
      }
      return request;
    },
  };
}

/**
 * Retry middleware: on a retryable status, wait (honoring `Retry-After` when
 * present, else exponential backoff) and re-issue the request.
 *
 * A retried request may have a body (POST/PUT/DELETE — exactly the mutating,
 * rate-limited endpoints). By the time `onResponse` runs, the request that was
 * handed to `fetch` has had its body stream consumed, so `request.clone()` here
 * throws `TypeError: unusable`. To re-issue it we stash a *pristine* clone in
 * `onRequest` — captured before the body is read — keyed by openapi-fetch's
 * per-request `id`, and clone from that pristine copy on each attempt.
 */
function retryMiddleware(maxRetries: number, doFetch: typeof fetch): Middleware {
  const pristine = new Map<string, Request>();
  return {
    onRequest({ request, id }) {
      pristine.set(id, request.clone());
      return request;
    },
    onError({ id }) {
      // fetch rejected (network error) — no onResponse will fire; don't leak.
      pristine.delete(id);
    },
    async onResponse({ request, response, id }) {
      const original = pristine.get(id) ?? request;
      pristine.delete(id);
      if (maxRetries <= 0 || !(await mayRetry(original, response.status))) {
        return response;
      }
      let current = response;
      for (let attempt = 1; attempt <= maxRetries; attempt++) {
        if (!(await mayRetry(original, current.status))) break;
        const retryAfterMs = parseRetryAfterMs(current.headers.get("retry-after"));
        const backoff = Math.min(BASE_BACKOFF_MS * 2 ** (attempt - 1), MAX_BACKOFF_MS);
        // Cap the wait — including a server-supplied `Retry-After` — so a hostile
        // or misconfigured server can't park the client for minutes/hours.
        await sleep(Math.min(retryAfterMs ?? backoff, MAX_BACKOFF_MS));
        // Re-issue from the pristine clone; `.clone()` keeps it reusable across
        // multiple attempts.
        current = await doFetch(original.clone());
      }
      return current;
    },
  };
}

/**
 * A typed client for the Krova Cloud API.
 *
 * @example
 * ```ts
 * const krova = new KrovaClient({ apiKey: "kro_..." });
 * const cubes = await krova.cubes.list("space_123");
 * ```
 */
export class KrovaClient {
  /**
   * The underlying openapi-fetch client — a fully typed escape hatch to every
   * path in the spec. Returns `{ data, error, response }` and never throws.
   *
   * @example
   * ```ts
   * const { data, error } = await krova.raw.GET(
   *   "/spaces/{spaceId}/cubes/{cubeId}",
   *   { params: { path: { spaceId, cubeId } } },
   * );
   * ```
   */
  readonly raw: Client<paths>;

  /** The resolved base URL in use. */
  readonly baseUrl: string;

  /**
   * App-platform resources (apps, deployments, projects, env, domains,
   * databases, backups, templates, previews, schedules, capacity, spend cap).
   * The routes are `/api/v1/spaces/{spaceId}/...` and apply in a Space whose
   * productMode is `"app_platform"`.
   */
  readonly appPlatform: AppPlatform;

  /** Shortcut for `appPlatform.apps`. */
  readonly apps: AppPlatform["apps"];
  /** Shortcut for `appPlatform.deployments`. */
  readonly deployments: AppPlatform["deployments"];
  /** Shortcut for `appPlatform.projects`. */
  readonly projects: AppPlatform["projects"];

  readonly #fetch: typeof fetch;
  readonly #allowInsecure: boolean;

  constructor(options: KrovaClientOptions) {
    if (!options?.apiKey) {
      throw new Error("KrovaClient: `apiKey` is required.");
    }
    this.baseUrl = resolveBaseUrl(options.baseUrl, options.allowInsecureBaseUrl === true);
    const doFetch = options.fetch ?? globalThis.fetch;
    const maxRetries = options.maxRetries ?? 2;
    this.#fetch = doFetch;
    this.#allowInsecure = options.allowInsecureBaseUrl === true;

    this.raw = createClient<paths>({
      baseUrl: this.baseUrl,
      // SECURITY: never auto-follow redirects. The Krova Cloud API is a plain
      // JSON API and never legitimately 3xx's a data call. Following a redirect
      // would resend the `X-API-KEY` header to the redirect target — and unlike
      // `Authorization`, `Cookie`, and `Proxy-Authorization`, the Fetch spec does
      // NOT strip a custom header like `X-API-KEY` on a cross-origin redirect
      // (verified against undici/Node fetch). A compromised/misconfigured proxy,
      // an open-redirect on the API, or a MITM could otherwise exfiltrate the key
      // to an attacker's host. With `"manual"`, a redirect comes back as a
      // non-ok response and the helpers throw `KrovaError` instead of leaking.
      redirect: "manual",
      ...(options.fetch ? { fetch: options.fetch } : {}),
    });
    this.raw.use(authMiddleware(options.apiKey, options.authScheme ?? "x-api-key"));
    if (maxRetries > 0) {
      this.raw.use(retryMiddleware(maxRetries, doFetch));
    }
    this.appPlatform = new AppPlatform({
      baseUrl: this.baseUrl,
      apiKey: options.apiKey,
      authScheme: options.authScheme ?? "x-api-key",
      fetch: doFetch,
      maxRetries,
    });
    this.apps = this.appPlatform.apps;
    this.deployments = this.appPlatform.deployments;
    this.projects = this.appPlatform.projects;
  }

  /**
   * `PATCH /spaces/{spaceId}/cubes/{cubeId}` and unwrap the `cube`. `what`
   * names the operation in the error when a 200 comes back without one.
   */
  private async patchCube(
    spaceId: string,
    cubeId: string,
    body: UpdateCubeInput,
    what: string,
  ): Promise<Cube> {
    const { data, error, response } = await this.raw.PATCH("/spaces/{spaceId}/cubes/{cubeId}", {
      params: { path: { spaceId, cubeId } },
      body,
    });
    if (error !== undefined || !response.ok) throw krovaErrorFrom(response, error);
    const cube = (data as { cube?: Cube } | undefined)?.cube;
    if (!cube) throw krovaErrorFrom(response, { error: `${what} response had no \`cube\`.` });
    return cube;
  }

  // ---------------------------------------------------------------------------
  // Cubes
  // ---------------------------------------------------------------------------

  readonly cubes = {
    /**
     * List ONE page of the Cubes in a Space, with pagination metadata.
     *
     * ⛔ The API returns 10 Cubes per page unless you ask for more, so this is
     * not "every Cube". Read `pagination.totalPages`, pass `page` (from 1) and
     * `limit` (1 to 100), or use {@link KrovaClient.cubes.listAll} to get them all.
     *
     * Pass `labels` to filter: a Cube is returned only if it has every pair,
     * exactly (AND, at most 10 pairs). Each pair is sent as its own
     * `label=key=value` query parameter. An empty `labels` object sends no
     * filter. The server answers `400` for a malformed or over-long filter and
     * `503` while it is still applying the update that adds labels; it never
     * returns an unfiltered list in either case.
     */
    list: async (
      spaceId: string,
      opts?: { labels?: Record<string, string>; page?: number; limit?: number },
    ) => {
      const label = labelTerms(opts?.labels);
      const query = {
        ...(label.length > 0 ? { label } : {}),
        ...(opts?.page !== undefined ? { page: opts.page } : {}),
        ...(opts?.limit !== undefined ? { limit: opts.limit } : {}),
      };
      const { data, error, response } = await this.raw.GET("/spaces/{spaceId}/cubes", {
        params: { path: { spaceId }, ...(Object.keys(query).length > 0 ? { query } : {}) },
      });
      if (error !== undefined || !response.ok) throw krovaErrorFrom(response, error);
      if (data === undefined)
        throw krovaErrorFrom(response, { error: "List Cubes response was empty." });
      return data;
    },

    /**
     * Every Cube in a Space, across all pages. Returns a plain array.
     *
     * It asks for 100 Cubes a page and stops at the response's
     * `pagination.totalPages`, so a Space with 250 Cubes takes three requests.
     * `labels` filters as in {@link KrovaClient.cubes.list} and is sent on every
     * page. If a page fails the call throws; it never returns a partial list.
     * A Cube created or deleted while the walk runs can be missed, but one seen
     * on two pages is returned once.
     */
    listAll: async (
      spaceId: string,
      opts?: { labels?: Record<string, string> },
    ): Promise<Cube[]> => {
      const all: Cube[] = [];
      const seen = new Set<string>();
      for (let page = 1; ; page++) {
        const { cubes, pagination } = await this.cubes.list(spaceId, {
          ...(opts?.labels ? { labels: opts.labels } : {}),
          page,
          limit: LIST_ALL_PAGE_SIZE,
        });
        // Offset paging can show a Cube on two pages when one is created during the walk: keep the first.
        for (const cube of cubes) {
          if (seen.has(cube.id)) continue;
          seen.add(cube.id);
          all.push(cube);
        }
        // A response that does not say how many pages there are is the last one.
        const totalPages: unknown = pagination?.totalPages;
        if (cubes.length === 0 || typeof totalPages !== "number" || page >= totalPages) return all;
      }
    },

    /**
     * Create a Cube. Returns the created {@link Cube}.
     *
     * Set `terminationProtection: true` to opt the Cube out of
     * customer-initiated deletion. The flag is per-Cube; power-off, wake,
     * restart, snapshot, and restore remain allowed regardless.
     *
     * Pass `snapshotId` instead of `image` to create the Cube from a snapshot
     * or a template: it takes the snapshot's image, so sending both throws a
     * `TypeError` before anything is sent (the API would answer `400`).
     * The snapshot must be completed and in this Space. `image` is optional then,
     * and so is `resources.diskGb`: it defaults to the source Cube's disk and
     * cannot be smaller.
     *
     * `billing` picks the rail: `"pool"` makes a Sandbox drawn from the space's pool,
     * `"monthly"` a Cube with a flat monthly price at one of the five sizes in
     * `catalog.pricing().cubeSizes` (it needs `billing.manage` too, because the create
     * charges the space). Left out, the space decides. A refused create throws a
     * {@link BillingRefusedError} (`no_plan`, `no_pool`, `pool_full`, `capacity_full` or `insufficient_funds`). A key limited to one Cube cannot create a Cube and gets a {@link CubeScopedKeyError}. A create is never retried after a `503` unless it carries an `idempotencyKey`, so a retry cannot make a second Cube or charge a monthly price twice.
     *
     * @param spaceId Target Space id.
     * @param body Cube spec — `{ name, image, resources, sshPublicKey, terminationProtection?, ... }`, or `{ name, snapshotId, resources, sshPublicKey, ... }`.
     * @param opts Optional `idempotencyKey` (max 255 chars, scoped per space).
     */
    create: async (
      spaceId: string,
      body: CreateCubeInput,
      opts?: { idempotencyKey?: string },
    ): Promise<Cube> => {
      if (body.image !== undefined && body.snapshotId !== undefined) {
        throw new TypeError(
          "Send either image or snapshotId, not both: a Cube made from a snapshot takes the snapshot's image.",
        );
      }
      assertNotNonFinite("deleteAfter", body.deleteAfter);
      assertNotNonFinite("idleTimeoutMinutes", body.idleTimeoutMinutes);
      const { data, error, response } = await this.raw.POST("/spaces/{spaceId}/cubes", {
        params: {
          path: { spaceId },
          ...idempotencyParams(opts),
        },
        body,
      });
      if (error !== undefined || !response.ok) throw krovaErrorFrom(response, error);
      const cube = data?.cube;
      if (!cube) {
        throw krovaErrorFrom(response, { error: "Create Cube response had no `cube`." });
      }
      return cube;
    },

    /** Get a single Cube. Returns the {@link Cube}. */
    get: async (spaceId: string, cubeId: string): Promise<Cube> => {
      const { data, error, response } = await this.raw.GET("/spaces/{spaceId}/cubes/{cubeId}", {
        params: { path: { spaceId, cubeId } },
      });
      if (error !== undefined || !response.ok) throw krovaErrorFrom(response, error);
      const cube = data?.cube;
      if (!cube) {
        throw krovaErrorFrom(response, { error: "Get Cube response had no `cube`." });
      }
      return cube;
    },

    /**
     * Update the IN-CUBE port that SSH is forwarded to.
     *
     * `cubePort` is the port **inside** the Cube that sshd listens on — NOT the
     * host port you connect to. The host port is allocated by Krova and is not
     * changed by this call. Pointing this at a port nothing is listening on
     * inside the Cube will silently make SSH unreachable; the default is 22.
     *
     * This helper maps to `PUT /spaces/{spaceId}/cubes/{cubeId}/ssh-port` and
     * changes only that port. The other mutable Cube fields have their own
     * helpers: `cubes.rename`, `cubes.setIdleTimeout`, `cubes.patch` and
     * `cubes.setTerminationProtection` (all `PATCH /spaces/{spaceId}/cubes/{cubeId}`),
     * and `cubes.resize`.
     */
    setSshPort: async (spaceId: string, cubeId: string, cubePort: number): Promise<unknown> => {
      const { data, error, response } = await this.raw.PUT(
        "/spaces/{spaceId}/cubes/{cubeId}/ssh-port",
        { params: { path: { spaceId, cubeId } }, body: { cubePort } },
      );
      if (error !== undefined || !response.ok) throw krovaErrorFrom(response, error);
      return data;
    },

    /**
     * Set the in-Cube SSH port. Despite its name this never updated a Cube: it
     * only sets the port, exactly like {@link KrovaClient.cubes.setSshPort}.
     *
     * @deprecated Use {@link KrovaClient.cubes.setSshPort}, which says what it
     * does. To change a Cube's name, labels or other settings use
     * {@link KrovaClient.cubes.patch}.
     */
    update: async (
      spaceId: string,
      cubeId: string,
      body: NonNullable<
        paths["/spaces/{spaceId}/cubes/{cubeId}/ssh-port"]["put"]["requestBody"]
      >["content"]["application/json"],
    ): Promise<unknown> => this.cubes.setSshPort(spaceId, cubeId, body.cubePort),

    /**
     * Toggle a Cube's termination-protection flag.
     *
     * The v1 API exposes `PATCH /spaces/{spaceId}/cubes/{cubeId}` with body
     * `{ terminationProtection: boolean }`. The call is idempotent: passing the
     * current value is a no-op server-side (no audit row is written).
     *
     * Returns the updated {@link Cube}, including `terminationProtection`,
     * `terminationProtectionChangedAt`, and `terminationProtectionChangedBy`.
     */
    setTerminationProtection: async (
      spaceId: string,
      cubeId: string,
      enabled: boolean,
    ): Promise<Cube> => {
      const { data, error, response } = await this.raw.PATCH("/spaces/{spaceId}/cubes/{cubeId}", {
        params: { path: { spaceId, cubeId } },
        body: { terminationProtection: enabled } as SetTerminationProtectionInput,
      });
      if (error !== undefined || !response.ok) throw krovaErrorFrom(response, error);
      const cube = (data as { cube?: Cube } | undefined)?.cube;
      if (!cube) {
        throw krovaErrorFrom(response, {
          error: "Set termination-protection response had no `cube`.",
        });
      }
      return cube;
    },

    /**
     * Set a Cube's idle auto-stop timeout. Returns the updated {@link Cube}.
     *
     * `PATCH /spaces/{spaceId}/cubes/{cubeId}` with `{ idleTimeoutMinutes }`: an
     * integer from 10 to 10080 (7 days), or `null` to turn it off. Krova powers
     * the Cube off after that many minutes without activity. Needs the
     * `cube.manage` permission. Passing the current value is a no-op. A server
     * without the idle-timeout feature answers `400`.
     */
    setIdleTimeout: async (
      spaceId: string,
      cubeId: string,
      minutes: number | null,
    ): Promise<Cube> => {
      assertNotNonFinite("idleTimeoutMinutes", minutes);
      const { data, error, response } = await this.raw.PATCH("/spaces/{spaceId}/cubes/{cubeId}", {
        params: { path: { spaceId, cubeId } },
        body: { idleTimeoutMinutes: minutes },
      });
      if (error !== undefined || !response.ok) throw krovaErrorFrom(response, error);
      const cube = (data as { cube?: Cube } | undefined)?.cube;
      if (!cube) {
        throw krovaErrorFrom(response, { error: "Set idle-timeout response had no `cube`." });
      }
      return cube;
    },

    /**
     * Set a Cube's delete deadline to `minutes` from now, or remove it with
     * `null`. Returns the updated {@link Cube}; read `deleteAt` for the deadline.
     *
     * `PATCH /spaces/{spaceId}/cubes/{cubeId}` with `{ deleteAfter }`: a whole
     * number of minutes from 5 to 43200 (30 days). The new deadline is `minutes`
     * from the moment of the request, not added to the old one. This is the
     * SETTER: it adds a deadline to a permanent Cube and can shorten one, which
     * can delete the Cube sooner. To only ever move a deadline later, use
     * {@link KrovaClient.cubes.extendDeleteAfter}. Throws a `TypeError`, before
     * any request, unless `minutes` is `null` or a whole number (NaN and
     * Infinity would otherwise be sent as `null` and remove the deadline). Needs
     * the `cube.manage` permission. A Cube with termination protection can't have
     * a deadline (`400`), and one that is already being deleted answers `409`.
     */
    setDeleteAfter: async (
      spaceId: string,
      cubeId: string,
      minutes: number | null,
    ): Promise<Cube> => {
      assertWholeMinutesOrNull("deleteAfter", minutes);
      return this.patchCube(spaceId, cubeId, { deleteAfter: minutes }, "Set delete-after");
    },

    /**
     * Move a Cube's delete deadline LATER, to `minutes` from now. Returns the
     * updated {@link Cube}.
     *
     * It reads the Cube first and throws {@link ExtendRefusedError}, with no
     * `PATCH` sent, when the Cube has no deadline (this would create one) or when
     * `minutes` from now is earlier than the current deadline (this would shorten
     * it). Use `setDeleteAfter` for those. The read and the `PATCH` are two
     * requests, so a deadline moved by someone else in between is not seen. Needs
     * the `cube.manage` permission and `cube.view`.
     */
    extendDeleteAfter: async (spaceId: string, cubeId: string, minutes: number): Promise<Cube> => {
      if (!Number.isSafeInteger(minutes)) {
        throw new TypeError(
          `deleteAfter must be a whole number of minutes; got ${String(minutes)}.`,
        );
      }
      const current = await this.cubes.get(spaceId, cubeId);
      const refusal = checkExtend(current.deleteAt, minutes, Date.now());
      if (refusal) throw new ExtendRefusedError(refusal.reason, refusal.message, current.deleteAt);
      return this.patchCube(spaceId, cubeId, { deleteAfter: minutes }, "Extend");
    },

    /**
     * Change several fields of a Cube in ONE `PATCH` (`name`,
     * `terminationProtection`, `idleTimeoutMinutes` and the sandbox options).
     * The API validates every field before it applies any, so either all of them
     * are applied or none. Send at least one field. Returns the updated
     * {@link Cube}.
     */
    patch: async (spaceId: string, cubeId: string, body: UpdateCubeInput): Promise<Cube> => {
      assertNotNonFinite("deleteAfter", body.deleteAfter);
      assertNotNonFinite("idleTimeoutMinutes", body.idleTimeoutMinutes);
      return this.patchCube(spaceId, cubeId, body, "Update Cube");
    },

    /**
     * Turn the sandbox shortcut on or off. Returns the updated {@link Cube}.
     *
     * `PATCH /spaces/{spaceId}/cubes/{cubeId}` with `{ sandbox }`. `true` sets a
     * 24-hour deadline from now and turns automatic snapshots and the backup
     * kept on delete off, so sending it again also moves the deadline. `false`
     * makes the Cube permanent: the auto-delete is removed and snapshots and the
     * delete backup are turned back on. Needs the `cube.manage` permission.
     */
    setSandbox: async (spaceId: string, cubeId: string, on: boolean): Promise<Cube> =>
      this.patchCube(spaceId, cubeId, { sandbox: on }, "Set sandbox"),

    /**
     * Replace all of a Cube's labels. Returns the updated {@link Cube}.
     *
     * `PATCH /spaces/{spaceId}/cubes/{cubeId}` with `{ labels }`. The map you
     * send replaces the existing labels, and `{}` clears them. At most 32 labels;
     * the server validates keys and values and answers `400` with the rule that
     * failed. Needs the `cube.manage` permission.
     */
    setLabels: async (
      spaceId: string,
      cubeId: string,
      labels: Record<string, string>,
    ): Promise<Cube> => this.patchCube(spaceId, cubeId, { labels }, "Set labels"),

    /**
     * Rename a Cube. Returns the updated {@link Cube}.
     *
     * `PATCH /spaces/{spaceId}/cubes/{cubeId}` with `{ name }`. The name is
     * trimmed and must be 1 to 64 printable characters; it does not have to be
     * unique in the Space. Renaming to the current name is a no-op. Needs the
     * `cube.manage` permission. The hostname inside a running Cube changes on
     * its next cold restart.
     */
    rename: async (spaceId: string, cubeId: string, name: string): Promise<Cube> => {
      const { data, error, response } = await this.raw.PATCH("/spaces/{spaceId}/cubes/{cubeId}", {
        params: { path: { spaceId, cubeId } },
        body: { name },
      });
      if (error !== undefined || !response.ok) throw krovaErrorFrom(response, error);
      const cube = (data as { cube?: Cube } | undefined)?.cube;
      if (!cube) throw krovaErrorFrom(response, { error: "Rename Cube response had no `cube`." });
      return cube;
    },

    /**
     * Resize a Cube's vCPU, RAM and/or disk (asynchronous: the resize is
     * enqueued). Send only the dimensions to change.
     *
     * Resolves to a {@link ResizeCubeResult} that says whether the change is
     * applied live (`isLive`) or power-cycles the Cube (`requiresRestart`), and
     * echoes the `previous` and `requested` sizes. A `monthly` Cube made smaller
     * queues nothing: `state` is `scheduled`, `jobId` is null and `scheduledFor`
     * is the end of its paid cycle. The Cube keeps its current
     * size until the worker applies the change. Disk can only grow. Throws a
     * {@link KrovaError} with status `400` for a value out of range, above the
     * size limit that applies to the Cube (a Sandbox must fit in the Sandbox
     * Pool and stay within the largest Sandbox, a `monthly` Cube moves
     * between its five sizes), a disk shrink, no change, a Cube that is not
     * `running` or `stopped`, or a host without room, and `409` while a resize is
     * already queued or a transfer is in flight, or while a backup of the Cube is
     * running (`code` `snapshot_in_progress`: try again in a few minutes; a size
     * decrease of a `monthly` Cube is still accepted). Needs the `cube.manage`
     * permission.
     *
     * A resize of a `monthly` Cube to a bigger size charges the price difference at once, so it also needs `billing.manage`, a key limited to one Cube gets a {@link CubeScopedKeyError}, and a refusal is a {@link BillingRefusedError} (`capacity_full`, or `cycle_ended` while the paid month waits to renew; a resize down is still accepted). A `503` is not retried unless the call carries an `idempotencyKey`.
     *
     * @param opts Optional `idempotencyKey` (max 255 chars, scoped per space).
     */
    resize: async (
      spaceId: string,
      cubeId: string,
      resources: ResizeCubeInput,
      opts?: { idempotencyKey?: string },
    ): Promise<ResizeCubeResult> => {
      const { data, error, response } = await this.raw.POST(
        "/spaces/{spaceId}/cubes/{cubeId}/resize",
        {
          params: {
            path: { spaceId, cubeId },
            ...idempotencyParams(opts),
          },
          body: { resources },
        },
      );
      if (error !== undefined || !response.ok) throw krovaErrorFrom(response, error);
      if (data === undefined)
        throw krovaErrorFrom(response, { error: "Resize Cube response was empty." });
      return data;
    },

    /**
     * Delete a Cube (asynchronous — deletion is enqueued).
     *
     * Throws {@link TerminationProtectedError} when the server returns `409`
     * with `error.code = "termination_protected"` — the Cube had its
     * termination-protection flag set and must be unprotected first. Any other
     * non-2xx response surfaces as a plain {@link KrovaError}. A `monthly` Cube cannot be
     * deleted: the `409` carries `code` `monthly_cube_no_delete` and `cycleEndsAt`; use
     * `cancel` instead.
     *
     * @param opts Optional `idempotencyKey` (max 255 chars, scoped per space).
     */
    delete: async (
      spaceId: string,
      cubeId: string,
      opts?: { idempotencyKey?: string },
    ): Promise<CubeActionResult> => {
      const { data, error, response } = await this.raw.DELETE("/spaces/{spaceId}/cubes/{cubeId}", {
        params: {
          path: { spaceId, cubeId },
          ...idempotencyParams(opts),
        },
      });
      if (error !== undefined || !response.ok) {
        // Most errors are the flat `{ error: string }` schema; the
        // termination-protected 409 is published as `{ error: { code, message,
        // cube } }`. Try the richer shape first; fall through to a plain
        // KrovaError on anything else so callers see a typed error for every
        // failure mode.
        const tpe = terminationProtectedFrom(response, cubeId, error);
        if (tpe) throw tpe;
        throw krovaErrorFrom(response, error);
      }
      if (data === undefined)
        throw krovaErrorFrom(response, { error: "Delete Cube response was empty." });
      return data;
    },

    /**
     * Cancel a `monthly` Cube at the end of the month it already paid for. Nothing is
     * charged or refunded: the Cube keeps running to `paidThrough`, is then deleted, and is
     * not renewed. A monthly Cube cannot be deleted any other way (`delete` answers `409`
     * `monthly_cube_no_delete`). Undo it with {@link KrovaClient.cubes.undoCancel} before
     * the cycle ends.
     *
     * `keepBackup: true` keeps a backup of the Cube's disk at deletion; the API answers `422`
     * `backup_not_available` when the plan keeps no backups of deleted Cubes. A Cube that is
     * not `monthly` is `422` `not_monthly`. Needs `billing.manage`, and a key limited to one
     * Cube gets a {@link CubeScopedKeyError}.
     *
     * @param opts Optional `keepBackup` and `idempotencyKey` (max 255 chars, scoped per space).
     */
    cancel: async (
      spaceId: string,
      cubeId: string,
      opts?: { keepBackup?: boolean; idempotencyKey?: string },
    ): Promise<CancelCubeResult> => {
      const { data, error, response } = await this.raw.POST(
        "/spaces/{spaceId}/cubes/{cubeId}/cancel",
        {
          params: {
            path: { spaceId, cubeId },
            ...idempotencyParams(opts),
          },
          ...(opts?.keepBackup !== undefined ? { body: { keepBackup: opts.keepBackup } } : {}),
        },
      );
      if (error !== undefined || !response.ok) throw krovaErrorFrom(response, error);
      if (data === undefined)
        throw krovaErrorFrom(response, { error: "Cancel Cube response was empty." });
      return data;
    },

    /**
     * Take back a scheduled cancel, so the `monthly` Cube renews at `paidThrough`. Possible
     * until the Cube is claimed for deletion at the cycle end; after that the API answers
     * `409` `already_deleting`, `cycle_ended` or `cube_in_error`. Needs `billing.manage`.
     *
     * @param opts Optional `idempotencyKey` (max 255 chars, scoped per space).
     */
    undoCancel: async (
      spaceId: string,
      cubeId: string,
      opts?: { idempotencyKey?: string },
    ): Promise<UndoCancelCubeResult> => {
      const { data, error, response } = await this.raw.POST(
        "/spaces/{spaceId}/cubes/{cubeId}/undo-cancel",
        {
          params: {
            path: { spaceId, cubeId },
            ...idempotencyParams(opts),
          },
        },
      );
      if (error !== undefined || !response.ok) throw krovaErrorFrom(response, error);
      if (data === undefined)
        throw krovaErrorFrom(response, { error: "Undo cancel response was empty." });
      return data;
    },

    /**
     * Move a Sandbox (`billing: pool`) out of the pool to `monthly`. It leaves the pool at
     * once and the full monthly price of its size is charged now (plan credit, then the
     * balance, then the saved card), starting a new cycle. Refused while the Cube has an
     * auto-delete option set. Needs both `cube.manage` and `billing.manage`.
     *
     * @param opts Optional `idempotencyKey` (max 255 chars, scoped per space).
     */
    promote: async (
      spaceId: string,
      cubeId: string,
      opts?: { idempotencyKey?: string },
    ): Promise<PromoteCubeResult> => {
      const { data, error, response } = await this.raw.POST(
        "/spaces/{spaceId}/cubes/{cubeId}/promote",
        {
          params: {
            path: { spaceId, cubeId },
            ...idempotencyParams(opts),
          },
        },
      );
      if (error !== undefined || !response.ok) throw krovaErrorFrom(response, error);
      if (data === undefined)
        throw krovaErrorFrom(response, { error: "Promote Cube response was empty." });
      return data;
    },

    /**
     * Ask for a `monthly` Cube to move into the pool when its paid cycle ends, with no refund.
     * Refused now when the Cube is over the largest Sandbox or the pool has no room, and
     * checked again at the cycle end: if the pool has no room then, the Cube renews as it was.
     * Undo it with {@link KrovaClient.cubes.undoDemote}. Needs both `cube.manage` and `billing.manage`.
     *
     * @param opts Optional `idempotencyKey` (max 255 chars, scoped per space).
     */
    demote: async (
      spaceId: string,
      cubeId: string,
      opts?: { idempotencyKey?: string },
    ): Promise<DemoteCubeResult> => {
      const { data, error, response } = await this.raw.POST(
        "/spaces/{spaceId}/cubes/{cubeId}/demote",
        {
          params: {
            path: { spaceId, cubeId },
            ...idempotencyParams(opts),
          },
        },
      );
      if (error !== undefined || !response.ok) throw krovaErrorFrom(response, error);
      if (data === undefined)
        throw krovaErrorFrom(response, { error: "Demote Cube response was empty." });
      return data;
    },

    /**
     * Clear a demote asked for earlier, any time before the cycle ends. Asking when none is
     * pending is a no-op: `cleared` is `false`. Needs both `cube.manage` and `billing.manage`.
     *
     * @param opts Optional `idempotencyKey` (max 255 chars, scoped per space).
     */
    undoDemote: async (
      spaceId: string,
      cubeId: string,
      opts?: { idempotencyKey?: string },
    ): Promise<UndoDemoteCubeResult> => {
      const { data, error, response } = await this.raw.DELETE(
        "/spaces/{spaceId}/cubes/{cubeId}/demote",
        {
          params: {
            path: { spaceId, cubeId },
            ...idempotencyParams(opts),
          },
        },
      );
      if (error !== undefined || !response.ok) throw krovaErrorFrom(response, error);
      if (data === undefined)
        throw krovaErrorFrom(response, { error: "Undo demote response was empty." });
      return data;
    },

    /**
     * Move a `legacy` (hourly) Cube into the pool: one final hourly charge to the second, then
     * no further charge. Refused when the Cube is over the largest Sandbox or the pool has
     * no room. Needs both `cube.manage` and `billing.manage`.
     *
     * @param opts Optional `idempotencyKey` (max 255 chars, scoped per space).
     */
    convert: async (
      spaceId: string,
      cubeId: string,
      opts?: { idempotencyKey?: string },
    ): Promise<ConvertCubeResult> => {
      const { data, error, response } = await this.raw.POST(
        "/spaces/{spaceId}/cubes/{cubeId}/convert",
        {
          params: {
            path: { spaceId, cubeId },
            ...idempotencyParams(opts),
          },
        },
      );
      if (error !== undefined || !response.ok) throw krovaErrorFrom(response, error);
      if (data === undefined)
        throw krovaErrorFrom(response, { error: "Convert Cube response was empty." });
      return data;
    },

    /**
     * Move a `legacy` (hourly) Cube to `monthly` at its exact size: one final hourly charge to
     * the second, then a flat monthly price of `floor(hourly x 730 x multiplier)` charged now.
     * A Cube over 100 GB of disk keeps its disk. Needs both `cube.manage` and `billing.manage`.
     *
     * @param opts Optional `idempotencyKey` (max 255 chars, scoped per space).
     */
    migrate: async (
      spaceId: string,
      cubeId: string,
      opts?: { idempotencyKey?: string },
    ): Promise<MigrateCubeResult> => {
      const { data, error, response } = await this.raw.POST(
        "/spaces/{spaceId}/cubes/{cubeId}/migrate",
        {
          params: {
            path: { spaceId, cubeId },
            ...idempotencyParams(opts),
          },
        },
      );
      if (error !== undefined || !response.ok) throw krovaErrorFrom(response, error);
      if (data === undefined)
        throw krovaErrorFrom(response, { error: "Migrate Cube response was empty." });
      return data;
    },

    /**
     * Power off a running Cube (asynchronous — power-off is enqueued). The Cube
     * becomes `stopped` (its host RAM is freed); start it again with `wake`. A
     * powered-off Sandbox gives its vCPU and RAM back to the Sandbox Pool, but
     * its disk still counts against the pool; a `monthly` Cube keeps its flat
     * monthly price, so powering it off does not change the bill. A stop of a
     * Sandbox while the Space already holds the most stopped or paused ones it
     * may is a {@link BillingRefusedError} (`stopped_limit`).
     *
     * By default the guest is asked to shut down and given about 30 seconds to
     * unmount its disk. `force: true` kills the process at once: the guest gets
     * no chance to unmount, so the next start may run a filesystem check. A
     * `force` request while a power-off is already queued or running is refused
     * with `409`; a request without `force` is accepted and covered by it.
     *
     * While a backup of the Cube is running, the power-off (forced or not) is refused
     * with `409` and `code` `snapshot_in_progress`: try again in a few minutes.
     *
     * @param opts Optional `force` and `idempotencyKey` (max 255 chars, scoped per space).
     */
    powerOff: async (
      spaceId: string,
      cubeId: string,
      opts?: { force?: boolean; idempotencyKey?: string },
    ): Promise<CubeActionResult> => {
      const { data, error, response } = await this.raw.POST(
        "/spaces/{spaceId}/cubes/{cubeId}/power-off",
        {
          params: {
            path: { spaceId, cubeId },
            ...idempotencyParams(opts),
          },
          ...(opts?.force !== undefined ? { body: { force: opts.force } } : {}),
        },
      );
      if (error !== undefined || !response.ok) throw krovaErrorFrom(response, error);
      if (data === undefined)
        throw krovaErrorFrom(response, { error: "Power-off response was empty." });
      return data;
    },

    /**
     * Restart a Cube (COLD restart).
     *
     * The hypervisor process is stopped and relaunched, so the Cube boots
     * against the host's current kernel. This is the only way a Cube picks up a
     * refreshed guest kernel after a platform image update — a `reboot` issued
     * INSIDE the Cube cannot do it, because Firecracker treats a guest reboot as
     * a shutdown and the kernel is supplied externally by the host.
     *
     * Disk state is preserved; only the kernel changes. The Cube must be
     * `running`. Concurrent restarts of the same Cube are rejected (409) rather
     * than queued twice. Resolves to `{ success, jobId, cube }`.
     *
     * @param opts Optional `idempotencyKey` (max 255 chars, scoped per space).
     */
    restart: async (
      spaceId: string,
      cubeId: string,
      opts?: { idempotencyKey?: string },
    ): Promise<RestartCubeResult> => {
      const { data, error, response } = await this.raw.POST(
        "/spaces/{spaceId}/cubes/{cubeId}/restart",
        {
          params: {
            path: { spaceId, cubeId },
            ...idempotencyParams(opts),
          },
        },
      );
      if (error !== undefined || !response.ok) throw krovaErrorFrom(response, error);
      if (data === undefined)
        throw krovaErrorFrom(response, { error: "Restart Cube response was empty." });
      return data;
    },

    /**
     * Start a stopped Cube (asynchronous — start is enqueued). A paused Cube is
     * refused with `409` (`cube_paused`): use `resume`. A start the Sandbox Pool or
     * the fleet cannot take is a {@link BillingRefusedError} (`pool_full`,
     * `capacity_full`, `no_pool`, `no_plan` or `stopped_limit`), and a `monthly`
     * Cube stopped for an unpaid renewal is refused with `409`
     * `monthly_cube_unpaid`: it starts again when the missed month is paid.
     *
     * @param opts Optional `idempotencyKey` (max 255 chars, scoped per space).
     */
    wake: async (
      spaceId: string,
      cubeId: string,
      opts?: { idempotencyKey?: string },
    ): Promise<CubeActionResult> => {
      const { data, error, response } = await this.raw.POST(
        "/spaces/{spaceId}/cubes/{cubeId}/wake",
        {
          params: {
            path: { spaceId, cubeId },
            ...idempotencyParams(opts),
          },
        },
      );
      if (error !== undefined || !response.ok) throw krovaErrorFrom(response, error);
      if (data === undefined)
        throw krovaErrorFrom(response, { error: "Start Cube response was empty." });
      return data;
    },

    /**
     * Pause a running Cube with its memory (asynchronous: the pause is queued).
     *
     * The Cube's memory and device state are written to its server's disk and its
     * process ends, so CPU and RAM are freed. A paused Sandbox gives its vCPU
     * and RAM back to the Sandbox Pool, and its disk plus the memory file (rounded
     * up to a whole GB) still count against the pool. A `monthly` Cube keeps its
     * monthly price. `resume` loads the memory again and the Cube
     * carries on with its processes and in-memory state intact; open network
     * connections do not survive. While paused, `wake`, `restart`, `resize`,
     * `restore` and a move are refused with `409`. A Cube with more than 32 GB of
     * RAM, or in a Space with no plan, cannot pause; a pause lasts at most 7 days,
     * then the Cube is powered off. A pause that would put a Sandbox over the
     * most stopped or paused ones a Space may hold is a {@link BillingRefusedError}
     * (`stopped_limit`).
     *
     * Resolves to `{ success, cube }` with the Cube as it is at the moment of the
     * response: `state` `"stopping"` with `operation` `"pausing"`, because the
     * Cube is claimed before the answer. Poll `get` until `state` is `"paused"`
     * (a failed pause puts it back to `"running"`, or ends it `"stopped"` when it
     * keeps failing), or use the `cube.paused` webhook. Throws a {@link KrovaError}: `404` when the Cube or Space is not
     * found, `403` for a Space with no plan (`pause_free_plan`) or a suspended Cube, `409` when
     * the Cube is not running, is already pausing or paused, or its server cannot
     * pause (`pause_not_available`), `422` over 32 GB,
     * and `503` (retryable, with `Retry-After`) when the server has no room for
     * the memory file. Needs the `cube.manage` permission.
     *
     * @param opts Optional `idempotencyKey` (max 255 chars, scoped per space).
     */
    pause: async (
      spaceId: string,
      cubeId: string,
      opts?: { idempotencyKey?: string },
    ): Promise<CubeActionResult> => {
      const { data, error, response } = await this.raw.POST(
        "/spaces/{spaceId}/cubes/{cubeId}/pause",
        {
          params: {
            path: { spaceId, cubeId },
            ...idempotencyParams(opts),
          },
        },
      );
      if (error !== undefined || !response.ok) throw krovaErrorFrom(response, error);
      if (data === undefined)
        throw krovaErrorFrom(response, { error: "Pause Cube response was empty." });
      return data;
    },

    /**
     * Resume a paused Cube (asynchronous: the resume is queued). The memory is
     * loaded back on the server that paused it and the Cube carries on where it
     * left off; `operation` reads `"resuming"` until it is `running` again, and
     * the `cube.resumed` and `cube.running` webhooks follow. A resume is checked
     * as a start is: a Sandbox needs room in the Sandbox Pool, and a Space
     * with no plan or no pool is refused with a {@link BillingRefusedError}
     * (`no_plan`, `no_pool`, `pool_full`). If the memory cannot be loaded the Cube
     * ends `stopped` with its disk intact: start it with `wake`.
     *
     * Throws a {@link KrovaError}: `403` for a suspended Cube (or, in a Space that
     * already ran hourly Cubes, at its plan's Running Cubes limit), `409` when the
     * Cube is not paused or is already resuming (or `monthly_cube_unpaid` for a
     * monthly Cube stopped for an unpaid renewal), `422` without enough credits
     * (a Space that already ran hourly Cubes), and `503` (retryable, with
     * `Retry-After`) when the server has no room for it; the Cube stays paused.
     * Needs the `cube.manage` permission.
     *
     * @param opts Optional `idempotencyKey` (max 255 chars, scoped per space).
     */
    resume: async (
      spaceId: string,
      cubeId: string,
      opts?: { idempotencyKey?: string },
    ): Promise<CubeActionResult> => {
      const { data, error, response } = await this.raw.POST(
        "/spaces/{spaceId}/cubes/{cubeId}/resume",
        {
          params: {
            path: { spaceId, cubeId },
            ...idempotencyParams(opts),
          },
        },
      );
      if (error !== undefined || !response.ok) throw krovaErrorFrom(response, error);
      if (data === undefined)
        throw krovaErrorFrom(response, { error: "Resume Cube response was empty." });
      return data;
    },

    /**
     * Get a Cube's SSH connection info — host, port, login user, and (when
     * available) the pinned host public keys for strict host-key verification.
     */
    ssh: async (spaceId: string, cubeId: string): Promise<CubeSshInfo> => {
      const { data, error, response } = await this.raw.GET("/spaces/{spaceId}/cubes/{cubeId}/ssh", {
        params: { path: { spaceId, cubeId } },
      });
      if (error !== undefined || !response.ok) throw krovaErrorFrom(response, error);
      if (data === undefined)
        throw krovaErrorFrom(response, { error: "Cube SSH-info response was empty." });
      return data;
    },

    /**
     * Restore a Cube's disk from one of its {@link Snapshot}s (asynchronous —
     * the restore is enqueued). The Cube's current disk is replaced. The Cube
     * moves to `stopping` at once, so a retry without an `idempotencyKey` is
     * refused with `422` once the first request was accepted.
     *
     * @param opts Optional `idempotencyKey` (max 255 chars, scoped per space).
     */
    restore: async (
      spaceId: string,
      cubeId: string,
      snapshotId: string,
      opts?: { idempotencyKey?: string },
    ): Promise<CubeActionResult> => {
      const { data, error, response } = await this.raw.POST(
        "/spaces/{spaceId}/cubes/{cubeId}/restore",
        {
          params: {
            path: { spaceId, cubeId },
            ...idempotencyParams(opts),
          },
          body: { snapshotId },
        },
      );
      if (error !== undefined || !response.ok) throw krovaErrorFrom(response, error);
      if (data === undefined)
        throw krovaErrorFrom(response, { error: "Restore Cube response was empty." });
      return data;
    },
  };

  /**
   * Resolve the {@link Space} this API key is scoped to — so you don't have to
   * hardcode a `spaceId`. Handy right after constructing the client:
   *
   * @example
   * ```ts
   * const space = await krova.getSpace();
   * const cubes = await krova.cubes.list(space.id);
   * ```
   */
  async getSpace(): Promise<Space> {
    const { data, error, response } = await this.raw.GET("/space");
    if (error !== undefined || !response.ok) throw krovaErrorFrom(response, error);
    if (data === undefined) throw krovaErrorFrom(response, { error: "Space response was empty." });
    return data;
  }

  /**
   * The exec and files API of one Cube (available on krova.cloud): run commands and read and write files over HTTPS, without
   * SSH. It needs an API key with the "Run commands and access files" permission, and a running
   * Cube on a host that serves the guest gateway; OAuth tokens cannot use it. If not, each call
   * rejects with a {@link GuestUnavailableError} or a {@link KrovaError} that says so, and SSH
   * keeps working. Nothing is sent until the first call.
   */
  guest(spaceId: string, cubeId: string): CubeGuest {
    return new CubeGuest({
      // The route is in the published spec and the generated types; the cast keeps this call to one
      // place because the guest client validates the mint response itself.
      mint: () =>
        (this.raw.POST as unknown as (path: string, init: object) => Promise<{ data?: unknown; error?: unknown; response: Response }>)(
          "/spaces/{spaceId}/cubes/{cubeId}/guest-access",
          { params: { path: { spaceId, cubeId } } },
        ),
      fetch: this.#fetch,
      // The token travels to the URL the API names: the same rule as for the key.
      checkUrl: (url) => void resolveBaseUrl(url, this.#allowInsecure),
      errorFrom: krovaErrorFrom,
    });
  }

  // ---------------------------------------------------------------------------
  // Sandbox Pool
  // ---------------------------------------------------------------------------

  /**
   * The space's Sandbox Pool: vCPU and GB of disk bought for the whole space, shared by every
   * Cube with `billing: pool`. RAM is always 2 GB per vCPU. A plan gives credit and features,
   * never a pool. A key limited to one Cube is refused with a {@link CubeScopedKeyError}.
   */
  readonly pool = {
    /** The space's billing `state` (`exempt`, `no_plan`, `no_pool` or `active`) and its pool, `null` with none. Needs `billing.view`. */
    get: async (spaceId: string): Promise<PoolState> => {
      const { data, error, response } = await this.raw.GET("/spaces/{spaceId}/pool", {
        params: { path: { spaceId } },
      });
      if (error !== undefined || !response.ok) throw krovaErrorFrom(response, error);
      if (data === undefined) throw krovaErrorFrom(response, { error: "Pool response was empty." });
      return data;
    },

    /**
     * Buy the first pool or resize it, by whole vCPU and whole GB of disk. An increase is
     * charged at once for the difference prorated to the day and takes effect immediately; a
     * decrease takes effect at the end of the period and is refused (`409` `pool_in_use`)
     * while the space uses more than the new size. `{ vcpu: 0, diskGb: 0 }` cancels the pool
     * at the end of the period; nothing is deleted.
     *
     * Throws a {@link BillingRefusedError} for `no_plan`, `capacity_full` or `period_ended`
     * and a {@link KrovaError} for the other refusals (`pool_in_use`, `already_processing`,
     * `changed_during_charge`; `402` when the shortfall could not be charged; `422`
     * `invalid_size`). Needs `billing.manage`.
     *
     * This call moves money. A `429` is retried, but a `503` is retried only when the call carries an `idempotencyKey` or the body a `requestId`, so a retry can never charge an increase twice. Send one of them from code that retries on its own.
     *
     * @param opts Optional `idempotencyKey` (max 255 chars, scoped per space). The body's `requestId` also makes an increase idempotent.
     */
    set: async (
      spaceId: string,
      size: SetPoolInput,
      opts?: { idempotencyKey?: string },
    ): Promise<SetPoolResult> => {
      const { data, error, response } = await this.raw.PUT("/spaces/{spaceId}/pool", {
        params: {
          path: { spaceId },
          ...idempotencyParams(opts),
        },
        body: size,
      });
      if (error !== undefined || !response.ok) throw krovaErrorFrom(response, error);
      if (data === undefined)
        throw krovaErrorFrom(response, { error: "Set pool response was empty." });
      return data;
    },

    /** The fixed pool sizes offered as a shortcut, with their monthly price, and the bounds a custom size must stay within. Needs `billing.view`. */
    menu: async (spaceId: string): Promise<PoolMenu> => {
      const { data, error, response } = await this.raw.GET("/spaces/{spaceId}/pool/menu", {
        params: { path: { spaceId } },
      });
      if (error !== undefined || !response.ok) throw krovaErrorFrom(response, error);
      if (data === undefined)
        throw krovaErrorFrom(response, { error: "Pool menu response was empty." });
      return data;
    },

    /**
     * Price a pool size without changing anything: the kind of change, the monthly price, what
     * it charges now, what applies at the end of the period and what the next renewal charges.
     * A decrease the space's usage would block is refused with the same `409` `pool_in_use`
     * as `set`. Needs `billing.view`.
     */
    preview: async (
      spaceId: string,
      size: { vcpu: number; diskGb: number },
    ): Promise<PoolPreview> => {
      const { data, error, response } = await this.raw.POST("/spaces/{spaceId}/pool/preview", {
        params: { path: { spaceId } },
        body: size,
      });
      if (error !== undefined || !response.ok) throw krovaErrorFrom(response, error);
      if (data === undefined)
        throw krovaErrorFrom(response, { error: "Pool preview response was empty." });
      return data;
    },

    /** What the space's Sandboxes use against what is bought, the Cube counts, the stopped-Cube limit and the largest single Sandbox. Needs `billing.view`. */
    usage: async (spaceId: string): Promise<PoolUsage> => {
      const { data, error, response } = await this.raw.GET("/spaces/{spaceId}/pool/usage", {
        params: { path: { spaceId } },
      });
      if (error !== undefined || !response.ok) throw krovaErrorFrom(response, error);
      if (data === undefined)
        throw krovaErrorFrom(response, { error: "Pool usage response was empty." });
      return data;
    },
  };

  // ---------------------------------------------------------------------------
  // Custom domains
  // ---------------------------------------------------------------------------

  readonly domains = {
    /**
     * Every custom domain attached to a Cube, across all pages. Returns a plain array.
     *
     * It asks for 100 domains a page and stops at the response's
     * `pagination.totalPages`. If a page fails the call throws; it never returns
     * a partial list. Use {@link KrovaClient.domains.listPage} for one page and
     * its pagination.
     */
    list: async (spaceId: string, cubeId: string): Promise<Domain[]> =>
      collectPages(
        (page, limit) => this.domains.listPage(spaceId, cubeId, { page, limit }),
        (body) => body.domains,
      ),

    /**
     * List ONE page of the custom domains attached to a Cube, with pagination
     * metadata. The API returns 10 per page unless `limit` says otherwise (1 to
     * 100); pass `page` (from 1) to read another page, or use
     * {@link KrovaClient.domains.list} to get them all.
     */
    listPage: async (
      spaceId: string,
      cubeId: string,
      opts?: { page?: number; limit?: number },
    ): Promise<DomainListPage> => {
      const query = pageParams(opts);
      const { data, error, response } = await this.raw.GET(
        "/spaces/{spaceId}/cubes/{cubeId}/domains",
        {
          params: {
            path: { spaceId, cubeId },
            ...(Object.keys(query).length > 0 ? { query } : {}),
          },
        },
      );
      if (error !== undefined || !response.ok) throw krovaErrorFrom(response, error);
      if (data === undefined)
        throw krovaErrorFrom(response, { error: "List domains response was empty." });
      return { ...data, domains: data.domains ?? [] };
    },

    /**
     * Attach a custom domain to a Cube. `domain` + `port` are required.
     *
     * Returns the domain AND the DNS records you must publish for it to work —
     * so you can create them in the same run, without a second call and without
     * hard-coding record shapes. A wildcard needs three; an exact host needs one.
     *
     * ⛔ BREAKING in 0.4.0: this used to resolve to `Domain`. It now resolves to
     * `{ domain, records }`, because for a wildcard two of the three records
     * (the ownership TXT and the `_acme-challenge` delegation) were not
     * derivable from anything the SDK returned — an integration had to read
     * them out of the docs and hope they still matched the server.
     *
     * @param opts Optional `idempotencyKey` (max 255 chars, scoped per space).
     */
    create: async (
      spaceId: string,
      cubeId: string,
      body: CreateDomainInput,
      opts?: { idempotencyKey?: string },
    ): Promise<{ domain: Domain; records: DnsRecord[] }> => {
      const { data, error, response } = await this.raw.POST(
        "/spaces/{spaceId}/cubes/{cubeId}/domains",
        {
          params: {
            path: { spaceId, cubeId },
            ...idempotencyParams(opts),
          },
          body,
        },
      );
      if (error !== undefined || !response.ok) throw krovaErrorFrom(response, error);
      if (!data?.domain)
        throw krovaErrorFrom(response, { error: "Create domain response had no `domain`." });
      return { domain: data.domain, records: data.records ?? [] };
    },

    /**
     * The DNS records a domain needs, each checked against live DNS.
     *
     * Poll this after publishing them: `summary.complete` turns true only once
     * every record is `found`. Each call performs real DNS lookups and is rate
     * limited, so poll on an interval rather than in a tight loop.
     */
    records: async (
      spaceId: string,
      cubeId: string,
      mappingId: string,
    ): Promise<{
      domain: string;
      isWildcard: boolean;
      records: DnsRecordStatus[];
      summary: { found: number; total: number; complete: boolean };
      checkedAt: string;
    }> => {
      const { data, error, response } = await this.raw.GET(
        "/spaces/{spaceId}/cubes/{cubeId}/domains/{mappingId}/records",
        { params: { path: { spaceId, cubeId, mappingId } } },
      );
      if (error !== undefined || !response.ok) throw krovaErrorFrom(response, error);
      if (!data) throw krovaErrorFrom(response, { error: "Domain records response was empty." });
      return data;
    },

    /** Update a domain's per-domain proxy settings. */
    update: async (
      spaceId: string,
      cubeId: string,
      mappingId: string,
      body: UpdateDomainInput,
    ): Promise<Domain> => {
      const { data, error, response } = await this.raw.PATCH(
        "/spaces/{spaceId}/cubes/{cubeId}/domains/{mappingId}",
        { params: { path: { spaceId, cubeId, mappingId } }, body },
      );
      if (error !== undefined || !response.ok) throw krovaErrorFrom(response, error);
      if (!data?.domain)
        throw krovaErrorFrom(response, { error: "Update domain response had no `domain`." });
      return data.domain;
    },

    /** Detach a custom domain from a Cube. */
    delete: async (spaceId: string, cubeId: string, mappingId: string) => {
      const { data, error, response } = await this.raw.DELETE(
        "/spaces/{spaceId}/cubes/{cubeId}/domains/{mappingId}",
        { params: { path: { spaceId, cubeId, mappingId } } },
      );
      if (error !== undefined || !response.ok) throw krovaErrorFrom(response, error);
      return data;
    },
  };

  // ---------------------------------------------------------------------------
  // Previews
  // ---------------------------------------------------------------------------

  readonly previews = {
    /**
     * Every preview link of a Cube, newest first, across all pages. Returns a
     * plain array. A read cannot show a link.
     *
     * It asks for 100 previews a page and stops at the response's
     * `pagination.totalPages`. If a page fails the call throws; it never returns
     * a partial list. Use {@link KrovaClient.previews.listPage} for one page and
     * its pagination.
     */
    list: async (spaceId: string, cubeId: string): Promise<Preview[]> =>
      collectPages(
        (page, limit) => this.previews.listPage(spaceId, cubeId, { page, limit }),
        (body) => body.previews,
      ),

    /**
     * List ONE page of a Cube's preview links, newest first, with pagination
     * metadata. The API returns 10 per page unless `limit` says otherwise (1 to
     * 100). A read cannot show a link.
     */
    listPage: async (
      spaceId: string,
      cubeId: string,
      opts?: { page?: number; limit?: number },
    ): Promise<PreviewListPage> => {
      const query = pageParams(opts);
      const { data, error, response } = await this.raw.GET(
        "/spaces/{spaceId}/cubes/{cubeId}/previews",
        {
          params: {
            path: { spaceId, cubeId },
            ...(Object.keys(query).length > 0 ? { query } : {}),
          },
        },
      );
      if (error !== undefined || !response.ok) throw krovaErrorFrom(response, error);
      if (data === undefined)
        throw krovaErrorFrom(response, { error: "List previews response was empty." });
      return { ...data, previews: data.previews ?? [] };
    },

    /**
     * Make a private preview link to one port of a Cube. Resolves to
     * `{ preview, link }`.
     *
     * ⛔ `link` is shown ONCE, here, and never stored: anyone who holds it can open
     * the port until `preview.expiresAt` or a revoke, so share it like a password.
     * Do not open it until `preview.status` is `"ready"` (read it with
     * `previews.get`). Repeating the request with the same `idempotencyKey`
     * returns the preview with `link: null` and `linkShownOnce: true`; revoke and
     * create another if the link was lost.
     *
     * Throws a {@link KrovaError}: `403` for an abuse notice on the space owner,
     * `409` when previews are off, the Cube is being deleted or suspended, has no
     * address yet, its SSH port was changed, or a cap is reached, and `503` when
     * the preview service is not available.
     *
     * @param opts Optional `idempotencyKey` (max 255 chars, scoped per space).
     */
    create: async (
      spaceId: string,
      cubeId: string,
      body: CreatePreviewInput,
      opts?: { idempotencyKey?: string },
    ): Promise<CreatePreviewResult> => {
      const { data, error, response } = await this.raw.POST(
        "/spaces/{spaceId}/cubes/{cubeId}/previews",
        {
          params: {
            path: { spaceId, cubeId },
            ...idempotencyParams(opts),
          },
          body,
        },
      );
      if (error !== undefined || !response.ok) throw krovaErrorFrom(response, error);
      if (!data?.preview)
        throw krovaErrorFrom(response, { error: "Create preview response had no `preview`." });
      return data;
    },

    /** Get one preview. It shows the hostname and the status, never the link. */
    get: async (spaceId: string, cubeId: string, previewId: string): Promise<Preview> => {
      const { data, error, response } = await this.raw.GET(
        "/spaces/{spaceId}/cubes/{cubeId}/previews/{previewId}",
        { params: { path: { spaceId, cubeId, previewId } } },
      );
      if (error !== undefined || !response.ok) throw krovaErrorFrom(response, error);
      if (!data?.preview)
        throw krovaErrorFrom(response, { error: "Get preview response had no `preview`." });
      return data.preview;
    },

    /**
     * Revoke a preview link. The host is told first, so the returned preview can
     * read `"revoking"` for a short while before it is `"revoked"`. A repeated
     * call answers the same.
     */
    delete: async (spaceId: string, cubeId: string, previewId: string): Promise<Preview> => {
      const { data, error, response } = await this.raw.DELETE(
        "/spaces/{spaceId}/cubes/{cubeId}/previews/{previewId}",
        { params: { path: { spaceId, cubeId, previewId } } },
      );
      if (error !== undefined || !response.ok) throw krovaErrorFrom(response, error);
      if (!data?.preview)
        throw krovaErrorFrom(response, { error: "Revoke preview response had no `preview`." });
      return data.preview;
    },
  };

  // ---------------------------------------------------------------------------
  // Snapshots
  // ---------------------------------------------------------------------------

  readonly snapshots = {
    /**
     * Every snapshot of a Cube, across all pages. Returns a plain array.
     *
     * It asks for 100 snapshots a page and stops at the response's
     * `pagination.totalPages`. If a page fails the call throws; it never returns
     * a partial list. Use {@link KrovaClient.snapshots.listPage} for one page and
     * its pagination.
     */
    list: async (spaceId: string, cubeId: string): Promise<Snapshot[]> =>
      collectPages(
        (page, limit) => this.snapshots.listPage(spaceId, cubeId, { page, limit }),
        (body) => body.snapshots,
      ),

    /**
     * List ONE page of a Cube's snapshots, with pagination metadata. The API
     * returns 10 per page unless `limit` says otherwise (1 to 100).
     */
    listPage: async (
      spaceId: string,
      cubeId: string,
      opts?: { page?: number; limit?: number },
    ): Promise<SnapshotListPage> => {
      const query = pageParams(opts);
      const { data, error, response } = await this.raw.GET(
        "/spaces/{spaceId}/cubes/{cubeId}/snapshots",
        {
          params: {
            path: { spaceId, cubeId },
            ...(Object.keys(query).length > 0 ? { query } : {}),
          },
        },
      );
      if (error !== undefined || !response.ok) throw krovaErrorFrom(response, error);
      if (data === undefined)
        throw krovaErrorFrom(response, { error: "List snapshots response was empty." });
      return { ...data, snapshots: data.snapshots ?? [] };
    },

    /**
     * Create a snapshot of a Cube's disk (asynchronous — enqueued).
     *
     * @param opts Optional `idempotencyKey` (max 255 chars, scoped per space).
     */
    create: async (
      spaceId: string,
      cubeId: string,
      body?: { name?: string },
      opts?: { idempotencyKey?: string },
    ): Promise<Snapshot> => {
      const { data, error, response } = await this.raw.POST(
        "/spaces/{spaceId}/cubes/{cubeId}/snapshots",
        {
          params: {
            path: { spaceId, cubeId },
            ...idempotencyParams(opts),
          },
          body: body ?? {},
        },
      );
      if (error !== undefined || !response.ok) throw krovaErrorFrom(response, error);
      if (!data?.snapshot)
        throw krovaErrorFrom(response, { error: "Create snapshot response had no `snapshot`." });
      return data.snapshot;
    },

    /** Delete a snapshot. */
    delete: async (spaceId: string, cubeId: string, snapshotId: string) => {
      const { data, error, response } = await this.raw.DELETE(
        "/spaces/{spaceId}/cubes/{cubeId}/snapshots/{snapshotId}",
        { params: { path: { spaceId, cubeId, snapshotId } } },
      );
      if (error !== undefined || !response.ok) throw krovaErrorFrom(response, error);
      return data;
    },

    /**
     * Turn a snapshot into a template (`true`) or back into an ordinary snapshot
     * (`false`), and set its labels. Returns the updated {@link Snapshot}.
     *
     * Pass a boolean to change only the template mark, or `{ isTemplate?, labels? }`
     * to change either or both in ONE request. `labels` replaces the snapshot's
     * whole label set (`{}` clears it); when the template change is refused (the
     * snapshot is not manual or not complete) the labels of the same request are
     * not saved either. An empty object is refused before anything is sent. The
     * server answers `503` with `Retry-After` for a change that carries `labels`
     * while it is still applying the update that adds them.
     *
     * A template is a snapshot you can create Cubes from: pass its id as
     * `snapshotId` to {@link KrovaClient.cubes.create}. Retention and automatic
     * snapshot pruning never remove a template. It is listed by
     * {@link KrovaClient.templates.list}, which can filter by label.
     */
    setTemplate: async (
      spaceId: string,
      cubeId: string,
      snapshotId: string,
      change: boolean | { isTemplate?: boolean; labels?: Record<string, string> },
    ): Promise<Snapshot> => {
      const body = typeof change === "boolean" ? { isTemplate: change } : change;
      if (body.isTemplate === undefined && body.labels === undefined) {
        throw new TypeError("setTemplate needs isTemplate, labels, or both.");
      }
      const { data, error, response } = await this.raw.PATCH(
        "/spaces/{spaceId}/cubes/{cubeId}/snapshots/{snapshotId}",
        {
          params: { path: { spaceId, cubeId, snapshotId } },
          body: {
            ...(body.isTemplate !== undefined ? { isTemplate: body.isTemplate } : {}),
            ...(body.labels !== undefined ? { labels: body.labels } : {}),
          },
        },
      );
      if (error !== undefined || !response.ok) throw krovaErrorFrom(response, error);
      if (!data?.snapshot)
        throw krovaErrorFrom(response, { error: "Set template response had no `snapshot`." });
      return data.snapshot;
    },
  };

  // ---------------------------------------------------------------------------
  // Templates (snapshots that Cubes can be created from)
  // ---------------------------------------------------------------------------

  readonly templates: {
    list(spaceId: string, opts?: { labels?: Record<string, string> }): Promise<Snapshot[]>;
    listPage(
      spaceId: string,
      opts?: { labels?: Record<string, string>; page?: number; limit?: number },
    ): Promise<TemplateListPage>;
    delete: DeleteTemplate;
  } = {
    /**
     * Every template of a Space, across all pages. Returns a plain array.
     *
     * A template is tied to the Cube it was made from and is deleted with it, so
     * each one has a `sourceCubeId`. Use {@link KrovaClient.snapshots.setTemplate}
     * to make one. It asks for 100 templates a page and stops at the response's
     * `pagination.totalPages`; if a page fails the call throws and never returns a
     * partial list.
     *
     * Pass `labels` to filter: a template is returned only if it carries every
     * pair, exactly (AND, at most 10 pairs, each sent as its own
     * `label=key=value` parameter on every page). The server answers `400` for a
     * malformed filter and `503` while it is still applying the update that adds
     * snapshot labels; it never returns an unfiltered list in either case. A
     * server that does not have snapshot labels yet ignores the filter and
     * returns every template, without a `labels` field on each: check `labels` on
     * what comes back before trusting a match. Use
     * {@link KrovaClient.templates.listPage} for one page and its pagination.
     */
    list: async (spaceId: string, opts?: { labels?: Record<string, string> }): Promise<Snapshot[]> =>
      collectPages(
        (page, limit) =>
          this.templates.listPage(spaceId, {
            ...(opts?.labels ? { labels: opts.labels } : {}),
            page,
            limit,
          }),
        (body) => body.templates,
      ),

    /**
     * List ONE page of the Space's templates, with pagination metadata. The API
     * returns 10 per page unless `limit` says otherwise (1 to 100). `labels`
     * filters as in {@link KrovaClient.templates.list}.
     */
    listPage: async (
      spaceId: string,
      opts?: { labels?: Record<string, string>; page?: number; limit?: number },
    ): Promise<TemplateListPage> => {
      const label = labelTerms(opts?.labels);
      const query = { ...(label.length > 0 ? { label } : {}), ...pageParams(opts) };
      const { data, error, response } = await this.raw.GET("/spaces/{spaceId}/templates", {
        params: { path: { spaceId }, ...(Object.keys(query).length > 0 ? { query } : {}) },
      });
      if (error !== undefined || !response.ok) throw krovaErrorFrom(response, error);
      if (data === undefined)
        throw krovaErrorFrom(response, { error: "List templates response was empty." });
      // The route answers either the legacy snapshot list ({ templates, pagination })
      // or the app-platform catalogue ({ items, nextCursor }); this helper keeps the
      // snapshot shape and returns an empty list for the catalogue response.
      const body = data as { templates?: Snapshot[]; pagination?: Partial<Pagination> };
      return {
        templates: body.templates ?? [],
        ...(body.pagination ? { pagination: body.pagination } : {}),
      };
    },

    /**
     * Delete a template, permanently. There is no templates route for this: a
     * template is a snapshot of its source Cube, so this calls the snapshot
     * DELETE (`snapshots.delete`) for that Cube. Pass a template from
     * {@link KrovaClient.templates.list}, or its `sourceCubeId` and snapshot id.
     * An object that says `isTemplate: false` is refused before anything is
     * sent, so this cannot delete an ordinary snapshot by mistake.
     */
    delete: (async (
      spaceId: string,
      templateOrCubeId: string | TemplateRef,
      snapshotId?: string,
    ) => {
      let cubeId: string | undefined;
      let id: string | undefined;
      if (typeof templateOrCubeId === "string") {
        cubeId = templateOrCubeId;
        id = snapshotId;
      } else {
        if (templateOrCubeId.isTemplate === false) {
          throw new TypeError(`Snapshot ${templateOrCubeId.id} is not a template.`);
        }
        cubeId = templateOrCubeId.sourceCubeId;
        id = templateOrCubeId.id;
      }
      if (!cubeId || !id) {
        throw new TypeError(
          "templates.delete needs the template's source Cube and snapshot id: pass a template, or (spaceId, sourceCubeId, snapshotId).",
        );
      }
      return this.snapshots.delete(spaceId, cubeId, id);
    }) as DeleteTemplate,
  };

  // ---------------------------------------------------------------------------
  // TCP port mappings
  // ---------------------------------------------------------------------------

  readonly tcpMappings = {
    /**
     * Every TCP port mapping of a Cube, across all pages. Returns a plain array.
     *
     * It asks for 100 mappings a page and stops at the response's
     * `pagination.totalPages`. If a page fails the call throws; it never returns
     * a partial list. Use {@link KrovaClient.tcpMappings.listPage} for one page
     * and its pagination.
     */
    list: async (spaceId: string, cubeId: string): Promise<TcpMapping[]> =>
      collectPages(
        (page, limit) => this.tcpMappings.listPage(spaceId, cubeId, { page, limit }),
        (body) => body.tcpMappings,
      ),

    /**
     * List ONE page of a Cube's TCP port mappings, with pagination metadata. The
     * API returns 10 per page unless `limit` says otherwise (1 to 100).
     */
    listPage: async (
      spaceId: string,
      cubeId: string,
      opts?: { page?: number; limit?: number },
    ): Promise<TcpMappingListPage> => {
      const query = pageParams(opts);
      const { data, error, response } = await this.raw.GET(
        "/spaces/{spaceId}/cubes/{cubeId}/tcp-mappings",
        {
          params: {
            path: { spaceId, cubeId },
            ...(Object.keys(query).length > 0 ? { query } : {}),
          },
        },
      );
      if (error !== undefined || !response.ok) throw krovaErrorFrom(response, error);
      if (data === undefined)
        throw krovaErrorFrom(response, { error: "List TCP mappings response was empty." });
      return { ...data, tcpMappings: data.tcpMappings ?? [] };
    },

    /**
     * Create a TCP port mapping exposing a Cube port on the host. `cubePort` is
     * required; `whitelistedIps` optionally restricts who can reach it.
     *
     * ⛔ Send `whitelistedIps`, not `whitelistIps`. The published spec named
     * the field `whitelistIps` while the server has always read
     * `whitelistedIps`, so every allow-listed mapping created through this SDK
     * was silently published WORLD-OPEN, with a 201 and no error (reproduced
     * on production 2026-09-02). The server now accepts both, so an older
     * client keeps working, but `whitelistIps` is deprecated.
     *
     * **Omitting the allow-list leaves the port open to the internet.** That is
     * the documented behaviour, not an oversight — but it means a typo in the
     * field name fails OPEN, which is exactly how the original defect survived.
     *
     * `udpEnabled` optionally forwards UDP traffic on the same host port
     * alongside TCP. It is optional and the server defaults it to `true` when
     * omitted — so leave it unset to get UDP forwarding, and pass `false`
     * only to explicitly disable it.
     *
     * @param opts Optional `idempotencyKey` (max 255 chars, scoped per space).
     */
    create: async (
      spaceId: string,
      cubeId: string,
      body: CreateTcpMappingInput,
      opts?: { idempotencyKey?: string },
    ): Promise<TcpMapping> => {
      const { data, error, response } = await this.raw.POST(
        "/spaces/{spaceId}/cubes/{cubeId}/tcp-mappings",
        {
          params: {
            path: { spaceId, cubeId },
            ...idempotencyParams(opts),
          },
          body,
        },
      );
      if (error !== undefined || !response.ok) throw krovaErrorFrom(response, error);
      if (!data?.tcpMapping)
        throw krovaErrorFrom(response, {
          error: "Create TCP mapping response had no `tcpMapping`.",
        });
      return data.tcpMapping;
    },

    /** Delete a TCP port mapping. */
    delete: async (spaceId: string, cubeId: string, mappingId: string) => {
      const { data, error, response } = await this.raw.DELETE(
        "/spaces/{spaceId}/cubes/{cubeId}/tcp-mappings/{mappingId}",
        { params: { path: { spaceId, cubeId, mappingId } } },
      );
      if (error !== undefined || !response.ok) throw krovaErrorFrom(response, error);
      return data;
    },
  };

  // ---------------------------------------------------------------------------
  // Imports & backups (.cube archive import / export)
  // ---------------------------------------------------------------------------

  readonly imports = {
    /**
     * Start importing a `.cube` archive into a new Cube. Returns the multipart
     * upload target (`importId`, `uploadId`, presigned `parts`, …). Upload the
     * archive to those URLs, then call {@link imports.complete}.
     */
    create: async (
      spaceId: string,
      body: NonNullable<
        paths["/spaces/{spaceId}/cubes/imports"]["post"]["requestBody"]
      >["content"]["application/json"],
    ) => {
      const { data, error, response } = await this.raw.POST("/spaces/{spaceId}/cubes/imports", {
        params: { path: { spaceId } },
        body,
      });
      if (error !== undefined || !response.ok) throw krovaErrorFrom(response, error);
      return data;
    },

    /** Get an in-progress or completed import by id. */
    get: async (spaceId: string, importId: string) => {
      const { data, error, response } = await this.raw.GET(
        "/spaces/{spaceId}/cubes/imports/{importId}",
        { params: { path: { spaceId, importId } } },
      );
      if (error !== undefined || !response.ok) throw krovaErrorFrom(response, error);
      return data;
    },

    /**
     * Finish an import after the archive has been uploaded — provisions the
     * Cube. Pass the uploaded `parts` (partNumber + etag) and the resolved
     * `config`.
     */
    complete: async (
      spaceId: string,
      importId: string,
      body: NonNullable<
        paths["/spaces/{spaceId}/cubes/imports/{importId}/complete"]["post"]["requestBody"]
      >["content"]["application/json"],
    ) => {
      const { data, error, response } = await this.raw.POST(
        "/spaces/{spaceId}/cubes/imports/{importId}/complete",
        { params: { path: { spaceId, importId } }, body },
      );
      if (error !== undefined || !response.ok) throw krovaErrorFrom(response, error);
      return data;
    },

    /** Cancel an in-progress import. */
    cancel: async (spaceId: string, importId: string) => {
      const { data, error, response } = await this.raw.DELETE(
        "/spaces/{spaceId}/cubes/imports/{importId}",
        { params: { path: { spaceId, importId } } },
      );
      if (error !== undefined || !response.ok) throw krovaErrorFrom(response, error);
      return data;
    },
  };

  // ⛔ Every backup call reads the Backups permissions (`backup.view` to
  // read, `backup.manage` for everything else), not the Cube ones. A key whose
  // member holds only Cube permissions gets a 403 here.

  readonly backups = {
    /**
     * Every backup of the space, newest first, including copies shared into it.
     * Returns a plain array.
     *
     * It asks for 100 backups a page and stops at the response's
     * `pagination.totalPages`. If a page fails the call throws; it never returns
     * a partial list. Use {@link KrovaClient.backups.listPage} for one page and
     * its pagination.
     */
    list: async (spaceId: string): Promise<Backup[]> =>
      collectPages(
        (page, limit) => this.backups.listPage(spaceId, { page, limit }),
        (body) => body.backups,
      ),

    /**
     * List ONE page of the space's backups, newest first, with pagination
     * metadata. The API returns 10 per page unless `limit` says otherwise (1 to
     * 100).
     */
    listPage: async (
      spaceId: string,
      opts?: { page?: number; limit?: number },
    ): Promise<BackupListPage> => {
      const query = pageParams(opts);
      const { data, error, response } = await this.raw.GET("/spaces/{spaceId}/backups", {
        params: { path: { spaceId }, ...(Object.keys(query).length > 0 ? { query } : {}) },
      });
      if (error !== undefined || !response.ok) throw krovaErrorFrom(response, error);
      if (data === undefined)
        throw krovaErrorFrom(response, { error: "List backups response was empty." });
      return { ...data, backups: data.backups ?? [] };
    },

    /** Get one backup. */
    get: async (spaceId: string, backupId: string): Promise<Backup> => {
      const { data, error, response } = await this.raw.GET(
        "/spaces/{spaceId}/backups/{backupId}",
        { params: { path: { spaceId, backupId } } },
      );
      if (error !== undefined || !response.ok) throw krovaErrorFrom(response, error);
      if (!data?.backup)
        throw krovaErrorFrom(response, { error: "Get backup response had no `backup`." });
      return data.backup;
    },

    /** Get a time-limited download URL for a backup `.cube` archive. */
    download: async (spaceId: string, backupId: string) => {
      const { data, error, response } = await this.raw.GET(
        "/spaces/{spaceId}/backups/{backupId}/download",
        { params: { path: { spaceId, backupId } } },
      );
      if (error !== undefined || !response.ok) throw krovaErrorFrom(response, error);
      return data;
    },

    /**
     * Offer a copy of a backup to another space. Returns the pending
     * {@link BackupShare}.
     *
     * Nothing is copied until the destination accepts: its owner, or a member
     * there with `backup.manage`, within 48 hours. The accepted copy is the
     * destination's own and is billed to it; this space's backup and bill are
     * unchanged. Through the API a share is always a request, even when your
     * user owns both spaces.
     *
     * A refusal at this step never says anything about the destination's
     * billing or verification; those are checked when it accepts.
     *
     * @param spaceId The space that holds the backup.
     * @param backupId The backup to share.
     * @param body `{ destinationSpaceId }`.
     * @param opts Optional `idempotencyKey` (max 255 chars, scoped per space).
     */
    share: async (
      spaceId: string,
      backupId: string,
      body: { destinationSpaceId: string },
      opts?: { idempotencyKey?: string },
    ): Promise<BackupShare> => {
      const { data, error, response } = await this.raw.POST(
        "/spaces/{spaceId}/backups/{backupId}/shares",
        {
          params: {
            path: { spaceId, backupId },
            ...idempotencyParams(opts),
          },
          body,
        },
      );
      if (error !== undefined || !response.ok) throw krovaErrorFrom(response, error);
      if (!data?.share)
        throw krovaErrorFrom(response, { error: "Share backup response had no `share`." });
      return data.share;
    },
  };

  readonly backupShares = {
    /**
     * Every pending, unexpired share into (`incoming`) and out of (`outgoing`) a
     * space, across all pages. Returns plain arrays.
     *
     * Both directions advance on the same `page`/`limit` request, and the walk
     * continues until BOTH directions reach their own last page. It asks for 100
     * shares a page, deduplicates by id if offset paging shows one twice, and
     * throws if a page fails rather than returning a partial list. Use
     * {@link KrovaClient.backupShares.listPage} for one page and each direction's
     * pagination.
     */
    list: async (spaceId: string): Promise<BackupShareList> => {
      const incoming: BackupShare[] = [];
      const outgoing: BackupShare[] = [];
      const seenIncoming = new Set<string>();
      const seenOutgoing = new Set<string>();
      const add = (items: BackupShare[], target: BackupShare[], seen: Set<string>) => {
        for (const item of items) {
          if (seen.has(item.id)) continue;
          seen.add(item.id);
          target.push(item);
        }
      };
      for (let page = 1; ; page++) {
        const body = await this.backupShares.listPage(spaceId, { page, limit: LIST_ALL_PAGE_SIZE });
        add(body.incoming, incoming, seenIncoming);
        add(body.outgoing, outgoing, seenOutgoing);
        const pagination = body.pagination;
        const pages = [pagination?.incoming?.totalPages, pagination?.outgoing?.totalPages].filter(
          (n): n is number => typeof n === "number",
        );
        const lastPage = pages.length > 0 ? Math.max(...pages) : undefined;
        if (
          (body.incoming.length === 0 && body.outgoing.length === 0) ||
          lastPage === undefined ||
          page >= lastPage
        ) {
          return { incoming, outgoing };
        }
      }
    },

    /**
     * List ONE page of pending, unexpired shares into (`incoming`) and out of
     * (`outgoing`) a space, with each direction's own pagination. The API returns
     * 10 of each per page unless `limit` says otherwise (1 to 100); both
     * directions advance on the same `page`.
     */
    listPage: async (
      spaceId: string,
      opts?: { page?: number; limit?: number },
    ): Promise<BackupSharePage> => {
      const query = pageParams(opts);
      const { data, error, response } = await this.raw.GET("/spaces/{spaceId}/backup-shares", {
        params: { path: { spaceId }, ...(Object.keys(query).length > 0 ? { query } : {}) },
      });
      if (error !== undefined || !response.ok) throw krovaErrorFrom(response, error);
      if (data === undefined)
        throw krovaErrorFrom(response, { error: "List backup shares response was empty." });
      return {
        incoming: data.incoming ?? [],
        outgoing: data.outgoing ?? [],
        pagination: data.pagination,
      };
    },

    /**
     * Accept a share offered to this space. Returns the share and the space's
     * new copy of the backup.
     *
     * The copy is billed to this space from now, so only a key of the space's
     * owner, or of a member holding `backup.manage`, may accept. A space that
     * cannot take the copy is refused with a 422 and a `code`: `destination_unactivated`,
     * `destination_unverified`, `destination_abuse_hold`, `destination_backups_not_included`,
     * or `destination_unfunded` (no card or credit). A kept backup is billed per
     * GB-month and is not counted against the Sandbox Pool disk.
     */
    accept: async (spaceId: string, shareId: string): Promise<AcceptedBackupShare> => {
      const { data, error, response } = await this.raw.POST(
        "/spaces/{spaceId}/backup-shares/{shareId}/accept",
        { params: { path: { spaceId, shareId } } },
      );
      if (error !== undefined || !response.ok) throw krovaErrorFrom(response, error);
      if (!data?.share || !data.backup)
        throw krovaErrorFrom(response, {
          error: "Accept backup share response had no `share` or `backup`.",
        });
      return { share: data.share, backup: data.backup };
    },

    /** Decline a share offered to this space. Same permission as {@link accept}. */
    decline: async (spaceId: string, shareId: string): Promise<BackupShare> => {
      const { data, error, response } = await this.raw.POST(
        "/spaces/{spaceId}/backup-shares/{shareId}/decline",
        { params: { path: { spaceId, shareId } } },
      );
      if (error !== undefined || !response.ok) throw krovaErrorFrom(response, error);
      if (!data?.share)
        throw krovaErrorFrom(response, { error: "Decline backup share response had no `share`." });
      return data.share;
    },

    /**
     * Withdraw a pending share this space offered. Allowed for a key of the
     * space's owner, of a member holding `backup.manage`, or of the member who
     * raised the request.
     */
    cancel: async (spaceId: string, shareId: string): Promise<BackupShare> => {
      const { data, error, response } = await this.raw.POST(
        "/spaces/{spaceId}/backup-shares/{shareId}/cancel",
        { params: { path: { spaceId, shareId } } },
      );
      if (error !== undefined || !response.ok) throw krovaErrorFrom(response, error);
      if (!data?.share)
        throw krovaErrorFrom(response, { error: "Cancel backup share response had no `share`." });
      return data.share;
    },
  };

  // ---------------------------------------------------------------------------
  // Webhooks
  //
  // ⛔ The Krova Cloud API exposes no PATCH endpoint for webhooks, so this
  // group deliberately has no `update` or `rotateSecret` helper. To change a
  // webhook's URL, events, or signing secret, delete it and create a new
  // endpoint. The signing secret is returned ONCE — losing it means every
  // subsequent delivery will fail signature verification.
  // ---------------------------------------------------------------------------

  readonly webhooks = {
    /**
     * Every webhook endpoint in a Space, across all pages. Returns a plain array.
     *
     * It asks for 100 webhooks a page and stops at the response's
     * `pagination.totalPages`. If a page fails the call throws; it never returns
     * a partial list. Use {@link KrovaClient.webhooks.listPage} for one page and
     * its pagination.
     */
    list: async (spaceId: string): Promise<Webhook[]> =>
      collectPages(
        (page, limit) => this.webhooks.listPage(spaceId, { page, limit }),
        (body) => body.webhooks,
      ),

    /**
     * List ONE page of webhook endpoints in a Space, with pagination metadata.
     * The API returns 10 per page unless `limit` says otherwise (1 to 100).
     */
    listPage: async (
      spaceId: string,
      opts?: { page?: number; limit?: number },
    ): Promise<WebhookListPage> => {
      const query = pageParams(opts);
      const { data, error, response } = await this.raw.GET("/spaces/{spaceId}/webhooks", {
        params: { path: { spaceId }, ...(Object.keys(query).length > 0 ? { query } : {}) },
      });
      if (error !== undefined || !response.ok) throw krovaErrorFrom(response, error);
      if (data === undefined)
        throw krovaErrorFrom(response, { error: "List webhooks response was empty." });
      return { ...data, webhooks: data.webhooks ?? [] };
    },

    /** Get a single webhook endpoint by id. Does NOT include the signing secret. */
    get: async (spaceId: string, endpointId: string): Promise<Webhook> => {
      const { data, error, response } = await this.raw.GET(
        "/spaces/{spaceId}/webhooks/{endpointId}",
        { params: { path: { spaceId, endpointId } } },
      );
      if (error !== undefined || !response.ok) throw krovaErrorFrom(response, error);
      if (!data?.webhook)
        throw krovaErrorFrom(response, { error: "Get webhook response had no `webhook`." });
      return data.webhook;
    },

    /**
     * Create a webhook endpoint. Returns the endpoint AND its signing secret.
     *
     * ⛔ The signing secret is shown ONLY at creation. Persist it immediately;
     * you cannot retrieve it later — `webhooks.get` deliberately omits it.
     * Losing the secret means every subsequent delivery will fail signature
     * verification, and you will have to delete the endpoint and create a new
     * one. An automation that swallows this helper's return value will lose
     * the secret on the next request, so the response is checked here and
     * throws if the server omits either the webhook or the secret.
     *
     * @param spaceId Target Space id.
     * @param body Webhook spec — `{ url, events, description? }`.
     */
    create: async (spaceId: string, body: CreateWebhookInput): Promise<WebhookWithSecret> => {
      const { data, error, response } = await this.raw.POST("/spaces/{spaceId}/webhooks", {
        params: { path: { spaceId } },
        body,
      });
      if (error !== undefined || !response.ok) throw krovaErrorFrom(response, error);
      if (!data?.webhook)
        throw krovaErrorFrom(response, { error: "Create webhook response had no `webhook`." });
      if (!data.webhook.secret)
        throw krovaErrorFrom(response, {
          error:
            "Create webhook response had no `secret` — capture it NOW; it is never returned again.",
        });
      return data.webhook;
    },

    /**
     * Delete a webhook endpoint (cascades delivery history).
     *
     * Resolves on any 2xx; the response body is intentionally not parsed
     * because the server returns `{ success: true }` but the caller does not
     * need it.
     */
    delete: async (spaceId: string, endpointId: string): Promise<void> => {
      const { error, response } = await this.raw.DELETE("/spaces/{spaceId}/webhooks/{endpointId}", {
        params: { path: { spaceId, endpointId } },
      });
      if (error !== undefined || !response.ok) throw krovaErrorFrom(response, error);
    },

    /**
     * List recent deliveries for a webhook endpoint (last 30 days, max 100).
     *
     * @param spaceId Target Space id.
     * @param endpointId Webhook endpoint id.
     * @param opts Optional `limit` (1..100). Omit to let the server default to 50.
     */
    deliveries: async (
      spaceId: string,
      endpointId: string,
      opts?: { limit?: number },
    ): Promise<WebhookDelivery[]> => {
      const { data, error, response } = await this.raw.GET(
        "/spaces/{spaceId}/webhooks/{endpointId}/deliveries",
        {
          params: {
            path: { spaceId, endpointId },
            ...(opts?.limit !== undefined ? { query: { limit: opts.limit } } : {}),
          },
        },
      );
      if (error !== undefined || !response.ok) throw krovaErrorFrom(response, error);
      return data?.deliveries ?? [];
    },
  };

  // ---------------------------------------------------------------------------
  // Public catalog (no auth required by the API, but the key is harmless)
  // ---------------------------------------------------------------------------

  readonly catalog = {
    /** List regions with available capacity. */
    regions: async () => {
      const { data, error, response } = await this.raw.GET("/regions");
      if (error !== undefined || !response.ok) throw krovaErrorFrom(response, error);
      if (data === undefined)
        throw krovaErrorFrom(response, { error: "Regions response was empty." });
      return data;
    },

    /** List available OS images. */
    images: async () => {
      const { data, error, response } = await this.raw.GET("/images");
      if (error !== undefined || !response.ok) throw krovaErrorFrom(response, error);
      if (data === undefined)
        throw krovaErrorFrom(response, { error: "Images response was empty." });
      return data;
    },

    /**
     * The paid plans, the Sandbox Pool prices and bounds (`pool`), the five `monthly` Cube sizes
     * (`cubeSizes`), and the hourly `rates` and volume `tiers`, which are the prices of `legacy`
     * Cubes that exist only in spaces that already billed by the hour.
     */
    pricing: async () => {
      const { data, error, response } = await this.raw.GET("/pricing");
      if (error !== undefined || !response.ok) throw krovaErrorFrom(response, error);
      if (data === undefined)
        throw krovaErrorFrom(response, { error: "Pricing response was empty." });
      return data;
    },
  };
}
