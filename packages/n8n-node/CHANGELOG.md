# Changelog

All notable changes to `n8n-nodes-krova` are documented here. The format is based
on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and this project
adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## Unreleased

Every merge to `main` publishes a patch, so this entry ships in the next patch of 0.4.

### Changed

- Every paginated **List** operation (Domain, Snapshot, Backup, Backup Share, TCP Mapping, Preview, Template and Webhook) now has **Return All** (on by default) and **Limit** (default 50, at most 100, shown when Return All is off) and reads every page at 100 a time; the API now returns 10 items a page by default, so a single request would silently truncate a longer list. Backup Share reads incoming and outgoing until both directions are done. Preview **List**'s description says it is paginated instead of "at most 200".

### Fixed

- Preview **Create**'s Port description and the README list port 2826 with the ports a preview refuses (22, 2019, 2822, 2823, 2824, 2825 and 2826), matching the API.

## 0.4.1

Every merge to `main` publishes a patch, so this entry ships in the next patch of 0.4.

### Changed

- Operation and field descriptions and the README say "Sandbox" and "Sandboxes" where they said "Sandbox Cube" and "Sandbox Cubes". Resource, operation and field names are unchanged.

### Fixed

- Operation and field descriptions and the README follow the live model. Nothing says the pools are about to launch (Cube **Create** → **Billing** and the **Pool** resource did), **Power Off** and **Pause** no longer say that powering off stops billing or that a paused Cube is billed for storage only (a Sandbox Cube gives its vCPU and RAM back to the pool and its disk still counts against it; a monthly Cube keeps its monthly price), **Resize** no longer says a larger Cube costs more per hour (a bigger monthly size charges the price difference now and needs `billing.manage`), and "the Free plan" is "a space with no plan".
- The README gives the real Cube size bounds (a Sandbox Cube is at most 16 vCPU, 32 GB RAM and 60 GB disk and must fit in the pool; a monthly Cube is one of five sizes) in place of "16 vCPU / 32 GB RAM / 100 GB disk for every Space", and the real rate limits (600 changes a minute per Space, none on reads, a create limit to stop abuse) in place of a plan create limit and 600 requests a minute per API key. It says that Retry On Fail repeats a money call unless an **Idempotency Key** is set, names **stopped_limit** on a stop, and says a key limited to one Cube gets `403` on the Pool operations. It no longer says Create has no Termination Protection field (it has one).

## 0.4.0 (2026-12-19)

This release is 0.4.0.

### Added

