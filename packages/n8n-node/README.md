# n8n-nodes-krova

[![npm version](https://img.shields.io/npm/v/n8n-nodes-krova)](https://www.npmjs.com/package/n8n-nodes-krova)
[![npm downloads](https://img.shields.io/npm/dm/n8n-nodes-krova)](https://www.npmjs.com/package/n8n-nodes-krova)
[![license](https://img.shields.io/npm/l/n8n-nodes-krova)](./LICENSE)

Provision and manage **Krova Cloud** Cubes — and read the platform catalog — straight from your [n8n](https://n8n.io) workflows.

[Krova Cloud](https://krova.cloud) is a self-service cloud platform for running lightweight **Cubes** (Firecracker microVMs). This community node wraps the Krova Cloud REST API so you can create, power off, start, list, and delete Cubes and query regions, images, and pricing — no glue code, no HTTP Request nodes.

[Installation](#installation) · [Credential setup](#credential-setup) · [Operations](#operations) · [Example workflow](#example-workflow) · [Compatibility](#compatibility) · [Related packages](#related-packages) · [Resources](#resources)

## Installation

Install this node from within n8n — no CLI, no server restart:

1. Open **Settings → Community Nodes**.
2. Select **Install**.
3. Enter the package name **`n8n-nodes-krova`**.
4. Acknowledge the community-node risk prompt and select **Install**.

The **Krova Cloud** node appears in the node panel immediately after install. For self-hosted / manual setups, see the official [community-nodes installation guide](https://docs.n8n.io/integrations/community-nodes/installation/).

## Credential setup

Every operation authenticates with a **Krova Cloud API** credential.

1. Get an API key: sign in at **[krova.cloud](https://krova.cloud)**, open your Space, and create an API key. Keys are scoped per Space and inherit the permissions of the membership that created them. They look like `kro_...`.
2. In n8n, add a new **Krova Cloud API** credential.
3. Paste the key into **API Key** — it is sent to the API in the `X-API-KEY` header and stored encrypted by n8n.
4. Leave **Base URL** at its default `https://krova.cloud/api/v1` (override only for self-hosted or test endpoints).
5. Click **Test**. n8n calls `GET /space` (an authenticated endpoint) to confirm the key is valid and the endpoint is reachable — an invalid or revoked key fails here.

| Field | Required | Default | Notes |
| --- | --- | --- | --- |
| **API Key** | Yes | — | A `kro_...` key from your Space. Sent as the `X-API-KEY` header. |
| **Base URL** | No | `https://krova.cloud/api/v1` | Change only for self-hosted or test endpoints. |
| **Allow Insecure Base URL** | No | Off | Accept an `http://` Base URL to a host other than `localhost`, `127.0.0.1` or `::1`. |

The API key travels in every request, so the credential refuses a cleartext Base URL, as the SDK, the CLI and the MCP server do: it must be `https://`, or `http://` only to `localhost`, `127.0.0.0/8` or `::1`, and any other value stops the request (and the credential test) with an error that names the scheme and host. For a test server on a trusted private network, switch **Allow Insecure Base URL** on; the key then travels unencrypted. The node sends requests through n8n's own HTTP client, not through `@krovacloud/sdk`, so the check is a copy of the SDK's in `credentials/base-url.ts`.

## Operations

Every **List** operation on a paginated resource (Cube, Domain, Snapshot, Backup, Backup Share, TCP Mapping, Preview, Template, Webhook) has **Return All** (on by default) and **Limit** (default 50, at most 100; shown only when Return All is off). The API returns 10 items a page, so Return All reads every page, 100 at a time, and gives one item per page, each with its list and its `pagination`; Backup Share pages incoming and outgoing together until both directions are done. Cube **List** in a node saved at version 1 keeps its old single-page behavior (see its row).

### Cube

Cubes are scoped to a **Space**, so every Cube operation takes a **Space ID**.

| Operation | Fields | Description | Endpoint |
| --- | --- | --- | --- |
| **List** | Space ID; Return All (default on, off in a node saved at version 1), or Limit (default 50, at most 100; 10 in a node saved at version 1) | List the Cubes in a Space. The API returns 10 a page, so Return All reads every page, 100 at a time, and gives one item per page, each with a `cubes` list and its `pagination`. With Return All off, one request returns up to Limit Cubes. A List saved before Return All existed is a version 1 node and keeps returning the first 10 Cubes in one item; switch Return All on in the node, or add a new node, to read every page | `GET /spaces/{spaceId}/cubes` |
| **Get** | Space ID, Cube ID | Retrieve a single Cube by ID | `GET /spaces/{spaceId}/cubes/{cubeId}` |
| **Create** | Space ID, Name, Image (or Snapshot ID), SSH Public Key, vCPU, RAM (GB), Disk (GB); optional Region, User Data, Snapshot ID, Termination Protection, Auto Snapshots, Backup On Delete, Billing (Sandbox Pool or Monthly), Idempotency Key, Sandbox, Delete After, Delete When Stopped, Idle Action, Idle Timeout, Labels | Create a new Cube in a Space | `POST /spaces/{spaceId}/cubes` |
| **Power Off** | Space ID, Cube ID; optional Force, Idempotency Key | Power off a running Cube — preserves data and frees host RAM. A powered-off Sandbox gives its vCPU and RAM back to the pool but its disk still counts against it, and a monthly Cube keeps its monthly price, so powering off does not change the bill. A Sandbox stop is refused with `409` `stopped_limit` when the space already holds the most stopped or paused Sandboxes it may. If the Cube has `deleteWhenStopped` on, powering it off deletes it and its disk, so run Get on the Cube first and check it. While a backup of the Cube is running, a power-off (forced or not) is refused with `409` `snapshot_in_progress` and nothing changes: try again in a few minutes. | `POST /spaces/{spaceId}/cubes/{cubeId}/power-off` |
| **Restart** | Space ID, Cube ID; optional Idempotency Key | Cold-restart a **running** Cube — boots against the host's current kernel, preserving the disk. The only way to pick up a refreshed guest kernel: a `reboot` issued inside the Cube cannot change it, and reports no error | `POST /spaces/{spaceId}/cubes/{cubeId}/restart` |
| **Set Termination Protection** | Space ID, Cube ID, Termination Protection | Turn a Cube's termination protection on or off. While it is on, the API refuses to delete the Cube (HTTP `409`) until it is turned off. Power-off, start, restart, snapshot and restore still work. Idempotent: setting the current value changes nothing | `PATCH /spaces/{spaceId}/cubes/{cubeId}` |
| **Start** | Space ID, Cube ID; optional Idempotency Key | Start a stopped Cube. A paused Cube is refused with `409`: use **Resume**. | `POST /spaces/{spaceId}/cubes/{cubeId}/wake` |
| **Delete** | Space ID, Cube ID; optional Idempotency Key | Delete a Cube (asynchronous). A monthly Cube cannot be deleted (`409` `monthly_cube_no_delete`): use **Cancel Monthly** | `DELETE /spaces/{spaceId}/cubes/{cubeId}` |
| **Cancel Monthly** | Space ID, Cube ID; optional Keep Backup, Idempotency Key | Cancel a monthly Cube at the end of the month it already paid for: it is deleted then and not renewed. Nothing is charged or refunded | `POST /spaces/{spaceId}/cubes/{cubeId}/cancel` |
| **Undo Cancel** | Space ID, Cube ID; optional Idempotency Key | Take back a scheduled cancel | `POST /spaces/{spaceId}/cubes/{cubeId}/undo-cancel` |
| **Promote Sandbox to Monthly** | Space ID, Cube ID; optional Idempotency Key | Move a Sandbox out of the pool to a monthly Cube; the full monthly price is charged now | `POST /spaces/{spaceId}/cubes/{cubeId}/promote` |
| **Demote Monthly to Sandbox** | Space ID, Cube ID; optional Idempotency Key | Move a monthly Cube into the pool when its paid month ends, with no refund | `POST /spaces/{spaceId}/cubes/{cubeId}/demote` |
| **Undo Demote** | Space ID, Cube ID; optional Idempotency Key | Clear a scheduled demote | `DELETE /spaces/{spaceId}/cubes/{cubeId}/demote` |
| **Convert Legacy to Sandbox** | Space ID, Cube ID; optional Idempotency Key | Move a legacy (hourly) Cube into the Sandbox Pool | `POST /spaces/{spaceId}/cubes/{cubeId}/convert` |
| **Migrate Legacy to Monthly** | Space ID, Cube ID; optional Idempotency Key | Move a legacy (hourly) Cube to monthly billing, charged now | `POST /spaces/{spaceId}/cubes/{cubeId}/migrate` |
| **Pause** | Space ID, Cube ID; optional Idempotency Key | Pause a running Cube **with its memory** (asynchronous). CPU and RAM are freed (a paused Sandbox gives its vCPU and RAM back to the pool, and its disk plus the memory file still count against it; a monthly Cube keeps its monthly price); **Resume** carries on where it left off (open network connections reset). While paused, Start, Restart, Resize, Restore and Set SSH Port are refused with `409`. A Cube with more than 32 GB of RAM, or in a space with no plan, cannot pause, and a pause lasts at most 7 days. | `POST /spaces/{spaceId}/cubes/{cubeId}/pause` |
| **Resume** | Space ID, Cube ID; optional Idempotency Key | Resume a paused Cube (asynchronous). Bills the 60-second start minimum. If the memory cannot be loaded the Cube ends stopped with its disk intact: use **Start**. | `POST /spaces/{spaceId}/cubes/{cubeId}/resume` |
| **Resize** | Space ID, Cube ID, Resize To (at least one of vCPU, RAM (GB), Disk (GB)); optional Idempotency Key | Change a Cube's size (asynchronous). Disk can only grow. The answer says whether the change is live or restarts the Cube. A Sandbox must fit in the pool; a monthly Cube moves between its five sizes, and a bigger size charges the price difference now (needs `billing.manage`; `403` `forbidden_cube_scoped_key` for a key limited to one Cube). While a backup of the Cube is running, a resize is refused with `409` `snapshot_in_progress` and nothing changes or is charged (a size decrease of a monthly Cube is still accepted): try again in a few minutes. Making a monthly Cube smaller queues nothing: the answer has `state` `scheduled`, `jobId` null and `scheduledFor` (the end of the paid cycle, when the smaller size and price take effect). | `POST /spaces/{spaceId}/cubes/{cubeId}/resize` |
| **Update** | Space ID, Cube ID, Update Fields: Name, Labels, Idle Timeout, Idle Action, Sandbox, Delete After, Delete When Stopped, Auto Snapshots, Backup On Delete, Termination Protection | Change several settings in one request (add at least one field). Labels replace all existing labels. For Idle Timeout and Delete After, `0` turns the setting off. A Delete After deadline can delete the Cube sooner: to only push one later, use **Extend**. | `PATCH /spaces/{spaceId}/cubes/{cubeId}` |
| **Set SSH Port** | Space ID, Cube ID, Cube Port | Change the port inside the Cube that SSH is forwarded to (default 22), not the host port. A port nothing listens on makes SSH unreachable. | `PUT /spaces/{spaceId}/cubes/{cubeId}/ssh-port` |
| **Get SSH Info** | Space ID, Cube ID | Host, port, login user and pinned host keys for SSH | `GET /spaces/{spaceId}/cubes/{cubeId}/ssh` |
| **Extend** | Space ID, Cube ID, Delete After (Minutes) | Move a Cube's delete deadline later, to a number of minutes from now, 5 to 43200 (30 days). It replaces the old deadline, it is not added to it. It reads the Cube first and stops, sending nothing, when the Cube has no deadline or the new deadline would be earlier | `GET`, then `PATCH /spaces/{spaceId}/cubes/{cubeId}` |

#### Create field notes

- **Image**: an OS image slug or ID. Fetch valid values from **Catalog → Get Images**. Leave it empty when you add a **Snapshot ID**: an empty Image is not sent, and sending both is a `400`.
- **Snapshot ID** (optional): create the Cube from a completed snapshot or template (see **Template → List**) instead of from an image. The Cube takes the snapshot's image, **Disk (GB)** cannot be smaller than the source Cube's disk, and **User Data** cannot be sent with it.
- **Termination Protection**, **Auto Snapshots**, **Backup On Delete** (optional): sent only when added. The API defaults the last two to on, so add them to turn them off. **Idle Action** also offers **Pause**, which pauses the Cube with its memory at the idle timeout (not in a space with no plan).
- **Idempotency Key** (optional): a unique key, up to 255 characters. Running the node again with the same key returns the first response instead of creating a second Cube. Kept 24 hours and scoped to the Space.
- **SSH Public Key** — written to the Cube login user's `~/.ssh/authorized_keys` at boot. That user is `ubuntu` on Ubuntu images and `debian` on Debian images (both with passwordless `sudo`); Cubes created before August 2026 log in as `root`. Must start with `ssh-ed25519`, `ssh-rsa`, `ecdsa-sha2-*`, `ssh-dss`, or `sk-*@openssh.com`.
- **vCPU / RAM (GB) / Disk (GB)** — sent as nested `resources.{vcpu,ramGb,diskGb}`. A Sandbox (the default once the Space has a pool) is at most 16 vCPU, 32 GB RAM and 60 GB disk and must fit in the pool; a **Monthly** Cube must be exactly one of the five sizes in **Catalog → Get Pricing** (`cubeSizes`). A plan sets no Cube size of its own.
- **Region** (optional) — a region slug from **Catalog → Get Regions**. Leave empty, or enter `auto`, to let Krova pick any region with capacity.
- **User Data** (optional) — a cloud-init script run at first boot (max 16 KB).
- **Create limit** — the API limits how many Cubes a Space can create, per minute and per month, to stop abuse, and deleted Cubes count toward it. Over a limit the API answers `429` and the node fails; the response's `Retry-After` header says how long to wait before trying again. Every authenticated call, reads included, counts toward 600 requests per 60 seconds per API key. Changes are also limited per space, to 600 per 60 seconds, and starting, stopping, pausing and resuming have no per-space limit of their own. A space that already ran hourly Cubes is instead limited to its Running Cubes limit a minute (never fewer than 10), with starts and stops counted apart from other changes. Setting the Sandbox Pool, promote, migrate, convert, and a monthly create or monthly resize that may charge the saved card also share a budget of 20 an hour per space.
- **Money and retries** — Create, Resize, Pool → Set, Promote, Convert and Migrate can charge money or make a Cube. The node does not repeat a call by itself, but n8n's **Retry On Fail** setting does, after any error. Add an **Idempotency Key** (and a **Request ID** on Pool → Set) before you turn it on, so the API recognizes the repeat and does not charge twice.
- **Sandbox options** (optional, each sent only when added) — they make a Cube that deletes itself, so use them only for a Cube you can lose. **Sandbox** is the shortcut: the Cube deletes itself after 24 hours, with automatic snapshots and the backup kept on delete off. **Delete After (Minutes)** sets the deadline (5 to 43200), **Delete When Stopped** deletes the Cube when it stops, and **Idle Action** set to Delete, with an **Idle Timeout (Minutes)** (10 to 10080), deletes it after an idle stretch instead of powering it off. **Labels** are key/value pairs, up to 32 per Cube. A Cube with termination protection can't have an auto-delete. Krova sends a `cube.expiring` webhook when a deadline is less than 10 minutes away; **Extend** moves the deadline, and sends it again for the new one.
- **Termination protection** — add **Termination Protection** to Create to opt the Cube out of deletion from the start, or run **Set Termination Protection** on it later.

### Catalog

Public read endpoints. The API key is still sent but is not required for these.

| Operation | Fields | Description | Endpoint |
| --- | --- | --- | --- |
| **Get Regions** | — | List regions with available capacity | `GET /regions` |
| **Get Images** | — | List available OS images | `GET /images` |
| **Get Pricing** | — | The paid plans, the Sandbox Pool prices, the five monthly Cube sizes, and the hourly rates and volume tiers of legacy Cubes | `GET /pricing` |

### Domain

Custom domains attached to a Cube. Every operation takes a **Space ID** and **Cube ID**.

| Operation | Fields | Description | Endpoint |
| --- | --- | --- | --- |
| **List** | Space ID, Cube ID | List the custom domains attached to a Cube | `GET /spaces/{spaceId}/cubes/{cubeId}/domains` |
| **Get DNS Records** | Space ID, Cube ID, Domain Mapping ID | The DNS records a domain needs, each checked against live DNS. `missing` means not published yet (expected before you create it, never an error). Rate limited: do not run it in a tight loop. | `GET /spaces/{spaceId}/cubes/{cubeId}/domains/{mappingId}/records` |
| **Create** | Space ID, Cube ID, Domain, Port; optional Origin Scheme; Additional Fields: PROXY Protocol, Confirm Mixed PROXY Protocol and the domain settings below; optional Idempotency Key | Attach a custom domain. A wildcard is added only after the space has proved it owns the parent domain: until then the node fails with the TXT record to publish, and a domain another space holds fails the same way. | `POST /spaces/{spaceId}/cubes/{cubeId}/domains` |
| **Update** | Space ID, Cube ID, Domain Mapping ID, Origin Scheme; Additional Fields: PROXY Protocol, Confirm Mixed PROXY Protocol and the domain settings below | Change a domain's settings | `PATCH /spaces/{spaceId}/cubes/{cubeId}/domains/{mappingId}` |
| **Delete** | Space ID, Cube ID, Domain Mapping ID | Detach a custom domain | `DELETE /spaces/{spaceId}/cubes/{cubeId}/domains/{mappingId}` |

**Origin Scheme** (Create and Update) — the transport the edge uses to reach the
Cube. Leave as **HTTP** unless the Cube terminates TLS itself: a control panel
holding its own certificate, or an app listening on HTTPS, answers plain HTTP
with a redirect and cannot be served over cleartext at all. Visitors are on
HTTPS either way. The dial port is derived — `https` on the default port 80
connects on 443. The setting applies as saved, with no check: if nothing in the
Cube answers HTTPS for the domain, visitors get an error page until you set it
back to **HTTP**. On **Update**, choose **Leave Unchanged** to change only the
PROXY protocol; the default, **HTTP**, sets the domain back to cleartext.

**PROXY Protocol** (Additional Fields, Create and Update) — send a PROXY protocol
header (**V1**, a line of text, or **V2**, binary) naming the visitor at the start
of every connection to the Cube, for an app that reads the visitor's address from
the connection. **Off** turns it off. The app must accept the PROXY protocol on
that port first, or every request to the domain fails. Every domain on the same
Cube port needs the same setting: a save that would mix them fails with `409`,
naming the other domains, unless **Confirm Mixed PROXY Protocol** is on.

**Domain settings** (Additional Fields, Create and Update): each is sent only when
added, and a setting left out keeps its value on an Update.

- **Security Headers Mode**: **Enforced** (the default) has the edge set the platform security headers, **App Managed** lets the app's own headers pass through.
- **Response Header Timeout (Seconds)**: how long the app may take to send response headers, 10 to 3600 (default 300).
- **Max Request Body (MB)**: 1 to 10240; `0` means no limit.
- **Response Compression**: edge gzip and zstd compression (default off).
- **IP Allow List** and **IP Deny List**: comma-separated visitor IPs or CIDRs, at most 50 each. With an allow list only those addresses reach the app; a visitor on the deny list gets a `403`. Add the field empty to remove the list.
- **Basic Auth User** and **Basic Auth Password**: HTTP Basic Auth for every request. Set both together (the node stops with an error if only one is given); Krova hashes the password and never returns it. Type `off` as the user, with no password, to remove Basic Auth; `off` with a password is a user called `off`.
- **CORS Config**: JSON such as `{"allowedOrigins":["https://app.example.com"]}`, applied at the edge; the edge answers preflights itself. Type `null` to turn CORS off.
- **Request Header Overrides** and **Response Header Overrides**: JSON such as `{"set":{"X-A":"1"},"remove":["Server"]}`. Type `null` to clear them.


### Snapshot

Snapshot and restore a Cube's disk. A running Cube keeps writing while its disk is read, so databases and other changing files may not restore in a usable state. For a consistent copy, pause the Cube first and resume only after the snapshot completes. Powering off also works, but deletes a Cube that has **Delete When Stopped** on.

| Operation | Fields | Description | Endpoint |
| --- | --- | --- | --- |
| **List** | Space ID, Cube ID | List a Cube's disk snapshots | `GET /spaces/{spaceId}/cubes/{cubeId}/snapshots` |
| **Create** | Space ID, Cube ID, Name (optional); optional Idempotency Key | Snapshot a Cube's disk | `POST /spaces/{spaceId}/cubes/{cubeId}/snapshots` |
| **Update** | Space ID, Cube ID, Snapshot ID, Update Fields: Is Template, Labels | Mark a snapshot as a template (a snapshot you can create Cubes from, listed by **Template → List**), clear the mark, and/or replace its labels, in one request. Labels replace the whole set. | `PATCH /spaces/{spaceId}/cubes/{cubeId}/snapshots/{snapshotId}` |
| **Delete** | Space ID, Cube ID, Snapshot ID | Delete a snapshot | `DELETE /spaces/{spaceId}/cubes/{cubeId}/snapshots/{snapshotId}` |
| **Restore** | Space ID, Cube ID, Snapshot ID; optional Idempotency Key | Restore the Cube's disk from a snapshot (replaces the disk) | `POST /spaces/{spaceId}/cubes/{cubeId}/restore` |

### Backup

A Cube's disk and configuration, kept after the Cube is gone. The API key's member needs **View Backups** to read and **Manage Backups** for Get Download Link and Share.

| Operation | Fields | Description | Endpoint |
| --- | --- | --- | --- |
| **List** | Space ID | List the space's backups, newest first (shared copies included) | `GET /spaces/{spaceId}/backups` |
| **Get** | Space ID, Backup ID | Retrieve a single backup | `GET /spaces/{spaceId}/backups/{backupId}` |
| **Get Download Link** | Space ID, Backup ID | A presigned URL for the backup's `.cube` archive, valid for 15 minutes. Anyone holding it can download the disk, so keep it out of logs and messages | `GET /spaces/{spaceId}/backups/{backupId}/download` |
| **Share** | Space ID, Backup ID, Destination Space ID; optional Idempotency Key | Offer another space its own copy. It has 48 hours to accept and pays for its copy from then; your backup is unchanged | `POST /spaces/{spaceId}/backups/{backupId}/shares` |

### Backup Share

Answer or withdraw a backup offered between spaces. Accept and Decline need the destination space's owner, or a member there with **Manage Backups**.

| Operation | Fields | Description | Endpoint |
| --- | --- | --- | --- |
| **List** | Space ID | Pending shares into (`incoming`) and out of (`outgoing`) the space | `GET /spaces/{spaceId}/backup-shares` |
| **Accept** | Space ID, Share ID | Create this space's own copy, billed for storage from now | `POST /spaces/{spaceId}/backup-shares/{shareId}/accept` |
| **Decline** | Space ID, Share ID | Decline a share offered to this space | `POST /spaces/{spaceId}/backup-shares/{shareId}/decline` |
| **Cancel** | Space ID, Share ID | Withdraw a pending share this space offered | `POST /spaces/{spaceId}/backup-shares/{shareId}/cancel` |

### TCP Mapping

Expose a Cube TCP port on the host.

| Operation | Fields | Description | Endpoint |
| --- | --- | --- | --- |
| **List** | Space ID, Cube ID | List a Cube's TCP port mappings | `GET /spaces/{spaceId}/cubes/{cubeId}/tcp-mappings` |
| **Create** | Space ID, Cube ID, Cube Port; Additional Fields: Whitelisted IPs, Label, UDP Enabled, Idempotency Key | Expose a Cube TCP port on the host | `POST /spaces/{spaceId}/cubes/{cubeId}/tcp-mappings` |
| **Delete** | Space ID, Cube ID, Mapping ID | Remove a TCP port mapping | `DELETE /spaces/{spaceId}/cubes/{cubeId}/tcp-mappings/{mappingId}` |

**Warning: open to the whole internet.** Unless you add **Whitelisted IPs**, a mapping created here accepts connections from any address, on TCP and (by default) UDP. If the port serves a database or anything else private, add **Whitelisted IPs** (comma-separated IPs or CIDRs, for example `203.0.113.0/24, 198.51.100.7`; the allow-list applies to both protocols) when you create the mapping. A mapping already created without it stays open until you delete it and create it again with the list.

**Label** (Additional Fields, Create) is an optional human label for the mapping, up to 100 characters.

**UDP Enabled** (Additional Fields, Create) — UDP is forwarded on the same host port as TCP unless you turn this off. Leave the field out to keep UDP on; add it and set it to false for TCP only.

### Preview

Private links to one port of a Cube, so a person can open a web app running there in a browser.

| Operation | Fields | Description | Endpoint |
| --- | --- | --- | --- |
| **List** | Space ID, Cube ID; Return All or Limit | A Cube's previews, newest first, reading every page by default. A read never shows the link. | `GET /spaces/{spaceId}/cubes/{cubeId}/previews` |
| **Create** | Space ID, Cube ID, Port; Options: TTL (Seconds), Mode, Idempotency Key | Make a private link. **The link is in this response once and is never shown again: anyone who holds it can open the port until it expires (60 seconds to 7 days, default one hour) or is revoked, so treat it like a password and store it before the node finishes.** It works once **Get** reports `ready`. Ports 22, 2019, 2822, 2823, 2824, 2825 and 2826 are refused. | `POST /spaces/{spaceId}/cubes/{cubeId}/previews` |
| **Get** | Space ID, Cube ID, Preview ID | One preview: hostname, port, status and expiry. Never the link. | `GET /spaces/{spaceId}/cubes/{cubeId}/previews/{previewId}` |
| **Delete** | Space ID, Cube ID, Preview ID | Revoke a link. The answer can read `revoking` for a short while. | `DELETE /spaces/{spaceId}/cubes/{cubeId}/previews/{previewId}` |

### Pool

The space's Sandbox Pool: vCPU and GB of disk bought for the whole space and shared by its Sandboxes (RAM is 2 GB per vCPU). A plan gives credit and features, never a pool. A key limited to one Cube gets `403` `forbidden_cube_scoped_key` on every operation here.

| Operation | Fields | Description | Endpoint |
| --- | --- | --- | --- |
| **Get** | Space ID | The space's billing state and its pool: size, monthly price, period and any scheduled change (needs billing.view) | `GET /spaces/{spaceId}/pool` |
| **Get Menu** | Space ID | The fixed pool sizes with their price, and the bounds of a custom size | `GET /spaces/{spaceId}/pool/menu` |
| **Get Usage** | Space ID | What the Sandboxes use of the pool against what is bought | `GET /spaces/{spaceId}/pool/usage` |
| **Preview Change** | Space ID, vCPU, Disk (GB) | Price a size without changing anything | `POST /spaces/{spaceId}/pool/preview` |
| **Set** | Space ID, vCPU, Disk (GB); optional Request ID, Idempotency Key | Buy the first pool or resize it. **Moves money:** an increase is charged now, prorated to the day; vCPU 0 with Disk 0 cancels the pool at the end of the period (needs billing.manage) | `PUT /spaces/{spaceId}/pool` |

### Space

| Operation | Fields | Description | Endpoint |
| --- | --- | --- | --- |
| **Get** | none | The Space this API key is scoped to, so you do not have to hard-code a Space ID | `GET /space` |

### Template

| Operation | Fields | Description | Endpoint |
| --- | --- | --- | --- |
| **List** | Space ID; Options: Label Filter | The Space's templates: snapshots kept to create new Cubes from (mark one with **Snapshot → Update**, then pass its ID as **Snapshot ID** in **Cube → Create**). **Label Filter** takes comma-separated `key=value` pairs, at most 10, and returns only templates that carry every one. | `GET /spaces/{spaceId}/templates` |

### Import

Turn a `.cube` backup archive into a new Cube. The node drives the API only: it does not read or upload the archive.

| Operation | Fields | Description | Endpoint |
| --- | --- | --- | --- |
| **Create** | Space ID, Name, File Size (Bytes), SSH Key Mode, SSH Public Key; Additional Fields: Region, vCPU Override, RAM Override (MB), Disk Override (GB), User Data, Expected Config | Start an import. The answer has an upload URL for each part of the archive. **Those URLs let anyone who holds them write to the import's storage until they expire, so treat them as secret.** Another step has to PUT each part and keep its ETag. | `POST /spaces/{spaceId}/cubes/imports` |
| **Get** | Space ID, Import ID | The import's status (`uploading`, `finalizing`, `provisioning`, `complete`, `failed`, `expired`), the Cube it creates and why it failed | `GET /spaces/{spaceId}/cubes/imports/{importId}` |
| **Complete** | Space ID, Import ID, Parts (JSON), vCPUs, RAM (MB), Disk Limit (GB), Image ID, User Data | Finish the import after the upload: creates the Cube. Billable. Check **Get** before running it again after an error. | `POST /spaces/{spaceId}/cubes/imports/{importId}/complete` |
| **Cancel** | Space ID, Import ID | Cancel an import whose upload is still in progress | `DELETE /spaces/{spaceId}/cubes/imports/{importId}` |

### Webhook

Webhook endpoints in a Space: Krova POSTs the events you subscribe to. Every operation takes a **Space ID**. To check a delivery's signature in your workflow, use [`@krovacloud/webhook`](https://www.npmjs.com/package/@krovacloud/webhook).

| Operation | Fields | Description | Endpoint |
| --- | --- | --- | --- |
| **Create** | Space ID, URL, Events; optional Description | Create a webhook endpoint. **The signing secret is in this response only.** Save it before the workflow ends, because it cannot be read back | `POST /spaces/{spaceId}/webhooks` |
| **Delete** | Space ID, Endpoint ID | Delete a webhook endpoint | `DELETE /spaces/{spaceId}/webhooks/{endpointId}` |
| **Get** | Space ID, Endpoint ID | Retrieve one webhook endpoint (no secret) | `GET /spaces/{spaceId}/webhooks/{endpointId}` |
| **List** | Space ID | List the webhook endpoints in a Space | `GET /spaces/{spaceId}/webhooks` |
| **List Deliveries** | Space ID, Endpoint ID; Limit (default 50) | Recent delivery attempts for an endpoint | `GET /spaces/{spaceId}/webhooks/{endpointId}/deliveries` |

**Events** is a comma-separated list of event names, for example `cube.running, cube.stopped`.

Each operation returns the raw Krova Cloud API response, ready to reference downstream with n8n expressions.

## Example workflow

**Start a Sandbox every morning and delete it every night.**

1. **Schedule Trigger** (`0 8 * * *`) → **Krova Cloud**, Resource *Catalog*, Operation *Get Images*, to resolve the image slug you want to boot.
2. **Krova Cloud**, Resource *Cube*, Operation *Create*. Set the Space ID, a Name, the Image slug from step 1, your SSH Public Key and `vCPU` / `RAM (GB)` / `Disk (GB)`. The response contains the new Cube's ID.
3. A second **Schedule Trigger** (`0 20 * * *`) → **Krova Cloud**, Resource *Cube*, Operation *List* → **Filter** for the Cubes you are done with → **Krova Cloud**, Operation *Delete* on each Cube ID.

Deleting a Sandbox gives its vCPU, RAM and disk back to the Sandbox Pool; the pool itself keeps its monthly price. *Power Off* instead of *Delete* keeps the disk, which still counts against the pool, and lowers no bill (only a legacy hourly Cube is billed for less while stopped).

## Compatibility

- Requires an n8n instance with the community-nodes feature enabled.
- Built and tested against `n8n-workflow` 3.x and Node.js **22 or later**.

## Related packages

Krova Cloud ships first-party tooling across the ecosystem:

- **[@krovacloud/sdk](https://www.npmjs.com/package/@krovacloud/sdk)** — official TypeScript/JavaScript SDK.
- **[@krovacloud/mcp](https://www.npmjs.com/package/@krovacloud/mcp)** — Model Context Protocol server for AI agents.
- **[@krovacloud/webhook](https://www.npmjs.com/package/@krovacloud/webhook)** — HMAC signature verification for Krova webhooks.

## Resources

- [Krova Cloud](https://krova.cloud)
- [n8n community nodes documentation](https://docs.n8n.io/integrations/community-nodes/)
- [Report an issue](https://github.com/krovacloud/krova-node/issues)
- [Changelog](./CHANGELOG.md)

## License

[MIT](./LICENSE) © Krova Inc.
