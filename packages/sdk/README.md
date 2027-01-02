# @krovacloud/sdk

[![npm version](https://img.shields.io/npm/v/@krovacloud/sdk?color=cb3837&logo=npm)](https://www.npmjs.com/package/@krovacloud/sdk)
[![npm downloads](https://img.shields.io/npm/dm/@krovacloud/sdk?color=cb3837&logo=npm)](https://www.npmjs.com/package/@krovacloud/sdk)
[![license: MIT](https://img.shields.io/npm/l/@krovacloud/sdk?color=blue)](./LICENSE)
[![types: included](https://img.shields.io/npm/types/@krovacloud/sdk?logo=typescript)](https://www.typescriptlang.org/)

The official TypeScript SDK for the [Krova Cloud](https://krova.cloud) API — a fully typed client for provisioning and managing **Cubes** (Firecracker microVMs).

## Highlights

- **Fully typed** — request bodies, responses, and path params are generated from the Krova Cloud OpenAPI spec via [`openapi-typescript`](https://github.com/openapi-ts/openapi-typescript) + [`openapi-fetch`](https://github.com/openapi-ts/openapi-typescript/tree/main/packages/openapi-fetch).
- **Ergonomic helpers** — `client.cubes`, `pool`, `domains`, `previews`, `snapshots`, `templates`, `tcpMappings`, `imports`, `backups`, `backupShares`, `webhooks`, `catalog` and the app-platform `client.appPlatform` (`apps`, `mounts`, `volumes`, `build`, `deployments`, `env`, `spaceEnv`, `domains`, `databases`, `backups`, `templates`, `previews`, `usage`, `capacity`, `spendCap`, `usageScaling`, `schedules`, `accessTokens`, `files`) unwrap the response body and throw a typed `KrovaError` on failure.
- **Full escape hatch** — `client.raw` exposes the underlying typed client for every operation in the bundled OpenAPI spec (Domains, TCP mappings, Snapshots, Backups, Imports, Webhooks, and more).
- **Zero-config resilience** — automatic retries on `429` / `503`, honoring `Retry-After`.
- **ESM + CJS** — ships both, with bundled `.d.ts` declarations. Runtime dependencies: `openapi-fetch`, `ssh2` (the SSH entry), and `ajv` and `yaml` (the sandbox entry).

## Install

```sh
npm i @krovacloud/sdk
# or: pnpm add @krovacloud/sdk
# or: yarn add @krovacloud/sdk
```

Requires **Node.js ≥ 22** (uses the global `fetch`).

## Quickstart

```ts
import { KrovaClient, KrovaError } from "@krovacloud/sdk";

const krova = new KrovaClient({
  apiKey: process.env.KROVA_API_KEY!, // a "kro_..." token
});

// List every Cube in a Space (the API pages at 10, so this reads all the pages)
const cubes = await krova.cubes.listAll("space_123");
console.log(cubes);

// Create a Cube (sshPublicKey is required). Every account is on a paid plan, and a Cube is paid
// for from the space's Sandbox Pool (the default once you have bought one, see "Sandbox Pool and
// monthly Cubes") or at a flat monthly price: pass billing: "monthly" with one of the five sizes
// from krova.catalog.pricing(). Without a pool the create is refused with 409 `no_pool`.
const cube = await krova.cubes.create("space_123", {
  name: "web-server",
  image: "ubuntu-24.04",
  resources: { vcpu: 2, ramGb: 4, diskGb: 40 },
  sshPublicKey: "ssh-ed25519 AAAA...your-key... you@host",
});

console.log(`Created cube ${cube.id} (${cube.state})`);
console.log(`  ${cube.resources.vcpu} vCPU / ${cube.resources.ramGb} GB RAM, image ${cube.image}`);

// Everything needed to SSH in — including WHICH USER to log in as.
// Read `user`; do not derive it from `image`. It is "ubuntu" or "debian" on
// Cubes from images that ship a default user (both with passwordless sudo)
// and "root" on Cubes created before that change, so the image id cannot
// tell you. `cube.sshUser` on the Cube object carries the same value.
//
// `ssh.host` is the Cube's own stable SSH hostname — it survives migration
// to another server, falling back to the server's public IPv4 only when the
// Cube has no DNS record yet. If you pin host keys in your own known_hosts
// (as the CLI does), expect a one-time re-pin for any Cube you'd previously
// connected to by IP: the host string changes from an IP to a name, so it's
// a new known_hosts entry, not a compromised host.
const ssh = await krova.cubes.ssh("space_123", cube.id);
console.log(`ssh ${ssh.user}@${ssh.host} -p ${ssh.port}`);

// Power it off, then start it again
await krova.cubes.powerOff("space_123", cube.id);
await krova.cubes.wake("space_123", cube.id);
await krova.cubes.restart("space_123", cube.id); // cold restart
```

## Authentication

Get an API key at **[krova.cloud](https://krova.cloud)** → your Space settings. Keys are **scoped per Space**, inherit the permissions of the membership that created them, and look like `kro_...`. A key scoped to a single Cube can list that Cube and use the routes under it, call `getSpace()` (without the allowance left or the pool) and use the hosted MCP. Everything else answers `403` with `forbidden_cube_scoped_key`: creating a Cube, imports, webhooks, backups, backup shares, templates, changing a snapshot's template mark or labels, the Sandbox Pool, and the calls that move money (`promote`, `demote`, `convert`, `migrate`, `cancel`, `undoCancel`, and a `resize` of a `monthly` Cube to a bigger size). The SDK throws it as a `CubeScopedKeyError`.

By default the client sends the key as the `X-API-KEY` header (the API's security scheme). If your gateway expects a bearer token instead, pass `authScheme: "bearer"`:

```ts
const krova = new KrovaClient({ apiKey: "kro_...", authScheme: "bearer" });
```

> **Keep keys secret.** Never commit a key or embed it in a browser bundle. Load it from an environment variable or a secrets manager.

## API reference

Every public export, with its real signature and a short example.

### `new KrovaClient(options)`

```ts
new KrovaClient({
  apiKey: string,               // required — your "kro_..." token
  baseUrl?: string,             // optional; default: $KROVA_BASE_URL, else "https://krova.cloud/api/v1"
  allowInsecureBaseUrl?: boolean, // default: false — see "Configuration": http is refused except to localhost
  authScheme?: "x-api-key" | "bearer", // default: "x-api-key"
  maxRetries?: number,          // default: 2 — retries 429/503 (honors Retry-After); 0 disables. A 503 on a create, a pool change, promote, convert, migrate or resize is retried only with an idempotency key
  fetch?: typeof fetch,         // optional fetch override (proxy, tests)
});
```

Throws if `apiKey` is missing. Exposes `client.baseUrl` (the resolved base URL), `client.getSpace()`, and the resource helpers `client.cubes`, `client.pool`, `client.domains`, `client.previews`, `client.snapshots`, `client.templates`, `client.tcpMappings`, `client.imports`, `client.backups`, `client.backupShares`, `client.webhooks`, `client.catalog` (each documented in its section below), plus the raw typed client `client.raw`.

### `client.getSpace()`

Resolve the `Space` your API key is scoped to — so you don't have to hardcode a `spaceId`:

```ts
const space = await krova.getSpace(); // { id, name, tier, plan, pool, createdAt, apiKey }
const cubes = await krova.cubes.listAll(space.id);

// `tier` is null for a space with no plan once the Sandbox Pool has launched, and `pool`
// is null with none. `pool` is left out for an API key limited to one Cube.
if (space.pool) console.log(`${space.pool.vcpu} vCPU, ${space.pool.diskGb} GB of pool disk`);

// When does this key stop working? null = never. `apiKey` itself is null for an OAuth
// token, and missing on an older server, so treat missing as unknown.
const expiresAt = space.apiKey?.expiresAt;
```

### `client.cubes`

Ergonomic helpers for the Cube lifecycle. Each unwraps the response body and throws `KrovaError` on a non-2xx status.

| Method | Signature | Returns |
| --- | --- | --- |
| `list` | `(spaceId, opts?: { labels?, page?, limit? })` | ONE page of the Cube list: `{ cubes, pagination }`. The API returns 10 Cubes a page unless `limit` (1 to 100) says more, so a Space with more Cubes needs `page` or `listAll`. `labels` keeps only Cubes that have every pair exactly (at most 10 pairs; sent as repeated `label=key=value`). A bad filter throws `400`, and a `503` means Krova is still applying an update that adds labels; the list is never returned unfiltered |
| `listAll` | `(spaceId, opts?: { labels? })` | every Cube in the Space as a `Cube[]`: it asks for 100 a page and stops at `pagination.totalPages`, sends `labels` on every page, and throws if a page fails rather than return part of the list |
| `setSshPort` | `(spaceId, cubeId, cubePort)` | the API's response body. Changes the port sshd listens on inside the Cube (`PUT .../ssh-port`) |
| `create` | `(spaceId, body, opts?)` | the created `Cube` |
| `get` | `(spaceId, cubeId)` | the Cube body |
| `update` | `(spaceId, cubeId, { cubePort })` | **Deprecated**: use `setSshPort`. It never updated a Cube; it sets the in-Cube SSH port, and `patch` is the call that changes a Cube's settings |
| `setTerminationProtection` | `(spaceId, cubeId, enabled)` | the updated `Cube`. While protection is on, `delete` throws `TerminationProtectedError` (a `KrovaError` for the API's `409`) |
| `rename` | `(spaceId, cubeId, name)` | the updated `Cube`. The name is trimmed, 1 to 64 printable characters, and does not have to be unique |
| `setIdleTimeout` | `(spaceId, cubeId, minutes \| null)` | the updated `Cube`. Krova powers the Cube off after that many minutes without activity: an integer from 10 to 10080, or `null` for off. `Cube.lastActiveAt` shows the last activity Krova saw |
| `setDeleteAfter` | `(spaceId, cubeId, minutes \| null)` | the updated `Cube`. The SETTER: Krova deletes the Cube that many whole minutes from now (5 to 43200), `null` removes the deadline. It adds a deadline to a permanent Cube and can shorten one. A `NaN`, `Infinity` or fraction throws a `TypeError` before any request. A protected Cube throws `400`, and one already being deleted throws `409` |
| `extendDeleteAfter` | `(spaceId, cubeId, minutes)` | the updated `Cube`. Moves the deadline LATER, to `minutes` from now. It reads the Cube first and throws `ExtendRefusedError` (`reason` is `"no-deadline"` or `"earlier"`), sending no `PATCH`, when the Cube has no deadline or the new one is earlier. Use this as the keep-alive |
| `patch` | `(spaceId, cubeId, body: UpdateCubeInput)` | the updated `Cube`. Several fields in ONE `PATCH` (the API applies all of them or none) |
| `setSandbox` | `(spaceId, cubeId, on: boolean)` | the updated `Cube`. `true` sets a 24-hour deadline from now and turns automatic snapshots and the backup kept on delete off, so sending it again moves the deadline. `false` makes the Cube permanent: the auto-delete is removed and snapshots and the delete backup are turned back on |
| `setLabels` | `(spaceId, cubeId, labels: Record<string, string>)` | the updated `Cube`. Replaces all labels (up to 32); `{}` clears them |
| `resize` | `(spaceId, cubeId, { vcpu?, ramGb?, diskGb? }, opts?)` | enqueues a resize and returns `{ jobId, isLive, requiresRestart, previous, requested }`. `isLive` means no restart; `requiresRestart` is its inverse. Send only what changes; disk can only grow. A Sandbox must fit in the pool and the largest Sandbox; a `monthly` Cube moves between its five sizes, and a bigger size charges the price difference at once (needs `billing.manage`; `409` `capacity_full` or `cycle_ended` are refusals). `opts.idempotencyKey` makes retries safe. While a backup of the Cube is running, a resize is refused with `409` `snapshot_in_progress` and nothing changes or is charged (a size decrease of a monthly Cube is still accepted): try again in a few minutes. Making a monthly Cube smaller queues nothing: the answer has `state` `scheduled`, `jobId` null and `scheduledFor` (the end of the paid cycle, when the smaller size and price take effect). |
| `delete` | `(spaceId, cubeId, opts?)` | enqueues deletion and resolves to `{ success, cube }`. `opts.idempotencyKey` makes retries safe. A `monthly` Cube cannot be deleted (`409` `monthly_cube_no_delete`): use `cancel` |
| `cancel` / `undoCancel` | `(spaceId, cubeId, opts?: { keepBackup?, idempotencyKey? })` / `(spaceId, cubeId, opts?)` | cancel a `monthly` Cube at the end of its paid month (it is deleted then), and take that back. Resolve to `{ cancelAt, keepBackup, cube }` and `{ renewsAt, cube }` |
| `promote` / `demote` / `undoDemote` / `convert` / `migrate` | `(spaceId, cubeId, opts?)` | move a Cube between billing rails: Sandbox to monthly (charged now), monthly to Sandbox at the cycle end, clear that, legacy to Sandbox, legacy to monthly (charged now). See "Sandbox Pool and monthly Cubes" |
| `powerOff` | `(spaceId, cubeId, opts?: { force?, idempotencyKey? })` | enqueues a power-off and resolves to `{ success, cube }`. `force: true` kills the Cube's process at once instead of waiting about 30 seconds for the guest to unmount its disk, so the next start may run a filesystem check; it is refused with `409` while a power-off is already queued or running. While a backup of the Cube is running, a power-off (forced or not) is refused with `409` `snapshot_in_progress` and nothing changes: try again in a few minutes. |
| `wake` | `(spaceId, cubeId, opts?)` | enqueues a start and resolves to `{ success, cube }`; a paused Cube is refused with `409` (use `resume`). `opts.idempotencyKey` makes retries safe |
| `restart` | `(spaceId, cubeId, opts?)` | enqueues a cold restart and resolves to `{ success, jobId, cube }`. `opts.idempotencyKey` makes retries safe |
| `pause` | `(spaceId, cubeId, opts?)` | enqueues a pause with the Cube's memory and resolves to `{ success, cube }`. The Cube's CPU and RAM are freed: a paused Sandbox gives its vCPU and RAM back to the pool, and its disk plus the memory file still count against the pool; a `monthly` Cube keeps its monthly price. `state` becomes `"paused"` once the job ends (meanwhile it reads `"stopping"` with `operation` `"pausing"`; a failed pause puts it back to `"running"`). Refused with `403` in a space with no plan (`pause_free_plan`), `404` when the Cube or Space is not found, `409` unless the Cube is running (or `stopped_limit` when the space already holds the most stopped or paused Sandboxes it may), `422` over 32 GB of RAM, and a retryable `503` when the server has no room. `opts.idempotencyKey` makes retries safe |
| `resume` | `(spaceId, cubeId, opts?)` | enqueues a resume of a paused Cube and resolves to `{ success, cube }`; the Cube carries on with its processes and memory intact, and open connections reset. `409` when the Cube is not paused, a retryable `503` with `Retry-After` when the server has no room (the Cube stays paused). `opts.idempotencyKey` makes retries safe |
| `ssh` | `(spaceId, cubeId)` | the Cube's SSH connection info — `host` is its stable SSH hostname (falls back to the server's public IPv4 with no DNS record yet), plus `port`, `user`, `hostKeys` |
| `restore` | `(spaceId, cubeId, snapshotId, opts?)` | enqueues a restore — replaces the Cube's disk from a snapshot — and resolves to `{ success, cube }`. The Cube moves to `stopping` at once, so a retry needs `opts.idempotencyKey` or it is refused with `422` |

```ts
// rename and resize
await krova.cubes.rename("space_123", "cube_123", "web-1");
const job = await krova.cubes.resize("space_123", "cube_123", { ramGb: 4, diskGb: 40 });
if (job.requiresRestart) console.log("the Cube restarts to apply this");
// The Cube keeps its size until the worker applies the change; read it again to see the new one.
```

```ts
// create — sshPublicKey is required; region + userData (cloud-init) are optional.
// opts.idempotencyKey (1 to 255 chars, per-space) makes retries safe. Any other length throws a
// TypeError before the request, because the API ignores such a key and the action would run with no dedupe.
const cube = await krova.cubes.create(
  "space_123",
  {
    name: "web-server",
    image: "ubuntu-24.04",
    resources: { vcpu: 2, ramGb: 4, diskGb: 40 },
    sshPublicKey: "ssh-ed25519 AAAA... you@host",
    region: "us",                // optional — slug from catalog.regions(); omit it or use "auto" for any region with capacity
    userData: "#cloud-config\n",  // optional — cloud-init (max 16 KB)
    terminationProtection: true, // optional — refuse deletes until turned off
    idleTimeoutMinutes: 60,      // optional — power off after 60 idle minutes (10-10080; null = off)
    deleteAfter: 1440,           // optional — delete the Cube 24 hours from now (5-43200 minutes)
    labels: { team: "ml" },      // optional — up to 32 key/value labels
  },
  { idempotencyKey: "deploy-2026-07-01" },
);

// get / list
const one = await krova.cubes.get("space_123", cube.id);
const all = await krova.cubes.listAll("space_123");                                     // every Cube, every page
const page2 = await krova.cubes.list("space_123", { page: 2, limit: 50 });             // one page: { cubes, pagination }
const ml = await krova.cubes.listAll("space_123", { labels: { team: "ml" } });          // only Cubes with every label

// the port sshd listens on inside the Cube
await krova.cubes.setSshPort("space_123", cube.id, 2222);

// sandbox options — a Cube that deletes itself. A deadline is minutes from now (5-43200),
// and setting it again moves it, so this is also the keep-alive.
await krova.cubes.setDeleteAfter("space_123", cube.id, 90);
await krova.cubes.setSandbox("space_123", cube.id, false); // make the Cube permanent again
await krova.cubes.setLabels("space_123", cube.id, { team: "ml", run: "42" });

// termination protection — delete is refused until it is turned off
await krova.cubes.setTerminationProtection("space_123", cube.id, false);

// lifecycle — powerOff, wake, delete are asynchronous (enqueued)
await krova.cubes.powerOff("space_123", cube.id);
await krova.cubes.wake("space_123", cube.id);
// Pause with the memory, then pick up where it left off. A paused Sandbox gives its vCPU and RAM
// back to the pool (its disk still counts against it); follow it with get() until state is "paused",
// or use the cube.paused webhook.
await krova.cubes.pause("space_123", cube.id);
await krova.cubes.resume("space_123", cube.id);
// Cold restart: reboots against the host's current kernel, preserving the disk.
// The only way to pick up a refreshed guest kernel — a `reboot` run INSIDE the
// Cube cannot, because the kernel is supplied by the host, and it reports no
// error. Requires the Cube to be `running`; a concurrent restart 409s.
await krova.cubes.restart("space_123", cube.id);
await krova.cubes.delete("space_123", cube.id);
```

The `Cube` type is exported for your own signatures:

```ts
import type { Cube } from "@krovacloud/sdk";
// {
//   id: string; name: string;
//   state: "pending" | "booting" | "running" | "stopped" | "paused" | "stopping" | "resizing" | "error" | "deleted";
//   publicIpv4: string | null;
//   resources: { vcpu: number; ramGb: number; diskGb: number };
//   image: string;
//   billing: "pool" | "monthly" | "legacy"; // which rail pays for the Cube (see "Sandbox Pool and monthly Cubes")
//   monthlyPriceUsd: number | null;       // the flat monthly price; null unless billing is "monthly"
//   paidThrough: string | null;           // end of the paid month, also the next charge; null unless "monthly"
//   cancelAtCycleEnd: boolean;            // true after cubes.cancel, until the cycle ends or cubes.undoCancel
//   sshUser: string;                      // "ubuntu" | "debian" | "root" (see client.cubes.ssh)
//   terminationProtection: boolean;
//   terminationProtectionChangedAt: string | null;
//   terminationProtectionChangedBy: string | null;
//   idleTimeoutMinutes: number | null;    // null = idle power-off is off
//   lastActiveAt: string | null;
//   deleteAfter: number | null;           // minutes the deadline was set to; read deleteAt for the deadline
//   deleteAt: string | null;              // when Krova deletes the Cube; null = no deadline
//   deleteWhenStopped: boolean;
//   idleAction: "stop" | "delete" | "pause";
//   autoSnapshots: boolean;
//   backupOnDelete: boolean;
//   labels: Record<string, string>;
//   sandbox: boolean;                     // true when the Cube will delete itself in any of those ways
//   serverDomain?: string | null;         // the current physical host; changes when the Cube moves
//   operation: "creating" | "starting" | "stopping" | "resizing" | "moving" | "deleting" | "pausing" | "resuming" | null; // what it is doing between states
//   lastError: { code: "delete_failed" | "create_failed" | "recovering" | "recovery_failed"; message: string } | null; // why it is in "error"
//   createdAt: string; updatedAt: string;
// }
```

### Paginated lists

The API returns 10 items a page by default (at most 100) for backups, backup shares, templates, snapshots, domains, TCP mappings, webhooks and previews, the same as for Cubes. Every `list()` method on these helpers still resolves to the complete array: it asks for 100 a page and walks `pagination.totalPages`, sends filters (such as `templates` labels) on every page, and throws if a page fails rather than returning part of the list. Each helper also exposes `listPage(..., opts?: { page?, limit? })` returning ONE page with its `pagination` envelope and the API's own key (`{ backups, pagination }`, `{ templates, pagination }`, and so on). `backupShares.listPage` returns `{ incoming, outgoing, pagination: { incoming, outgoing } }`, since each direction is paginated independently; `backupShares.list()` walks both directions until the longer one ends.

```ts
const page2 = await krova.snapshots.listPage("space_123", "cube_123", { page: 2, limit: 50 });
const everySnapshot = await krova.snapshots.list("space_123", "cube_123"); // all pages, plain array
```

### Sandbox Pool and monthly Cubes

A Cube is paid for in one of three ways, and `cube.billing` says which: `pool` is a Sandbox drawn from the space's Sandbox Pool (vCPU and GB of disk bought for the whole space, RAM fixed at 2 GB per vCPU, no price of its own), `monthly` is a Cube with a flat monthly price, and `legacy` is the per-second hourly Cube that only spaces already billing by the hour still have. A plan gives credit and features, never a pool. This is not the `sandbox` field, which means the Cube deletes itself.

⛔ BREAKING in 0.9.0: the API no longer sends `costPerHour` on a Cube or `maxConcurrentCubes` on a plan, so the `Cube` type no longer has `costPerHour` and `PricingPlan.limits` no longer has `maxConcurrentCubes`. `Space.tier` is `string | null`: it is `null` for a space with no plan. `Cube` always has `billing`, `monthlyPriceUsd`, `paidThrough` and `cancelAtCycleEnd`. A plan sets no limit on how many Cubes run and no Cube size of its own: a Sandbox is limited by the pool (at most 16 vCPU, 32 GB RAM and 60 GB disk), `PricingPlan.limits.maxVcpus` and `maxRamMb` are the platform ceiling, the same on every plan. `maxDiskGb` is the per-Cube default disk (`100` GB) on every plan; a per-space override can raise one Cube up to the `500` GB per-workspace maximum and never above it, and Support does not exceed 500 GB.

```ts
// Create a Sandbox, or a monthly Cube at one of the five sizes in pricing.cubeSizes.
await krova.cubes.create(spaceId, { name: "ci", image: "ubuntu-24.04", sshPublicKey, resources: { vcpu: 2, ramGb: 4, diskGb: 40 }, billing: "pool" });

// The pool: read it, price a size, buy or resize it, see what is used. Needs billing.view (set needs billing.manage).
const { state, pool } = await krova.pool.get(spaceId);   // state: "exempt" | "no_plan" | "no_pool" | "active"; pool is null with none
const menu = await krova.pool.menu(spaceId);             // the fixed sizes with their price, and the bounds of a custom size
const preview = await krova.pool.preview(spaceId, { vcpu: 4, diskGb: 80 }); // chargeNowUsd, nextRenewalUsd, ... changes nothing
const result = await krova.pool.set(spaceId, { vcpu: 4, diskGb: 80 }, { idempotencyKey: "pool-1" }); // MOVES MONEY
await krova.pool.set(spaceId, { vcpu: 0, diskGb: 0 });   // cancels the pool at the end of the period; nothing is deleted
const usage = await krova.pool.usage(spaceId);           // used against bought, the Cube counts and the stopped-Cube limit

// A monthly Cube cannot be deleted: cancel it, and it is deleted when its paid month ends.
await krova.cubes.cancel(spaceId, cubeId, { keepBackup: true }); // { cancelAt, keepBackup, cube }
await krova.cubes.undoCancel(spaceId, cubeId);                   // { renewsAt, cube }

// Move a Cube between the three rails. Each needs cube.manage and billing.manage.
await krova.cubes.promote(spaceId, cubeId);   // Sandbox to monthly: the full monthly price is charged now
await krova.cubes.demote(spaceId, cubeId);    // monthly to Sandbox when the paid month ends, no refund
await krova.cubes.undoDemote(spaceId, cubeId);
await krova.cubes.convert(spaceId, cubeId);   // legacy to Sandbox: one last hourly charge
await krova.cubes.migrate(spaceId, cubeId);   // legacy to monthly at its exact size, charged now
```

A refusal of the billing rails is a `409` whose flat body carries a `code`, and the SDK throws it as a `BillingRefusedError` (a `KrovaError`): `err.code` is one of `BILLING_REFUSAL_CODES` (`no_plan`, `no_pool`, `pool_full`, `capacity_full`, `stopped_limit`, `insufficient_funds`, `period_ended`, `cycle_ended`, `cancel_pending`, `cube_in_error`) and `err.details` holds the fields beside it (for `pool_full`, the short resource and what adding it costs). A key limited to one Cube gets a `CubeScopedKeyError` (`403` `forbidden_cube_scoped_key`) on the pool, billing and space routes. The other refusals (`pool_in_use`, `already_cancelled`, `monthly_cube_no_delete`, the conversion codes) are plain `KrovaError`s with the code on `err.code`. `krova.raw` shows the same bodies as the OpenAPI schemas.

```ts
import { BillingRefusedError } from "@krovacloud/sdk";

try {
  await krova.cubes.create(spaceId, { /* ... */ billing: "pool" });
} catch (err) {
  if (err instanceof BillingRefusedError && err.code === "pool_full") {
    console.error(err.message, err.details); // says which resource is short and the price of adding it
  } else throw err;
}
```

### `client.catalog`

Public catalog endpoints (no auth required by the API; the client sends your key harmlessly).

```ts
const regions = await krova.catalog.regions(); // regions with available capacity
const images = await krova.catalog.images();   // available OS images
const pricing = await krova.catalog.pricing(); // the paid plans, pool (Sandbox Pool rates, bounds and menu), cubeSizes (the five monthly sizes), and the hourly rates + volume tiers of legacy Cubes
```

### App platform (`client.appPlatform`)

Spaces with `productMode: "app_platform"` expose apps, deployments, projects and the workspace Cube under `/spaces/{spaceId}`. `client.appPlatform` (plus the `client.apps`, `client.deployments` and `client.projects` shortcuts) wraps those routes with the same error and retry behavior as the rest of the SDK.

```ts
const space = await krova.getSpace();
const apps = await krova.apps.list(space.id);          // walks nextCursor; listPage returns one page
const app = await krova.apps.create(space.id, {
  name: "web",
  source: { type: "image", image: "nginx:1.27" },
});
await krova.appPlatform.env.write(space.id, app.id, { set: { NODE_ENV: "production" } });
const queued = await krova.deployments.create(space.id, app.id, { message: "first deploy" });
const deployment = await krova.deployments.get(space.id, queued.deploymentId);
const logs = await krova.deployments.logs(space.id, queued.deploymentId, { tail: 100 });
const runtime = await krova.apps.logs(space.id, app.id, { tail: 200, since: "1h", service: "web" });
const ports = await krova.apps.ports(space.id, app.id);

// Projects group apps and databases.
const project = await krova.projects.create(space.id, { name: "Shop" });
await krova.projects.apps(space.id, project.id);

// Workspace Cube controls: read-only capacity, spend cap and the usage-based scaling switch.
const capacity = await krova.appPlatform.capacity.get(space.id);
const cap = await krova.appPlatform.spendCap.get(space.id);
await krova.appPlatform.usageScaling.set(space.id, { enabled: true, spendCapUsd: 25 });
```

- `apps`: `list/listPage/create/get/update/delete/start/stop/restart/rollback/usage/ports/logs`. `delete` takes the app name as the typed confirmation; `stop` and `rollback` require `{ confirm: true }`. `apps.logs` reads the structured runtime log page (`tail`, `afterLine`, `beforeLine`, `maxChars`, `since`, `until`, `service`); `apps.update` takes a partial spec plus the current `revision`.
- `mounts`: `list/create/update/delete` (volumes, bind directories and inline files; `delete` requires `{ confirm: true }`); `volumes.list` returns the named volumes with their backup pointers; `build.estimate` returns the build-memory estimate and `build.purgeCache` cleans the saved build cache (`{ purged: false }` when there is none).
- `deployments`: `list/listPage/listForApp/listForAppPage/create/get/cancel/logs/buildLogs`. Deployment objects carry the detail fields (`steps`, `currentStep`, `failedStep`, `timings.durationMs`, `trigger`, `actor`, `sourceDetail`, `release`, `verify*`, `error*`). `buildLogs` reads the numbered build log page (`tail`, `afterLine`).
- `env`: `list/write/set/unset/import/export` (merge-only; values are never returned by reads). Keys carry `scope` (`runtime`/`build`/`both`) and `secret`, reads report `redeployRequired`, and writes accept `secret`, `scope`, `secretFlags` and `scopeFlags`. `env.export(spaceId, appId, format?)` returns a names-only `dotenv` or `json` template with empty values and key metadata (`content`, `keys`). `spaceEnv`: `list/write/set/unset` manage workspace-shared variables merged under every app's own values (the app value wins; writes also take `descriptions`).
- `domains`: `list/listPage/add/delete/verify`. `databases`: `credentials/rotatePassword/enableExternalAccess/disableExternalAccess/listLinks/listLinksPage/link/unlink` (documented credentials, password rotation and external access are session/OAuth only and are refused for API keys).
- `backups`, `backupPolicies`, `backupDestinations`: app backups (create/get/list/download/log/delete/restore), retention policies (list/create/update/delete/run) and destination listing/management. `templates`: catalogue `list/get`, `deploy` (`inputs`, `databaseOnly`, `confirmRequires`), `run`, `retryRun`, `cancelRun`. `previews`: `list/create/get/delete/rotateLink/revokeLink` (`create` takes `ref`, `refType` `branch`/`tag`/`commit`/`image`/`pr`, `commitSha` for pull request previews, `env` overrides (`set`/`unset`/flags, write-only), `port`, `ttlSeconds`, `deploy`; `AppPreview` carries `commitSha`, `pullRequestNumber`, `pullRequestUrl` and `title`). `schedules`: `list/create/update/delete/run/runs`.
- App sources include the console upload flow's uploaded archive (`source: { type: "drop", archiveKey, filename, bytes, sha256, contentType? }`); responses omit `archiveKey` (`DropAppSource`).
- `usage.get` and `capacity.get/history` are read-only; `spendCap.get/set` and `usageScaling.set` are the only size controls (there is no manual resize, upgrade, downgrade or pause on the app platform).
- `accessTokens.create` mints a short-lived terminal/files token; `files` covers `roots/list/read/write/mkdir/rename/delete/download` (scoped keys only; hosted MCP never exposes them).
- The app-platform routes are in the committed OpenAPI snapshot ahead of the API deploy (listed in `openapi-pending.json`); these helpers keep typed response shapes and the same auth, error codes and retry policy.

### Domains, snapshots & TCP mappings

Typed helpers for a Cube's attached resources — each unwraps the response and throws `KrovaError` on failure.

```ts
// A wildcard is refused with 409 until the space has proved it owns the parent domain: the TXT record to
// publish is in error.body.errorMeta (recordHost, recordValue). Publish it, then call create() again.
// Custom domains — create() resolves to { domain, records } (the 0.4.0 change: before 0.4.0 it resolved to the Domain alone).
// The records are the DNS entries you must publish for the domain to work, so
// you can create them in the same run: a wildcard needs three, an exact host one.
const domains = await krova.domains.list("space_123", "cube_123");
const { domain, records } = await krova.domains.create("space_123", "cube_123", {
  domain: "app.example.com",
  port: 8080,
});
for (const r of records) console.log(`${r.type} ${r.host} → ${r.value}`);
await krova.domains.update("space_123", "cube_123", domain.id, { responseCompression: true });
await krova.domains.delete("space_123", "cube_123", domain.id);

// Snapshots + restore
// A running Cube keeps writing while its disk is read, so databases may not restore in a usable state.
// For a consistent copy, pause the Cube first and resume only once the snapshot is `complete`.
// Powering off also works, but deletes a Cube that has deleteWhenStopped on.
const snap = await krova.snapshots.create("space_123", "cube_123", { name: "nightly" });
// `domains.create`, `snapshots.create` and `tcpMappings.create` take a last argument
// `{ idempotencyKey }` (≤255 chars, per-space), like `cubes.create`: a retry with the same key
// returns the first result instead of making a second one.
const snaps = await krova.snapshots.list("space_123", "cube_123");
await krova.cubes.restore("space_123", "cube_123", snap.id); // replace the disk from a snapshot
await krova.snapshots.delete("space_123", "cube_123", snap.id);

// Templates: a snapshot you create Cubes from
await krova.snapshots.setTemplate("space_123", "cube_123", snap.id, true); // false clears it
const templates = await krova.templates.list("space_123"); // { labels: { team: "ml" } } as a second argument filters
// setTemplate also takes { isTemplate?, labels? } instead of a boolean: labels replace the snapshot's whole set
const fromTemplate = await krova.cubes.create("space_123", {
  name: "worker-2",
  snapshotId: snap.id, // instead of `image` (both throws a TypeError): the Cube takes the snapshot's image
  resources: { vcpu: 1, ramGb: 1 }, // diskGb is optional here: it defaults to the source Cube's disk, never smaller
  sshPublicKey: "ssh-ed25519 AAAA...",
});
// No templates DELETE route: this calls the snapshot DELETE of the template's source Cube.
await krova.templates.delete("space_123", templates[0]); // or (space, sourceCubeId, snapshotId)
// A template belongs to the Cube it was made from and goes when that Cube is deleted.

// TCP port mappings (expose a Cube port on the host)
const mapping = await krova.tcpMappings.create("space_123", "cube_123", {
  cubePort: 5432,
  whitelistedIps: ["203.0.113.4/32"], // omit it and the port is open to the whole internet
  label: "postgres",                  // optional
  udpEnabled: true,                   // optional; UDP is forwarded on the same host port by default
});
// `mapping.host` is where to connect — the Cube's OWN stable hostname, which
// survives migration to another server. Use it rather than the Cube's
// `serverDomain`, which is the current physical host and changes when the
// Cube moves. Null only when the Cube has no server assigned.
console.log(`psql -h ${mapping.host} -p ${mapping.hostPort}`);
await krova.tcpMappings.list("space_123", "cube_123");
await krova.tcpMappings.delete("space_123", "cube_123", mapping.id);
```

A TCP mapping forwards UDP as well as TCP on its host port unless you send `udpEnabled: false`. The allow-list, when you send one, applies to both protocols. Leave `whitelistedIps` out and the port is open to the internet.

### Previews: a private link to a Cube port

`previews.create` makes a private link to one port of a Cube. The link (hostname plus a secret token) is returned once, in this response, and Krova never stores it: anyone who holds it can open the port until `preview.expiresAt` or a revoke, so share it like a password. Open it only once `preview.status` is `"ready"`.

```ts
const { preview, link } = await krova.previews.create(
  "space_123",
  "cube_123",
  { port: 3000, ttlSeconds: 3600 }, // ttlSeconds is 60 to 604800 and defaults to 3600; mode is "view" (default) or "control", metadata only
  { idempotencyKey: "preview-web-1" }, // a replay returns link: null and linkShownOnce: true
);
console.log(link); // shown once

const ready = await krova.previews.get("space_123", "cube_123", preview.id); // status: creating, ready, revoking, revoked, expired or failed
const all = await krova.previews.list("space_123", "cube_123");              // newest first, every page, never with a link
await krova.previews.delete("space_123", "cube_123", preview.id);            // revoke; the result can read "revoking" for a short while
```

`Domain`, `Snapshot`, and `TcpMapping` are exported for your own signatures. The other response and request shapes are in the generated spec types: for example `components["schemas"]["Webhook"]` and `components["schemas"]["WebhookDelivery"]` (`WebhookWithSecret` and `CreateWebhookInput` are not exported by name).

### `domains.records` — the DNS records a domain needs

The same records `domains.create()` returns, but each one **checked against live
DNS**. Poll it after publishing them — `summary.complete` turns true only once
every record is `found`. Each call performs real DNS lookups and is rate
limited, so poll on an interval rather than in a tight loop.

```ts
const status = await krova.domains.records("space_123", "cube_123", domain.id);
// { domain, isWildcard, records: DnsRecordStatus[], summary: { found, total, complete }, checkedAt }
for (const r of status.records) console.log(`${r.host}: ${r.state}`); // found | missing | mismatch | unknown
if (status.summary.complete) console.log("all records resolve — the domain can go live");
```

Two record states are worth knowing before you alert on them: `missing` means
NOT PUBLISHED YET — the expected state before the records are created, never an
error — and `unknown` means the lookup itself could not complete, which says
nothing about your DNS. Each record also carries `mustBeGrey` and `proxyOk`:
the routing record may sit behind Cloudflare's proxy, the `_acme-challenge`
record must not — automation needs both flags, one alone would let you
orange-cloud the single record that has to stay gray.

`DnsRecord` (what `create` returns) and `DnsRecordStatus` (the checked variant,
adding `state`, `detail`, `observed`) are not exported by name. Use the generated
types when you need them in your own signatures:

```ts
import type { components } from "@krovacloud/sdk";
type DnsRecord = components["schemas"]["DnsRecord"];
type DnsRecordStatus = components["schemas"]["DnsRecordStatus"];
```

### Imports & backups

Move `.cube` archives in and out. `imports.create` returns a multipart upload target; upload the archive to the presigned parts, then call `imports.complete`.

```ts
const start = await krova.imports.create("space_123", {
  name: "restored",
  fileSizeBytes: 1_048_576,
  sshPublicKey: "ssh-ed25519 AAAA... you@host", // or sshKeyMode: "keep" to leave the image's own keys alone
});
// ...upload the archive to start.parts (presigned URLs)...
await krova.imports.complete("space_123", start.importId, { parts, config });
const status = await krova.imports.get("space_123", start.importId);

// Changed your mind before completing? Cancel the in-progress import.
await krova.imports.cancel("space_123", start.importId);

// Export: get a time-limited download URL for a backup archive
const dl = await krova.backups.download("space_123", "backup_123");
```

The download URL is valid for 15 minutes and needs no further authentication. Anyone holding it can fetch the whole disk, so treat it as a secret.

### Backups and sharing them with another space

A backup is a Cube's disk and configuration, kept after the Cube is gone. You can offer another space its own copy: nothing is copied until that space accepts, within 48 hours, and from then the copy is the destination's own and billed to it. Your backup and bill are unchanged, and deleting either copy leaves the other alone.

```ts
const backups = await krova.backups.list("space_123");
const backup = await krova.backups.get("space_123", backups[0]!.id);

// Offer a copy. Always a pending request through the API, even when your user owns both spaces.
const share = await krova.backups.share(
  "space_123",
  backup.id,
  { destinationSpaceId: "space_456" },
  { idempotencyKey: "share-nightly-2026-10-07" },
);

// In the destination space: list what is waiting, then accept or decline.
const { incoming, outgoing } = await krova.backupShares.list("space_456");
const { backup: copy } = await krova.backupShares.accept("space_456", share.id);
// copy.sharedFromBackupId === backup.id

// Or: krova.backupShares.decline("space_456", share.id)
// The source can withdraw it before then: krova.backupShares.cancel("space_123", share.id)
```

These calls need the **Backups** permissions on the key's member: View Backups to list and get, Manage Backups for everything else. Only the destination space's owner, or a member there with Manage Backups, can accept or decline. `accept` throws a `KrovaError` with status `422` when the destination cannot take the copy, with a `code`: `destination_unactivated`, `destination_unverified` (owner not verified), `destination_abuse_hold` (an open abuse notice), `destination_backups_not_included` (the plan keeps no backups) or `destination_unfunded` (no card or credit). A kept backup is billed per GB-month and is not counted against the Sandbox Pool disk.

### Webhooks

`client.webhooks` manages a space's webhook endpoints. `create` is the only call that returns the signing secret, so store it straight away. To verify deliveries, use [`@krovacloud/webhook`](https://www.npmjs.com/package/@krovacloud/webhook).

```ts
const endpoint = await krova.webhooks.create("space_123", {
  url: "https://example.com/hook",
  events: ["cube.running", "cube.stopped"],
  description: "deploy notifier", // optional
});
// endpoint.secret is returned only here: store it now

await krova.webhooks.list("space_123");
await krova.webhooks.get("space_123", endpoint.id);
await krova.webhooks.deliveries("space_123", endpoint.id, { limit: 20 }); // last 30 days
await krova.webhooks.delete("space_123", endpoint.id);
```

### `client.raw` — every endpoint

The helpers cover Cubes, the Sandbox Pool, the catalog, domains, previews, snapshots, templates, TCP mappings, imports, backups, backup shares, and webhooks. When you would rather handle the error yourself than catch an exception, use `client.raw`, the fully typed [`openapi-fetch`](https://github.com/openapi-ts/openapi-typescript/tree/main/packages/openapi-fetch) client. It returns `{ data, error, response }` and **never throws**:

```ts
const { data, error } = await krova.raw.GET("/spaces/{spaceId}/cubes/{cubeId}", {
  params: { path: { spaceId: "space_123", cubeId: "cube_123" } },
});

if (error) {
  console.error("Cube lookup failed:", error.error);
} else {
  console.log(data);
}
```

Path, method, params, and body are all type-checked against the spec. The generated `paths` and `components` types are also exported for advanced use:

```ts
import type { paths, components } from "@krovacloud/sdk";
type Domain = components["schemas"]["Domain"];
```

### `KrovaError`

Thrown by every helper on any non-2xx response. (`client.raw` never throws — it returns the error in `{ error }`.)

| Field | Type | Source |
| --- | --- | --- |
| `status` | `number` | HTTP status code |
| `message` | `string` | the API's `error` string, else `statusText` |
| `code` | `string \| undefined` | the machine-readable error code. The Krova API sends it in the JSON body, either beside the message (`{ "error": "Cube is already paused.", "code": "already_paused" }`) or nested (`{ "error": { "code", "message" } }`), and the SDK reads both. An `X-Error-Code` response header, if present, wins over the body. Many errors carry no code, so it can be `undefined`. `TerminationProtectedError.code` is `"termination_protected"` |
| `requestId` | `string \| undefined` | the `X-Request-Id` response header, when the server sends one. The Krova API does not send it today, so expect `undefined` |
| `body` | `object \| undefined` | the parsed JSON error body, only when it is the flat `{ error: string, code?: string }` shape (a nested `error` object is not carried here; read `code` and `message` instead) |
| `response` | `Response \| undefined` | the raw `Response` |

Two subclasses are thrown for refusals you are likely to branch on, and `instanceof KrovaError` still holds for both: `BillingRefusedError` for a `409` with a billing `code` (`err.code` is typed as `BillingRefusalCode`, and `err.details` holds the fields beside it; see "Sandbox Pool and monthly Cubes"), and `CubeScopedKeyError` for a `403` `forbidden_cube_scoped_key`. `TerminationProtectedError` is thrown by `cubes.delete`.

```ts
import { KrovaError } from "@krovacloud/sdk";

try {
  await krova.cubes.get("space_123", "cube_missing");
} catch (err) {
  if (err instanceof KrovaError) {
    console.error(`[${err.status}] ${err.message}`);
    // `code` comes from the response body (or an `X-Error-Code` header) and is
    // missing on errors that carry none, so test before you use it. `requestId`
    // is filled in only when the response carries `X-Request-Id`, which Krova
    // does not send today.
    if (err.code) console.error("code:", err.code);
    if (err.requestId) console.error("request id:", err.requestId);
  } else {
    throw err;
  }
}
```

### Rate limits

- Every authenticated call, reads included, counts toward 600 requests per 60 seconds per API key.
- Changes are also limited per space, to 600 per 60 seconds, and starting, stopping, pausing and resuming have no per-space limit of their own. A space that already ran hourly Cubes is instead limited to its Running Cubes limit a minute (never fewer than 10), with starts and stops counted apart from other changes.
- Setting the Sandbox Pool, promote, migrate, convert, and a monthly create or monthly resize that may charge the saved card also share a budget of 20 an hour per space.
- Creating a Cube (`cubes.create` and `imports.create`) has its own limit per space, per minute and per month, to stop abuse. Deleted Cubes count toward it, so deleting a Cube does not free a slot.
- Over a limit the API answers `429` with a `Retry-After` header.

The client automatically retries `429` and `503` up to `maxRetries` times, honoring `Retry-After`, but never waits more than 10 seconds between attempts. A `503` on a call that creates a Cube or moves money (`cubes.create`, `pool.set`, `cubes.promote`, `convert`, `migrate` and `resize`) is retried only when the call carries an `idempotencyKey` (or, for `pool.set`, a `requestId`), so a retry can never charge twice; pass a key from any code that repeats these calls itself. A `Retry-After` longer than that, such as one from a create limit that is still in force, therefore ends in a thrown `KrovaError` with `status` 429, and the header is on `err.response?.headers.get("retry-after")`.

## Run commands and move files

By default, commands and files go over the Cube's own SSH, with a private key you supply, through the Node-only `@krovacloud/sdk/ssh` entry. The main entry never loads it, so browser and edge code is unaffected.

```ts
import { KrovaClient } from "@krovacloud/sdk";
import { connectCube } from "@krovacloud/sdk/ssh";

const krova = new KrovaClient({ apiKey: process.env.KROVA_API_KEY! });
const shell = await connectCube(krova, spaceId, cubeId, {
  privateKey: process.env.CUBE_SSH_KEY!, // the private half of a key on the Cube
});

try {
  const { stdout, stderr, exitCode } = await shell.run(["ls", "-la"], { cwd: "/srv" });
  await shell.files.write("/srv/hello.txt", "hello");
  const bytes = await shell.files.read("/srv/hello.txt");
  await shell.files.upload("./build.tar.gz", "/srv/build.tar.gz");
  await shell.files.download("/var/log/app.log", "./app.log");
} finally {
  await shell.close();
}
```

- `run(command, { cwd?, env?, timeoutMs?, stdin?, onStdout?, onStderr?, maxOutputBytes? })` returns `{ stdout, stderr, exitCode, signal?, connectionLost? }`. `maxOutputBytes` stops the command once stdout or stderr has carried more than that and rejects with an `SshError`. `connectionLost: true` means the connection dropped while the command ran: `exitCode` is `null` and the command may still be running on the Cube. A string runs as written in the Cube's shell. A string array has each argument quoted for you (`shellQuote` is exported), as are `cwd` and the `env` values. A timeout closes the channel and rejects with `RunTimeoutError`. `signal` is the name ssh2 reports, such as `SIGTERM`.
- The connection is verified against the Cube's host keys from `krova.cubes.ssh()`. A key that does not match, or a Cube with no keys captured yet, throws `HostKeyMismatchError`. If you keep your own pinned keys, pass them as `hostKeys`. There is no option to skip the check.
- Your key is used for the connection and never logged or stored by the SDK. An encrypted key takes `passphrase`.
- `ssh2` has an optional native addon (`cpu-features`) with an install script. The SDK works without it, so pnpm users can leave that script disabled.
- File paths are literal: `~` and `$VAR` are not expanded. `files.read` and `files.write` hold the whole file in memory; use `upload` and `download` for large files, or pass `files.read(path, { maxBytes })` to read only the first `maxBytes` bytes of a file of unknown size.
- `files.list(path)` returns the entries of a directory, sorted by name, as `{ name, kind, sizeBytes, modifiedAt, mode, permissions }` (`mode` is the permission bits as a number, `permissions` the same as octal text such as `"0644"`): `kind` is `file`, `directory`, `symlink` (reported as itself, not as its target) or `other`, and `modifiedAt` is an ISO 8601 time in UTC. `files.stat(path)` returns the same for one path and follows a symlink. `files.remove(path)` deletes a file or a symlink (the link, not its target) and refuses a directory with an `SshError`, so it never deletes a tree. A missing path or a refused read is an `SshError` that names the path.

### The exec and files API (without SSH)

**The exec and files API is available on krova.cloud.** `krova.guest(spaceId, cubeId)` needs an API key created with the **Run commands and access files** permission (`exec_access`); OAuth tokens cannot use it, and a Cube must be running on a host that serves the guest gateway. Where the permission or the Cube's host does not allow it, calls reject with `GuestUnavailableError` or a `KrovaError` that says why, and SSH works as before.

`krova.guest(spaceId, cubeId)` runs commands and moves files over HTTPS, with a short-lived token that Krova issues for one Cube. It needs no SSH key. It is a separate surface: everything above keeps using SSH.

```ts
import { GuestUnavailableError } from "@krovacloud/sdk";

const guest = krova.guest(spaceId, cubeId);
try {
  const { stdout, exitCode } = await guest.run(["ls", "-la"], { cwd: "/srv" });
  await guest.files.write("hello.txt", "hello");
  const { id } = await guest.processes.start("npm start", { cwd: "/srv/app" });
  for await (const { data } of guest.processes.output(id, { follow: true })) process.stdout.write(data);
} catch (err) {
  if (!(err instanceof GuestUnavailableError)) throw err;
  // Not enabled or not reachable for this Cube, and nothing was run: use SSH.
}
```

- `run` takes `cwd`, `env`, `stdin` (up to 1 MiB), `timeoutMs` (default 60000, at most 24 hours), `onStart`, `onStdout`, `onStderr`, `onBytes` and `keepOutputBytes`. A string runs through the user's shell; an array runs without one. A command ended by a signal has `exitCode: null`. A long command is read again from where it stopped when a token expires or the connection drops. If its status cannot be read, for example because the token cannot be renewed, `run` rejects with `GuestUnknownOutcomeError`, which carries `processId` and the output so far, and never reports success. Check that process before you run the command again, also over SSH.
- `processes`: `start`, `list`, `get`, `output`, `signal` and `remove`. A process does not depend on your connection.
- `files`: `stat`, `list`, `read`, `write` (up to 100 MiB), `mkdir`, `remove` and `move`. Paths are literal; relative ones start in the login user's home. Use SFTP for larger files.
- A `KrovaError` with code `outcome_unknown` means the operation may have happened: check before you repeat it. `run` and `processes.start` check by the process id themselves. A file transfer must finish before its token ends (at most 5 minutes), so use SFTP for large files on a slow link.
- Commands, files and processes act as the Cube's login user. A call never wakes or resumes a Cube.

### Docker on a Cube

Krova has no Docker API either. The Docker CLI reaches the Cube's engine over the Cube's own SSH with `DOCKER_HOST=ssh://...`, and `@krovacloud/sdk/docker` builds what that needs. Nothing is read or written for you.

```ts
import { dockerHost } from "@krovacloud/sdk/docker";

const host = await dockerHost(krova, spaceId, cubeId, {
  knownHostsFile: "/home/me/.config/krova/docker/known_hosts", // where you will save host.knownHosts
  identityFile: "/home/me/.ssh/id_ed25519", // optional: omit it and ssh picks a key
});
host.env;        // "DOCKER_HOST=ssh://krova-<cube id>"
host.sshConfig;  // an ssh_config entry: address, port, user, key, pinned known_hosts, strict checking
host.knownHosts; // the Cube's pinned host keys, in known_hosts format
```

Docker 29.8.2 runs the system `ssh` as `ssh -l <user> -p <port> -o ConnectTimeout=30 -T -- <host> docker system dial-stdio` and cannot pass `-i`, `-F` or `-o`, so the URL names only an alias and the ssh config entry supplies the rest, including the pinned host keys. Save `sshConfig` in a file of its own and add `Include <file>` at the top of `~/.ssh/config`; do not paste it into your own entries. A Cube with no pinned host key is refused, and every value that lands in the config text (address, user, port, key type and blob, paths, alias) is checked first, so a hostile value cannot add a line such as `ProxyCommand`. Bind mounts and paths in `docker run -v` resolve on the Cube, not on your machine. The Cube's login user must be allowed to use Docker, and `docker` must be on its non-interactive `PATH`. `buildDockerHost(info, cubeId, options)` does the same from a `CubeSshInfo` you already hold, and `defaultDockerAlias(cubeId)` gives the alias.

### Live output

`run` still returns everything once the command ends. Pass `onStdout` and `onStderr` to see each piece as it arrives; the returned result is the same as without them.

```ts
const { exitCode } = await shell.run("npm test", {
  cwd: "/srv/app",
  onStdout: (chunk) => process.stdout.write(chunk),
  onStderr: (chunk) => process.stderr.write(chunk),
});
```

A chunk is a string, decoded as UTF-8, and a character that a chunk boundary cuts in two is held back until it is whole. If a callback throws, the channel is closed and `run` rejects with that error.

`spawn` starts a command and returns its streams while it runs:

```ts
const proc = await shell.spawn(["python3", "-u", "-"], { cwd: "/srv" });
proc.stdout.on("data", (b) => process.stdout.write(b));
proc.stderr.resume(); // read both streams, or a command that writes a lot stalls
await proc.write("print('hi')\n");
proc.closeStdin();
const { exitCode, signal } = await proc.wait();
```

- `stdout` and `stderr` are Node `Readable` streams of bytes. `write(data)` and `closeStdin()` feed stdin. `wait()` resolves with `{ exitCode, signal? }` when the command has exited.
- `kill(signal = "TERM")` sends an SSH `signal` request: OpenSSH 7.9 and later delivers it to the command's process group. Only the names in the SSH protocol exist (`ABRT`, `ALRM`, `FPE`, `HUP`, `ILL`, `INT`, `QUIT`, `SEGV`, `TERM`, `USR1`, `USR2`, `KILL`, `PIPE`), and a server that ignores signal requests ignores this too. `kill` works after `closeStdin()` too, and does nothing once the command has ended.
- A spawned command lives as long as the connection. For work that must outlive it, use `shell.processes`.

### Sync a folder

`shell.files.sync(localDir, remotePath, { exclude?, delete?, pull? })` copies a local folder to the Cube and sends only the files whose content changed. The CLI's `krova sync` runs the same rules.

```ts
const first = await shell.files.sync("./my-app", "/srv/app", { exclude: ["*.log", "tmp/"] });
// { direction: "push", transferred: [...], unchanged: 0, deleted: [], skipped: [], source: "git" }
const second = await shell.files.sync("./my-app", "/srv/app", { exclude: ["*.log", "tmp/"] });
// second.transferred is [] when nothing changed

// Copy result files back into ./my-app (this sends nothing and deletes nothing):
await shell.files.sync("./my-app", "/srv/app", { pull: ["reports", "coverage/lcov.info"] });
```

- Which files: `git ls-files --cached --others --exclude-standard` run in `localDir` (tracked files, plus untracked ones that are not ignored), or a directory walk when `localDir` is not a git repository or there is no `git`. `.git` and `node_modules` are never sent, at any depth. The walk does not read `.gitignore`; use `exclude`. A symlink is skipped and listed in `skipped`, never followed. Files deleted from disk but still tracked are left out.
- What is compared: a file is sent when the Cube has no regular file at that path or its SHA-256 differs. Size and modification time are not compared, so touching a file does not resend it. A sent file gets the local permission bits (the execute bit survives); a file whose content already matches is left alone.
- `exclude` patterns: a pattern without a slash matches that name at any depth (`*.log`, `tmp`); one with a slash is anchored to the sync root (`build/out`, `/dist`, `docs/**/*.md`); a trailing slash means directories only. `*` stops at a slash, `**` does not, `?` is one character, and `!` negation is refused.
- `delete: true` removes regular files and symlinks on the Cube that are not in the local list. It never removes anything under `.git` or `node_modules`, a file an `exclude` pattern matches, or (in a git repo) a file the local ignore rules ignore, so build output made on the Cube survives. Empty directories stay. `/`, the home directory (`.`, `~`, `$HOME`, `/root`, `/home/<user>`) and the system folders (`/etc`, `/usr`, `/var` and the like) are refused as the target, before anything is sent.
- `pull` takes paths relative to `remotePath` (files or folders; no `..`, no absolute paths) and copies them to the same relative place under `localDir`. It cannot be combined with `delete`. A path that is not on the Cube rejects, and the error names it. The Cube is treated as hostile: nothing under `.git`, `node_modules`, `.husky`, `.vscode` or `.envrc` (any depth, any letter case) is ever written, a path through them is refused and files the Cube returns under them are dropped and listed in `skipped` and `skippedWhy` with a reason (a name with a colon and a Windows short name such as `GIT~1` are treated the same way); only files equal to or inside a path you asked for are kept, so a Cube whose `find` lists anything else is an error and nothing is copied; a symbolic link in the local folder is never followed; and a file is replaced only by a complete copy (a temporary file renamed into place), so a failed copy leaves the old one. Local `git` runs with `core.fsmonitor`, hooks and the other config that starts a program switched off.
- `delete` also refuses when `localDir` has no files to send, and when more than `maxDeletes` files would go (default 200, `Infinity` for no limit), before anything is sent or removed. `exclude` takes at most 64 patterns of 256 characters and is matched in linear time.
- `remotePath` is a path relative to the login directory or absolute. A path starting with `~` is refused, because it is not expanded. The Cube needs `sh`, `xargs`, `sha256sum`, `find`, `cat`, `mkdir`, `chmod` and `mv`.
- Bytes move with `cat` over exec channels, four at a time, each file written to a temporary name and renamed into place. There is no block-level delta: a changed file is sent whole.
- Errors are `SyncError`; the engine (`syncDirectory`, `listLocalFiles`, `compileExcludes`) is exported for code that has its own transport.

### Run a command on a throwaway Cube

`runJob(krova, spec, command, options)` creates a sandbox, syncs a folder to it, runs the command in that folder with its output streamed, copies result files back, and deletes the Cube, also when something fails or you abort. `krova run` calls it.

```ts
import { KrovaClient } from "@krovacloud/sdk";
import { runJob } from "@krovacloud/sdk/ssh";

const krova = new KrovaClient({ apiKey: process.env.KROVA_API_KEY! });
const result = await runJob(
  krova,
  { spaceId, image: "ubuntu-24.04", vcpu: 2, ramGb: 4, localDir: "./my-app" },
  "npm ci && npm test",
  { pull: ["reports"], onStdout: (c) => process.stdout.write(c) },
);
process.exitCode = result.exitCode ?? 1;
```

- `spec`: `spaceId`, then either `cubeId` (an existing Cube: it needs `privateKey`, and it is never deleted; a paused one is resumed, and it stays running and keeps billing after the job, because it is not paused again; a custom `RunJobClient` needs `cubes.resume` for this) or `image` or `snapshotId` for a new one, with `name`, `vcpu` (1), `ramGb` (1), `diskGb` (10), `region`, `deleteAfterMinutes` (120, 5 to 43200), `localDir` (`.`), `remotePath` (`krova-job`, where the command runs), `exclude`, `privateKey`, `passphrase`, `sshPublicKey` and `pollIntervalMs`. With no `privateKey` a key pair is made for the job: the public half goes into the new Cube and the private half stays in the process.
- `options`: `pull`, `keep` (leave a Cube you created running; its `deleteAfterMinutes` deadline still applies), `env`, `timeoutMs`, `waitTimeoutMs` (300000), `signal`, `onStdout`, `onStderr`, `onStatus`.
- The new Cube is a sandbox: Krova deletes it at the `deleteAfterMinutes` deadline even if your process dies, and it keeps no snapshots or backup.
- The result carries the command's `exitCode` (and `signal`), `stdout`, `stderr`, `sync`, `pulled`, the `cubeId`, and whether the Cube was `deleted`. A failed copy back is `pullError` and never changes `exitCode`. A failed delete is `deleteError`: the Cube is still there and still bills until its deadline. `connectionLost: true` means the connection dropped while the command ran: `exitCode` is `null` and nothing is pulled.
- Everything is checked before a Cube is made (the command, the image or snapshot, the local folder, the paths), because a Cube bills. After that, a failure or an abort rejects with a `RunJobError` that carries `cubeId`, `deleted`, `deleteError` and `aborted`, and `cause` is the original error.

### Background processes

`shell.processes` runs commands that keep running after the connection closes, and lets a client that dropped read the output again from where it stopped. Each process runs under `setsid nohup` and keeps `out`, `err`, `pid`, `exit` and `name` files in `~/.krova/proc/<id>/` on the Cube (the directory is mode 0700; the start time is the `pid` file's modification time). The Python SDK uses the same layout, so either one can read what the other started.

```ts
const { id } = await shell.processes.start("make -j4 all", { name: "build", cwd: "/srv/app" });
await shell.close(); // the build keeps running

// later, from a new connection
const shell2 = await connectCube(krova, spaceId, cubeId, { privateKey });
let offset = 0;
for await (const chunk of shell2.processes.logs(id, { follow: true, offset })) {
  process.stdout.write(chunk.text);
  offset = chunk.offset; // keep it to resume if this connection drops too
}
const { exitCode } = await shell2.processes.wait(id);
```

| Method | Returns |
| --- | --- |
| `start(command, { name?, cwd?, env?, onExit?, waitForPort? })` | `{ id, pid }`. `id` is made by the SDK (`p` and 12 hex digits). A string command is run by `sh -c`; `cwd` and `env` are quoted as for `run`. `onExit` and `waitForPort` are below |
| `waitForPort(port, { host?, timeoutMs? })` | resolves once something listens on the port inside the Cube; see "Wait until a port is up" |
| `list()` | every process on the Cube, oldest first: `{ id, name, pid, running, exitCode, startedAt, hook? }` |
| `get(id)` | one process, as in `list` |
| `logs(id, { stream?, offset?, limitBytes?, follow? })` | without `follow`, `{ text, offset }` for what is there now (`stream` is `"out"`, the default, or `"err"`). With `follow: true`, an async iterable of `{ text, offset }` that ends once the process has exited and its output is read. `offset` is a byte offset, and the one in each chunk is where to resume |
| `wait(id, { timeoutMs? })` | the final process info once it has ended. Rejects with `WaitTimeoutError` after `timeoutMs`; the process keeps running |
| `kill(id, signal = "TERM")` | `true` when a signal was sent to the process's whole group, `false` when it had already ended. Takes a name such as `TERM`, `KILL` or `HUP` |
| `remove(id)` | deletes a finished process's directory and logs. Throws `ProcessRunningError` while it runs |

- `exitCode` above 128 is a signal, as in a shell: `143` is `TERM`, `137` is `KILL`. It is `null` while the process runs, and also when it was killed from outside `processes.kill` so hard that nothing could write one (a `kill -9` over plain SSH, or a Cube restart).
- Every id must be `p` and 12 lowercase hex digits (what `start` returns), checked before anything is sent, and every argument reaches the Cube quoted with `shellQuote`. An unknown id throws `ProcessNotFoundError`. A `~/.krova/proc` or process directory that is a symbolic link is refused.
- The command runs with the Cube's own umask. It ignores `HUP`, `INT` and `QUIT` (it runs under `nohup` as a background job), so stop it with `TERM` or `KILL`. The shell that runs the command stays until the program has ended and reports the program's own status, so a program that handles `USR1` or `TERM` keeps being tracked (it is not reported as ended while it is still running or cleaning up), and one that ignores `TERM` stays running until `KILL`.
- The Cube needs `setsid` (util-linux and busybox have it) and a POSIX `sh`. A Cube restart ends its processes; their files stay until you `remove` them.

#### Exit webhook

`start(command, { onExit: { url, secret? } })` makes the process tell you when it ends. After the wrapper on the Cube has written `exit`, it sends one HTTPS `POST` of this JSON to `url` (`http://` is accepted only for `localhost` and `127.0.0.1`; no `@` in the part before the host, so no `user:pass@`, `user@` or `example.com@evil.example`; a redirect is never followed):

```json
{ "type": "process.exited", "processId": "p1a2b3c4d5e6f", "name": "build", "exitCode": 143, "signal": "TERM",
  "startedAt": "2026-12-04T10:00:00Z", "exitedAt": "2026-12-04T10:05:00Z", "cubeHostname": "my-cube" }
```

The headers are `Content-Type: application/json`, `X-Krova-Event: process.exited`, `X-Krova-Delivery: <processId>`, `User-Agent: krova-process-hook` and, when you gave a `secret`, `X-Krova-Signature: t=<unix seconds>,v1=<hex>`. That is the scheme Krova's own webhooks use, so verify it with `@krovacloud/webhook` on the raw body: `verifyKrovaWebhook({ payload: rawBody, signature: headers["x-krova-signature"], secret })`. The signature covers only the timestamp and raw body: `X-Krova-Event` and `X-Krova-Delivery` are informational and **not signed**, so do not use them for routing or deduplication. After verification, parse the raw body and use its signed `type` (`process.exited`) and `processId` fields (the `X-Krova-Delivery` header carries the same process id, but unsigned).

- `name` is `null` when the process has none. `signal` is the last of `TERM`, `KILL`, `ABRT`, `ALRM`, `FPE`, `ILL`, `PIPE`, `SEGV`, `USR1` and `USR2` that `processes.kill` was asked to send, else `null`. It says what was requested, not that it ended the process: a command that handles `USR1` and exits later on its own reports `signal: "USR1"` with its own exit code. A program that exits with 143 by itself is `exitCode: 143, signal: null`. `startedAt` and `exitedAt` are to the second.
- The wrapper on the Cube survives every one of those signals except `KILL` (it traps them), so it records the command's real exit code (128 plus the number if the signal killed it) and sends the webhook itself. A command that handles the signal keeps running, with no exit and no webhook. `KILL` ends the wrapper too, so `kill` writes exit code `137` and starts the delivery itself.
- Delivery uses `curl` (run with `-q -g`: no `~/.curlrc`, no URL globbing), else GNU `wget` (only if `wget --version` says GNU Wget; BusyBox wget is never used), else `python3`, on the Cube. `wget` and `python3` run under `timeout 12` when `timeout` exists. It logs `tool=none` and gives up if there is no usable tool. It tries up to 3 times, 1 s and then 5 s apart, with a 10 s limit each, never following a redirect, and then gives up. Each attempt is a line in `~/.krova/proc/<id>/hook.log`: `attempt=1 tool=curl status=500 at=1796400000` (`status=-` when nothing answered, `at` in epoch seconds), then `gave_up at=<epoch>` after the last failed one. With a secret, if the Cube has no `od`, `sha256sum` or `date`, nothing is sent and the log gets `attempt=1 tool=none status=- at=<epoch> reason=missing_<tool>` and `gave_up at=<epoch>`. `get` and `list` show the log as `hook: { delivered, status, attempts }` (`delivered` when the last attempt got a 2xx), only for a process started with `onExit`.
- On the Cube, `hook.url` holds the URL and `hook` the secret (both 0600, in the 0700 process directory). When delivery is over, delivered or given up, both are deleted; `hook.log` stays. The URL and the secret travel on the SSH channel's standard input, never on a command line, so `ps` never shows them. The secret is 1 to 4096 bytes of text. The signature is computed on the Cube in plain `sh` from `sha256sum` and `od`, with no key on any command line. The signature carries a timestamp that the verifier checks within 5 minutes, so the Cube's clock must be within 5 minutes of the receiver's for it to verify. The delivery script is the same text the Python SDK uses, and a process started by either SDK reads the same in the other.
- `remove` refuses (`ProcessRunningError`) while the webhook may still be on its way: the process has exited, a hook was set, `hook.log` has neither a 2xx attempt nor `gave_up`, and `exit` is under 120 seconds old, so a sender that died cannot block `remove` for good.

#### Wait until a port is up

`start(command, { waitForPort: { port, host?, timeoutMs? } })` returns only once something listens on the port inside the Cube, and `processes.waitForPort(port, { host?, timeoutMs? })` does the same for a process started elsewhere. One remote script reads `/proc/net/tcp` and `/proc/net/tcp6` for a LISTEN socket every 250 ms, so a long wait is still one SSH command and needs no extra package. `port` is 1 to 65535, `host` is an IPv4 address or `"localhost"` (default `"127.0.0.1"`; a socket bound to every address, on IPv4 or IPv6, counts, and for `127.0.0.1` so does one on `::1`), and `timeoutMs` defaults to 60000 (it must be under 2147468648, about 24 days, or it throws a `TypeError`).

It rejects with `PortWaitTimeoutError` when the time runs out (`reason: "timeout"`) or when the process ends first (`reason: "process-exited"`, with its `exitCode` and the last 4 KB of its `stderr`); the error also has `port`, `host`, `timeoutMs` and, from `start`, `processId`. The process is not killed: with `start` the error's `processId` is how you reach it.

### Other exports

The main entry also exports `DEFAULT_BASE_URL`, `CUBE_SCOPED_KEY_CODE` (`"forbidden_cube_scoped_key"`), `isBillingRefusalCode(code)`, and `krovaErrorFrom(response, body)` and `terminationProtectedFrom(...)`, which build the typed errors from a `client.raw` response. The request and result types of the helpers (`CreateCubeInput`, `ResizeCubeResult`, `PoolState` and so on) are exported by name.

`@krovacloud/sdk/ssh` also exports the classes behind a connection (`CubeShell`, `CubeFiles`, `CubeProcesses`) and, for code that does not go through `connectCube`: `connectSsh(options)` (host, user, key and pinned `hostKeys` you supply), `buildCommand`, `assertEnvName`, `assertProcessId`, `hostKeyMatches`, `hostKeyFingerprint`, `isValidHostKey`, `generateEd25519KeyPair`, `shellSyncTransport`, `writeLocalFile`, and the sync rules (`assertRemoteRoot`, `assertDeleteTarget`, `assertPullPath`, `pullBlockedSegment`, `isUnderPullPath`, `PULL_BLOCKED`, `DEFAULT_MAX_DELETES` and the `MAX_EXCLUDE_*` limits).

`@krovacloud/sdk/sandbox` also exports the pieces `sandboxUp` is built from: the spec readers (`validateSpec`, `parseSpecText`, `loadSpecFile`, `readBakedFile`, `specHash`, `hashInputs`, `canonicalJson`, `durationMs`), the secret helpers (`resolveSecrets`, `renderEnvFile`, `maskSecrets`, `assertMaskable`, `assertNoSecretsInSetup`, `assertRemoteSafeSpec`, `looksLikeSecretName`), the ownership and label helpers (`findSandboxCubes`, `isOwnedCube`, `isProtectedCube`, `isOwnedBuilder`, `ownedBuilderHash`, `sandboxOwnerId`, `builderOwnerId`, `boundLabels`, `createBody`, `publicKeyFromPrivate`, `deleteCubeWithRetry`), the errors (`SpecError`, `SecretsError`, `DockerfileError`, `SandboxUpError`, `SandboxDownError`) and the constants (label names, defaults, limits, `SPEC_SCHEMA_V1`, `SCHEMA_URL`, `SPEC_VERSION`). Their types are in the bundled declarations.

## Configuration

`baseUrl` is optional. Without it the client uses the `KROVA_BASE_URL` environment variable when set, then `https://krova.cloud/api/v1`. An empty value counts as unset, trailing slashes are removed, and a bare origin such as `https://krova.cloud` gets `/api/v1` added.

Point the client at a different base URL (self-hosted gateway, staging, a proxy):

```ts
const krova = new KrovaClient({
  apiKey: "kro_...",
  baseUrl: "https://gateway.internal/krova/api/v1",
});
```

The API key is sent with every request, so the base URL must be `https`, or `http` only to a loopback host (`localhost`, `127.0.0.1`, `::1`). Any other cleartext URL, and any value with no scheme, makes the constructor throw, whether it came from `baseUrl` or from `KROVA_BASE_URL`; the message names the scheme and host and leaves out any credentials in the URL. For a trusted private network or a local test server on another address, pass `allowInsecureBaseUrl: true`:

```ts
const krova = new KrovaClient({
  apiKey: "kro_...",
  baseUrl: "http://krova.internal:3000",
  allowInsecureBaseUrl: true, // the key travels unencrypted: only where nobody can read the traffic
});
```

## TypeScript

The package ships its own type declarations — no `@types/*` install needed. `Cube`, `Backup`, `BackupShare`, `KrovaError`, `KrovaClientOptions`, `AuthScheme`, and the generated `paths` / `components` are all exported.

## Related packages

| Package | What it is |
| --- | --- |
| [`@krovacloud/cli`](https://www.npmjs.com/package/@krovacloud/cli) | Command-line interface for Krova Cloud |
| [`@krovacloud/webhook`](https://www.npmjs.com/package/@krovacloud/webhook) | Verify and parse Krova Cloud webhook events |
| [`@krovacloud/mcp`](https://www.npmjs.com/package/@krovacloud/mcp) | Model Context Protocol server for Krova Cloud |
| [`n8n-nodes-krova`](https://www.npmjs.com/package/n8n-nodes-krova) | n8n community nodes for Krova Cloud |

## Requirements

- **Node.js ≥ 22** (global `fetch`).
- Works in any modern runtime with a WHATWG `fetch` (Deno, Bun, edge). Pass a custom `fetch` if the global isn't available.

## Contributing

See [CONTRIBUTING.md](https://github.com/krovacloud/krova-node/blob/main/CONTRIBUTING.md). Report security issues privately per [SECURITY.md](https://github.com/krovacloud/krova-node/blob/main/SECURITY.md).


## Custom domains: HTTPS to the Cube

By default the edge reaches your Cube over cleartext HTTP — visitors are on
HTTPS either way, since TLS terminates at the edge. Set `originScheme: "https"`
when the Cube terminates TLS *itself*: a control panel holding its own
certificate, or an app listening on HTTPS, answers plain HTTP with a redirect
and cannot be served over cleartext at all.

```ts
// When attaching the domain…
await krova.domains.create(spaceId, cubeId, {
  domain: "panel.example.com",
  port: 443,
  originScheme: "https",
});

// …or switch an already-attached domain over.
await krova.domains.update(spaceId, cubeId, mappingId, {
  originScheme: "https",
});
```

The dial port is derived: `https` on the default port 80 connects on 443, and a
deliberate custom port is honored exactly. The setting applies as saved, with no
check: if nothing in the Cube answers HTTPS for the domain, visitors get an
error page until you set it back to `http`.

## Custom domains: the visitor's address on the connection

The edge always passes the visitor's address in the `X-Real-IP` and
`X-Forwarded-For` headers. For software that reads it from the TCP connection
instead, set `proxyProtocol` to `"v1"` (a line of text) or `"v2"` (binary): the
edge then sends a PROXY protocol header naming the visitor at the start of every
connection to the Cube. `null` turns it off.

```ts
await krova.domains.update(spaceId, cubeId, mappingId, { proxyProtocol: "v2" });
```

The app must accept the PROXY protocol on that port before you turn it on, or
every request to the domain fails. An app accepts it per port, so every domain
mapped to the same Cube port needs the same setting: a create or update that
would mix them is rejected with a `409` whose message names the other domains.
Send `confirmMixedProxyProtocol: true` to save anyway, when the app handles both
on that port.

## Custom domains: other settings

`domains.create()` and `domains.update()` also take these optional settings, all applied at the edge. The API reference (the bundled OpenAPI spec, typed as `UpdateDomainInput`) has the exact shape of each.

- `responseCompression`: gzip and zstd on responses.
- `securityHeadersMode`: `"enforced"` (the default; the edge sets HSTS, X-Frame-Options and similar) or `"app_managed"` (your app's own headers pass through).
- `requestHeaderOverrides` and `responseHeaderOverrides`: `{ set?, remove? }` header rewrites; `null` clears them.
- `corsConfig`: a per-domain CORS policy; the edge answers preflight itself. `null` turns CORS off.
- `ipAllowList` and `ipDenyList`: visitor IPs or CIDRs; a visitor on the deny list gets a `403`.
- `basicAuthUser` and `basicAuthPassword`: HTTP Basic Auth. The password is hashed on the server and never returned; the `Domain` shows only `basicAuthEnabled`.
- `maxRequestBodyMb` and `responseHeaderTimeoutSecs`: request size and response-header limits.

```ts
await krova.domains.update(spaceId, cubeId, mappingId, {
  ipAllowList: ["203.0.113.0/24"],
  corsConfig: { allowedOrigins: ["https://app.example.com"] },
  securityHeadersMode: "app_managed",
});
```

## Sandboxes from a krova.yaml spec

`@krovacloud/sdk/sandbox` brings up one Cube from a spec file, with its environment variables, its secrets and its start-up steps in place. Node only. `sandboxUp`, `sandboxDown` and `sandboxStatus` are the functions behind `krova sandbox up|down|status` and the `sandbox_*` MCP tools, and `Sandbox.create` is the same thing as a small object.

```yaml
# krova.yaml
version: 1
name: web-test
image: ubuntu-24.04
ttl: 4h
env:
  NODE_ENV: test
secrets:
  - API_TOKEN          # the value is read from the environment variable of that name
create: npm ci
start: nohup npm start > ~/app.log 2>&1 &
ready: {port: 3000}
```

```ts
import { readFileSync } from "node:fs";
import { KrovaClient } from "@krovacloud/sdk";
import { Sandbox } from "@krovacloud/sdk/sandbox";

const krova = new KrovaClient({ apiKey });
const sbx = await Sandbox.create(krova, {
  spaceId,
  spec: "./krova.yaml", // or a plain object with the same keys
  ssh: { privateKey: readFileSync("id_ed25519") }, // its public key goes into a new Cube
  onEvent: (e) => console.error(e.phase, e.status), // progress; never holds a secret
});
console.log(sbx.cubeId, sbx.result.warnings);
await sbx.status(); // what the API says about the Cube
await sbx.down(); // delete it
```

What happens, in order:

1. **Before any API call:** the spec is checked against the v1 schema (`spec/krova-spec-v1.json`, published at `https://krova.cloud/schemas/krova-spec/v1.json`), the private key is read, and every required secret is looked up. A missing secret, a bad key or a bad spec stops here and nothing is created.
2. The Cube is found by its label `sandbox=<name>`, or created (no `userData`, an `Idempotency-Key`, deleted again if a later step fails unless `keepOnFailure`). A second call finds the same Cube and makes no new one. A stopped Cube is started and a paused one is resumed with its memory, never cold started; a resume the API refuses (`host_full`, `pool_full` and the like) fails at once and leaves the Cube paused. The label alone proves nothing, because anyone who may manage Cubes can set it by hand, so a Cube made by `sandboxUp` also carries `sandbox-id`, a value worked out (`sandboxOwnerId`, an HMAC-SHA256 keyed with your SSH private key over the Space, the name and the Cube's own id, first 32 hex digits). Because the id names the Cube, copying the two labels onto another Cube does not make it match. `sandboxUp` creates the Cube with a `sandbox-run=<uuid>` label that belongs to this call, reads it back, and only when that label is its own does it treat the Cube as made by this call (`created: true`): it then reads the Cube's labels again and replaces them with those, minus `sandbox-run`, plus `sandbox` and `sandbox-id` (so a label that another tool added in between is kept; the API has no compare-and-set, so this narrows the window and does not close it), and deletes the Cube if that fails or if the read-back after the create fails. A Cube left with `sandbox-run` and no `sandbox-id` (for example after `keepOnFailure`) is removed by `sandboxDown` with the key once it is 15 minutes old. The id is made from the key text normalized as described in `ownerKeyBytes`: for a PEM key, line endings, white space at the end of lines and blank lines around the key do not matter; a key re-encrypted with `ssh-keygen -p` has other bytes and so another id, and `sandboxDown` then leaves its Cube alone (use the original key, or `labelOnly`). A Cube that comes back with another call's `sandbox-run` was made by a run started at the same time; this call waits for it to be bound (`ownershipWaitMs`, 20 s), never deletes it and reports `created: false`. `sandboxUp` refuses a Cube without the right `sandbox-id`, or with termination protection, before it logs in or sends a secret. `sandboxDown` needs `ssh` (or `labelOnly: true`, which acts on the label alone); it re-checks the label on every Cube, never touches a protected one (for delete or `stop`), refuses when more than one Cube matches unless `allMatching` is set, and leaves a Cube whose id this key does not work out for it. The `Idempotency-Key` is made from the Space, the name, the create request (without the run label) and a 10-minute window. The API binds a key to the body of its first request, and each run's body holds its own `sandbox-run` label, so a second run in the same window is answered 422 `idempotency_key_reused`. `sandboxUp` then looks for a live Cube with the label: one Cube is adopted only if its `sandbox-id` verifies (or it is another run's Cube still being bound, which it waits for), more than one is refused, and none (the first run's Cube was deleted) means one more create under `<key>-<uuid>`. A key you pass as `idempotencyKey` is never replaced, and its 422 is raised. Pass `signal` (an `AbortSignal`) to stop a run: it closes the SSH connection and deletes the Cube this call made, unless `keepOnFailure`. `sandboxStatus` logs in only to a Cube that carries the id this key works out for it. It runs a `ready` command or URL unless you pass `runReadyCommands: false` (the CLI passes it only with `--run-ready`, because that command runs with secrets loaded and `status` has no values to mask).
3. Over SSH, with the host keys the API pins: `setup` runs once with `setupEnv` only, then `env` and the secrets are written, then `create` runs once, `start` runs on every call, and `ready` is retried until it passes or `timeouts.ready` ends. A command is a string (run by `/bin/sh -c`), a list (run with no shell) or a map of names (run in parallel). With no template cache yet, `setup` runs on the Cube itself.

A spec with a setup (a `setup` command or a file with `phase: setup`) is built once on a builder Cube, and that Cube's stopped disk is kept as a template: the next `up` with the same setup forks it with `snapshotId` and skips setup. The key is the template hash (`specHash`): a change to vCPU, RAM, region, ttl, ports, env, secrets, services or the name still hits, while a change to the image, the build disk size, the setup text, `setupEnv` or a baked file misses. A template older than 14 days is not used (`maxAgeMs`), `fresh: true` builds a new one and then deletes the older builders, and `templateCache: false` turns the cache off. The builder stays a stopped Cube and rents its disk until `sandboxPrune(krova, { spaceId, ssh, keep?, maxAgeMs?, dryRun? })` (or `krova sandbox prune`) deletes it: a template lives in its builder's disk and is deleted with it. A template is used only when its builder carries a `sandbox-builder-id` that your SSH key works out for that Cube, so a template someone else labeled with the same hash is never forked. When the cache cannot be used (an API without snapshot labels, a plan with no manual snapshots, a refusal), `up` carries on without it: setup runs on the sandbox and a warning says why. Never put a secret in setup: it would be baked into the template, and `sandboxUp` refuses a setup that holds a secret value.

`applyDockerfile(spec, text, { contextDir })` replaces a spec's image, baked files and setup with the steps of a Dockerfile subset (`FROM`, `ARG`, `ENV`, `WORKDIR`, `RUN`, `COPY`; anything else is refused with its line); `krova sandbox up --dockerfile` and the MCP tool do the same. `parseDockerfile` and `dockerfileToSetup` are exported for the pieces.

Secrets are names in the spec. Each value is read from the environment variable of the same name (or from `from: NAME`, or `from: file:<path>`) on the machine that runs the code and goes over SSH on stdin to `~/.krova/secrets.env`, mode 0600, owned by the login user. A secret is never in the create request, the labels, `userData`, an event, a log or an error; output that echoes a value is masked on a best-effort basis (also across chunk boundaries, and in its base64, base64url and URL-encoded forms, before any text is cut short), and a value shorter than 4 characters is refused. `files[].from` must stay inside the folder of the spec file that names it, also through symbolic links; `loadSpecFile` refuses a path that leaves it or a link that points to nothing, and `readBakedFile` checks again when the file is read. The caller decides which secret sources to trust: `krova sandbox up` asks first. A spec file is at most 256 KB and 5000 keys. `ajv` and `yaml` are runtime dependencies of this package, so every user of the SDK installs them. A snapshot or backup of a running sandbox contains the file. The spec format is add-only: an unknown key is an error that names it (`lenient` makes it a warning), your own keys start with `x-`, and a version newer than the reader's is refused. `spec/vectors.json` holds the shared golden vectors for the template hash (`h1-` and 32 hex digits) and for validation, which krova-python asserts too.

## License

[MIT](./LICENSE) © 2026 Krova Inc.