- The Sandbox Pool and monthly Cube pricing (krovacloud/krova#995). A **Pool** resource with **Get**, **Get Menu**, **Get Usage**, **Preview Change** and **Set** (`/spaces/{spaceId}/pool`). Cube operations **Cancel Monthly** (with **Keep Backup**), **Undo Cancel**, **Promote Sandbox to Monthly**, **Demote Monthly to Sandbox**, **Undo Demote**, **Convert Legacy to Sandbox** and **Migrate Legacy to Monthly**, each with an Idempotency Key. Cube **Create** takes **Billing** (Sandbox Pool or Monthly) as an Additional Field, sent only when added. The node returns the API's own JSON, so the fields the API drops at launch (`costPerHour` on a Cube, `maxConcurrentCubes` on a plan) need no change here. Not run against the live API: the product flag is not switched on yet, so the requests are checked with n8n's own router against the OpenAPI document built from krovacloud/krova#995.

- Cube **Pause** and **Resume**, and **Pause** as an **Idle Action** (on Create and on the new Update). A pause keeps the Cube's memory, so Resume carries on where it left off.

- A **Preview** resource: **List**, **Create**, **Get** and **Delete** (revoke) for private links to a Cube port. The link is returned once on Create, so its description says to store it and treat it like a password.

- Cube operations the node lacked: **Resize**, **Update** (name, labels, idle timeout and action, sandbox, delete deadline, Delete When Stopped, automatic snapshots, backup on delete and termination protection in one PATCH; `0` turns the idle timeout and the deadline off), **Set SSH Port** and **Get SSH Info**.

- **Space → Get** (`GET /space`), **Template → List** (with a Label Filter, each pair sent as its own `label` parameter), **Snapshot → Update** (mark or clear a template, and replace its labels), **Domain → Get DNS Records**, and an **Import** resource with **Create**, **Get**, **Complete** and **Cancel**. The import operations drive the API only: the part URLs Create returns are write credentials for the import's storage, and the node uploads nothing.

- Cube **Create** takes **Snapshot ID** (create from a snapshot or template; **Image** is optional now and an empty one is not sent), **Termination Protection**, **Auto Snapshots**, **Backup On Delete** and **Idempotency Key**. TCP Mapping **Create** takes **Label**, **Whitelisted IPs** and **Idempotency Key**; the README no longer says the node has no allow-list field.

- Domain **Create** and **Update** take the domain settings the API has, each sent only when added: Security Headers Mode, Response Header Timeout, Max Request Body, Response Compression, IP Allow List and IP Deny List, Basic Auth User and Password, CORS Config, and Request and Response Header Overrides. Domain **Create** also takes an Idempotency Key.

- **Idempotency Key** (a header, sent only when added) on Cube Delete, Pause, Resume, Restart, Start, Resize and Power Off, and on Snapshot Create and Restore. Power Off also takes **Force**.

- Cube **Create** takes the sandbox options as Additional Fields, each sent only when added: **Sandbox**, **Delete After (Minutes)**, **Delete When Stopped**, **Idle Action**, **Idle Timeout (Minutes)** and **Labels**. A Create saved before they existed sends exactly what it sent then.

- Cube **Extend**: moves a Cube's delete deadline later, to a number of minutes from now (5 to 43200). It replaces the old deadline, so it is also the keep-alive. It reads the Cube first and stops, sending nothing, when the Cube has no deadline or the new deadline would be earlier. **Power Off** now says a Cube with `deleteWhenStopped` on is deleted, disk included.

- **Backup** resource: Get, Get Download Link, List and Share (with an optional Idempotency Key). **Backup Share** resource: Accept, Cancel, Decline and List. Get Download Link returns a presigned URL that works for anyone holding it for 15 minutes, so treat its output as a secret.

- Domain **Create** and **Update** take **PROXY Protocol** (Off, V1, V2) and
  **Confirm Mixed PROXY Protocol** as Additional Fields, sent only when added.
- Domain **Update** offers **Leave Unchanged** for Origin Scheme, so it can change
  only the PROXY setting. The default stays **HTTP**, so a saved Update sends
  what it sent before.

### Changed

- `region` is optional: omitting it, or passing `auto`, lets Krova choose any region with capacity.

- ⛔ Behavior change: the credential refuses a cleartext **Base URL**. A **Base URL** that is `http://` to any host except `localhost`, `127.0.0.0/8` and `::1`, or has no scheme or another scheme than `http` and `https`, now stops every request and the credential test with an error, because the API key travels in every request. The error names the scheme and host and never the credentials in the URL. The new **Allow Insecure Base URL** switch on the credential (off by default) accepts `http://` to any host, for a trusted private network or a test server, as `allowInsecureBaseUrl` does in the SDK. This matches the SDK, the CLI and the MCP server. A credential that points at such a URL needs the switch on. The credential now sets `X-API-KEY` in a function instead of the generic header block, so it can refuse the URL first; this needs a running n8n to confirm and has not been run in one.
- Domain **Basic Auth User** and **Basic Auth Password** on Create and Update are checked as a pair, as the MCP server does: a user without a password, or a password without a user, stops the node with an error before the request, because the API ignores one without the other. The user name `off` still removes Basic Auth when no password comes with it; with a password it is a user called `off`.
- An **Idempotency Key** that is empty or longer than 255 characters now stops the node with an error before the request. The API ignores such a key without an error, so before, the action ran with no dedupe. This package does not use `@krovacloud/sdk`, so the rule is repeated in `nodes/Krova/shared.ts`. A field that is added and left empty used to send an empty header; it now stops the node. A number (such as `={{ $json.orderId }}`) is sent as its text; an object, an array or a boolean stops the node.
- Cube **Create** accepts a Disk (GB) of 5 (minimum lowered from 10; steps of 5 are unchanged).
- Preview **Create**'s Port description and the README now list port 2825 with the ports a preview refuses (22, 2019, 2822, 2823, 2824 and 2825), matching the API.

### Fixed

- Bug: workflows saved before 0.3.4 changed behavior. 0.3.4 gave Cube **List** a **Return All** that is on by default, and left the node at version 1, so a saved List that stores no Return All started reading every page and returned one item per page of 100 Cubes. In a Space with more than 100 Cubes, the nodes after it then ran once per page. The node is now versioned: version 1 (every saved workflow) defaults **Return All** to off and **Limit** to 10, the API's own page size, so it makes one request and returns the first 10 Cubes as it did before. A node you add now is version 2, with Return All on and Limit 50. A version 1 node that already stored Return All or Limit keeps what it stored. To get Return All on an old node, switch it on in the node, or replace the node with a new one. Nothing else about the node changed.
- Bug: Cube **List** sent one request, and the API returns 10 Cubes a page, so for a Space with more than 10 Cubes it returned only the first 10. It has **Return All** now, on by default: it reads every page, 100 Cubes at a time, and gives one item per page, each with a `cubes` list and its `pagination` (a Space with up to 100 Cubes still gives one item). With Return All off, **Limit** (default 50, at most 100) sets how many Cubes one request returns.
- Webhook **Create**'s Events hint suggested `cube.started`, which is not an event Krova sends. It now says `cube.running, cube.stopped`.





## 0.2.14

### Changed

- Republish to clear the deprecation notice. On 2026-08-31 the npm account that
  solely owned this package was deleted, and npm's automated tooling deprecated
  **every published version** with "Package no longer supported" — the package
  was never actually abandoned. Deprecation is per-version, so this release
  restores a clean `latest`. Recovering ownership of the name itself is a
  separate, in-flight npm Support request. No code change.

## 0.2.13

### Changed

- Docs-only republish: changelog entries for 0.2.4-0.2.12 backfilled from the
  release tags. No code change.

## 0.2.12

### Changed

- Automated release (2026-08-27, PR #47): repo tooling — ESLint moved to a flat
  config (`eslint.config.mjs` replaces `.eslintrc.js`), pnpm 11 across the repo,
  typecheck gated in CI. No node behavior change.

## 0.2.11

### Changed

- Automated release (2026-08-27, PR #46): Prettier replaced with **oxfmt**; a
  formatting-only touch in `Krova.node.ts`. No behavior change.

## 0.2.10

### Changed

- Docs (2026-08-23, PR #43): the SSH Public Key field note now describes the
  per-image login user — `ubuntu` on Ubuntu images, `debian` on Debian images
  (both with passwordless `sudo`); Cubes created before August 2026 log in as
  `root`.

## 0.2.9

### Changed

- Docs (2026-08-22): the Create field notes now state that per-Cube size is
  **not** tiered — every Space gets the same 16 vCPU / 32 GB RAM / 100 GB disk
  ceiling.

## 0.2.8

### Added

- **Origin Scheme** on Domain Create and Update (2026-08-06) — reach the Cube
  over HTTPS instead of cleartext, for Cubes that terminate TLS themselves.

## 0.2.7

### Changed

- Docs (2026-08-02): corrected stale sleep/wake copy — the platform powers
  Cubes off and cold-boots them; there is no paused-VM sleep.

## 0.2.6

### Added

- **Cube → Restart** (2026-07-31) — cold-restart a running Cube against the
  host's current kernel, the only way to pick up a refreshed guest kernel.

### Removed

- The stale vendored `openapi.json` (unused by the node at runtime).

## 0.2.5

### Changed

- **Power Off replaces Sleep** (2026-07-18, clean break): the operation is now
  **Power Off** (`power-off`, hitting `/power-off`) and **Wake** is renamed
  **Start** ("start a stopped Cube (cold boot)") — matching the platform, which
  powers Cubes off rather than pausing them.

## 0.2.4

### Changed

- Automated release (2026-07-13): package homepage now points at
  `krova.cloud/developers`. No code change.

## 0.2.3

### Changed

- Docs: install instructions reference only `n8n-nodes-krova` — the pre-rename scoped alias (`@krovacloud/n8n-nodes-krova`) was removed from npm.


## 0.2.2

### Changed

- Reworded the resource-cap field descriptions to not reference internal tooling.
## 0.2.1

### Changed

- Docs: removed a physical-infrastructure reference from the README.
## 0.2.0

### Added

- New **Domain**, **Snapshot**, and **TCP Mapping** resources:
  - Domain — List / Create / Delete a Cube's custom domains.
  - Snapshot — List / Create / Delete, plus **Restore** (restore a Cube's disk
    from a snapshot).
  - TCP Mapping — List / Create / Delete a Cube's TCP port mappings.
## 0.1.7

### Changed

- The **vCPU**, **RAM (GB)**, and **Disk (GB)** fields now enforce the API's
  universal minimums and steps (vCPU ≥1, RAM ≥1 whole GB, disk ≥10 in steps of
  5) and document the per-space default caps (16 vCPU / 32 GB RAM / 100 GB disk,
  raisable for your space). No hard maximum is set client-side, so spaces
  with an admin-raised cap aren't blocked in the editor.

## 0.1.6

### Fixed

- The credential **Test** now calls the authenticated `GET /space` instead of
  the public `/regions`, so an invalid or revoked API key is correctly rejected
  (it previously reported success for any key).

## 0.1.5

### Changed

- Re-homed into the **krova-node** monorepo. The source now lives at
  `github.com/krovacloud/krova-node` — this release restores npm provenance and
  the correct repository link (the previous per-package repo was made private).

## 0.1.3 - 2026-07-02

### Security

- Hardened all space-scoped Cube routing URLs to URL-encode the `spaceId` and
  `cubeId` path parameters via `encodeURIComponent()`. n8n interpolates
  declarative routing URLs unencoded, so a value containing `?`, `#`, `/`, or
  whitespace could previously alter the request path/query (e.g. `spaceId=x?e=1`
  would inject a query string and swallow the intended `/cubes` suffix). The
  `X-API-KEY` host was never at risk — the leading `/spaces/` keeps the URL
  relative to the pinned credential base URL, so no path value can redirect the
  key to another origin — but the encoding closes path-segment injection and
  aligns with n8n's community-node convention. Added tests asserting every ID
  interpolation is encoded and that the node config never echoes the API key.

## 0.1.2 - 2026-07-02

### Changed

- Rewrote the README to community-node marketplace standard: npm/downloads/license
  badges, an in-app **Installation** flow (Settings → Community Nodes), a
  step-by-step **Credential setup** section with a field reference and where to
  get a `kro_...` key, a full **Operations** reference table listing the fields
  each Cube and Catalog operation needs, a concrete **Example workflow**, and a
  **Related packages** section linking the Krova SDK, MCP, webhook, and scoped
  n8n packages.
- Sharpened the package description and expanded `keywords` (kept the required
  `n8n-community-node-package` marketplace tag) for better npm/n8n discovery.

_No functional change to the node, credential, or their behavior._

## 0.1.1 - 2026-07-01

### Fixed

- Verified the node and credential against the corrected Krova Cloud cube
  response shape (`state`, nested `resources.{vcpu,ramGb,diskGb}`, `image`, no
  `spaceId`). The node is declarative and returns API responses raw — it does
  not read, map, or display any cube response field — so no output mapping,
  display value, or credential-test request needed changing. The Create
  request body already sends the correct nested `resources.*` fields. No
  behavioral change; this release records the audit.

## 0.1.0 - 2026-07-01

### Added

- Initial release of the Krova Cloud community node for n8n.
- **Krova Cloud API** credential — injects the `X-API-KEY` header and includes a
  connectivity test against `GET /regions`. Base URL is configurable.
- **Cube** resource with operations: List, Get, Create, Sleep, Wake, Delete
  (all scoped by Space ID). Create supports `name`, `image`, `region`, `vcpu`,
  `ramGb`, `diskGb`, `sshPublicKey`, and optional `userData`.
- **Catalog** resource with operations: Get Regions, Get Images, Get Pricing.
- Node icon and structural test suite (node:test).

