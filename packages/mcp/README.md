# @krovacloud/mcp

[![npm version](https://img.shields.io/npm/v/@krovacloud/mcp)](https://www.npmjs.com/package/@krovacloud/mcp)
[![npm downloads](https://img.shields.io/npm/dm/@krovacloud/mcp)](https://www.npmjs.com/package/@krovacloud/mcp)
[![license](https://img.shields.io/npm/l/@krovacloud/mcp)](./LICENSE)
[![Node](https://img.shields.io/node/v/@krovacloud/mcp)](https://nodejs.org)

> **MCP server for [Krova Cloud](https://krova.cloud) — let Claude, Cursor, and any MCP client provision and manage Cubes (Firecracker microVMs) in natural language.**

A [Model Context Protocol](https://modelcontextprotocol.io) server that exposes Krova Cloud as a set of tools an AI agent can call. Ask Claude to "spin up a 2-vCPU Ubuntu cube in us", "list my running cubes", or "power off the idle ones", and it drives the [Krova Cloud API](https://krova.cloud) for you.

It's a thin, fully typed bridge over the official [`@krovacloud/sdk`](https://www.npmjs.com/package/@krovacloud/sdk): each Krova Cloud operation is an MCP tool with a validated input schema, authenticated with your API key.

## Quickstart

The fastest way to try it — no install, no clone:

```bash
KROVA_API_KEY=kro_... npx -y @krovacloud/mcp
```

The server speaks MCP over **stdio**, so you normally don't run it by hand — your MCP client launches it with that command. Pick your client below.

## Remote server (no install)

Krova Cloud also hosts this server at `https://krova.cloud/mcp` over Streamable HTTP. It exposes the same API tools as this package. The SSH tools need a key (and `cube_sync` a sync root) on the server, so the hosted server offers none of them except `cube_docker_host`; there is nothing to install.

### ChatGPT and Claude.ai

Add a custom connector with the URL `https://krova.cloud/mcp`. Sign in to Krova, pick a Space, and approve the connection. Access is limited to that Space, with your permissions in it.

Setup guides: [Claude](https://claude.com/docs/connectors/custom/add-unlisted.md) and [ChatGPT](https://developers.openai.com/api/docs/guides/custom-mcp-server).

### Claude Code (remote)

With an API key:

```bash
claude mcp add --transport http krova https://krova.cloud/mcp --header "Authorization: Bearer kro_..."
```

Leave out `--header` to sign in with OAuth instead.

### Other MCP clients

Send your API key in an `Authorization: Bearer kro_...` header on each request to `https://krova.cloud/mcp`.

The local stdio setup below is unchanged and still supported.

## Client setup

All clients use the same launch command (`npx -y @krovacloud/mcp`) and the same environment variables. Set at least `KROVA_API_KEY`; set `KROVA_SPACE_ID` too if you want the Cube tools to default to one Space.

### Claude Desktop

Edit `claude_desktop_config.json` (**Settings → Developer → Edit Config**, or `~/Library/Application Support/Claude/claude_desktop_config.json` on macOS / `%APPDATA%\Claude\claude_desktop_config.json` on Windows) and add:

```json
{
  "mcpServers": {
    "krova": {
      "command": "npx",
      "args": ["-y", "@krovacloud/mcp"],
      "env": {
        "KROVA_API_KEY": "kro_your_api_key_here",
        "KROVA_SPACE_ID": "space_optional_default"
      }
    }
  }
}
```

Restart Claude Desktop. The Krova Cloud tools appear under the tools (🔨) menu.

### Claude Code

Add the server with one command:

```bash
claude mcp add krova \
  --env KROVA_API_KEY=kro_your_api_key_here \
  --env KROVA_SPACE_ID=space_optional_default \
  -- npx -y @krovacloud/mcp
```

Or add it to `.mcp.json` in your project root (checked in, shared with your team):

```json
{
  "mcpServers": {
    "krova": {
      "command": "npx",
      "args": ["-y", "@krovacloud/mcp"],
      "env": {
        "KROVA_API_KEY": "kro_your_api_key_here",
        "KROVA_SPACE_ID": "space_optional_default"
      }
    }
  }
}
```

Verify with `claude mcp list`.

### Cursor

Create `.cursor/mcp.json` in your project (or `~/.cursor/mcp.json` for all projects):

```json
{
  "mcpServers": {
    "krova": {
      "command": "npx",
      "args": ["-y", "@krovacloud/mcp"],
      "env": {
        "KROVA_API_KEY": "kro_your_api_key_here",
        "KROVA_SPACE_ID": "space_optional_default"
      }
    }
  }
}
```

Then enable the **krova** server in **Cursor Settings → MCP**.

### Any other MCP client

Any client that speaks MCP over stdio works — launch `npx -y @krovacloud/mcp` with the environment variables set. The config shape above is portable across VS Code (Copilot), Windsurf, Zed, and custom agents built on the MCP SDK.

## Configuration

The server is configured entirely through environment variables:

| Variable | Required | Description |
| --- | --- | --- |
| `KROVA_API_KEY` | **yes** | Your Krova Cloud API key (`kro_...`). Scoped to a Space; inherits the permissions of the membership that created it. |
| `KROVA_SPACE_ID` | no | A default Space id, so Cube tools can omit `spaceId`. |
| `KROVA_BASE_URL` | no | Override the API base URL (defaults to the Krova Cloud production API). It must be `https`, or `http` to a loopback host (`localhost`, `127.0.0.1`, `::1`): the API key goes out with every request, so any other cleartext URL stops the server at start-up. |
| `KROVA_ALLOW_INSECURE_BASE_URL` | no | Set to `1`, `true` or `yes` to let `KROVA_BASE_URL` be an `http://` URL to a host that is not loopback, such as a test server on a private network. The key then travels unencrypted, so turn it on only where nobody can read the traffic. Anything else leaves the check on. |
| `KROVA_SSH_KEY_FILE` | no | Path of a private key file whose public key is in the Cube's `authorized_keys`. The tools that run commands and move files on a Cube (`cube_exec`, `cube_read_file`, `cube_write_file`, `cube_list_files`, `cube_remove_file`, `cube_sync`) and `sandbox_up`, `sandbox_down` and `sandbox_prune` log in with it. Without it the server does not list those nine tools (so a server that is given an API credential and no key, such as a hosted one, never offers them). The file must not be readable by other users (`chmod 600`). The key is never a tool input and never appears in a result. |
| `KROVA_SSH_KEY_PASSPHRASE` | no | The passphrase of an encrypted `KROVA_SSH_KEY_FILE`. |
| `KROVA_EXEC_API` | no | `1`, `true` or `yes` adds the exec and files API tools (see below). Off by default. |
| `KROVA_SYNC_ROOT` | no | Absolute path of the one folder on this machine that `cube_sync` may copy from and into. A tool call names a folder inside it, relative to it; absolute paths, `..` and symbolic links that lead out of it are refused. `cube_sync` is listed only when this and `KROVA_SSH_KEY_FILE` are both set. Name a project folder, not `/` or your home directory: whatever is in it can be sent to a Cube, and a pull overwrites files in it. |
| `KROVA_SANDBOX_SECRET_ENV` | no | Comma-separated names of the environment variables `sandbox_up` may read as secrets and send to a Cube. A spec cannot name any other, and a `KROVA_` name is never allowed. |

## Tools

All 78 tools (69 when `KROVA_SSH_KEY_FILE` is not set, 77 when it is set but `KROVA_SYNC_ROOT` is not, see below), their parameters, and what they do. Every tool's `spaceId` is optional when `KROVA_SPACE_ID` is set. The `list_*` tools read every page of their paginated endpoints (the API returns 10 a page; the SDK requests 100 a page and walks `pagination.totalPages`); `list_cubes` also takes `page` and `limit` to read one page instead.

| Tool | Parameters | Description |
| --- | --- | --- |
| `list_cubes` | `spaceId?`, `labels?`, `page?`, `limit?` | List every Cube (Firecracker microVM) in a Space, reading all pages, or only those with every label in `labels` (matched exactly, at most 10 pairs). Pass `page` (from 1) or `limit` (1 to 100) to read one page and get its `pagination`; the API returns 10 per page by default. A malformed filter is a `400` and a `503` means Krova is still applying an update that adds labels; the list is never returned unfiltered. |
| `get_cube` | `spaceId?`, `cubeId` | Get details for a single Cube by id. |
| `get_cube_ssh` | `spaceId?`, `cubeId` | Host, port, **login user** and pinned host keys for SSH. `host` is the Cube's own stable SSH hostname — not the server's IP — and survives migration to another server; it falls back to the server's public IPv4 only when the Cube has no DNS record yet. Call this rather than guessing a username — it is `ubuntu`/`debian` on newer Cubes and `root` on older ones, and cannot be derived from the image id. |
| `create_cube` | `spaceId?`, `name`, `image?`, `snapshotId?`, `vcpu`, `ramGb`, `diskGb?`, `sshPublicKey`, `region?`, `userData?`, `terminationProtection?`, `sandbox?`, `deleteAfter?`, `deleteWhenStopped?`, `idleTimeoutMinutes?`, `idleAction?`, `labels?`, `autoSnapshots?`, `backupOnDelete?`, `billing?`, `idempotencyKey?` | Provision a new Cube from an OS image, or from a snapshot or template with `snapshotId` (send one of the two, never both). Asynchronous — the returned Cube starts in a pending state. `billing` picks the rail: `pool` is a Sandbox drawn from the space's Sandbox Pool, `monthly` is a Cube with a flat monthly price charged now (its size must be one of the five in `get_pricing`'s `cubeSizes`, and it needs `billing.manage`); left out, the space decides. A refused create is a `409` with a `code`: `no_plan`, `no_pool`, `pool_full`, `capacity_full` or `insufficient_funds`. A key limited to one Cube cannot create a Cube (`403` `forbidden_cube_scoped_key`). **Billable. Destructive.** The API answers `429` when the space has used its create limit (per minute and per month, to stop abuse; deleted Cubes count). A `503` is not repeated on its own unless `idempotencyKey` is set. A sandbox deletes itself: with `sandbox`, `deleteAfter`, `deleteWhenStopped` or `idleAction: "delete"`, Krova deletes the Cube and its disk on its own, so set them only when the user wants a disposable Cube. |
| `extend_cube` | `spaceId?`, `cubeId`, `deleteAfter` | Move a Cube's delete deadline later: set it to `deleteAfter` whole minutes from now, 5 to 43200 (30 days). It replaces the old deadline, it is not added to it. It reads the Cube first and refuses, sending nothing, when the Cube has no deadline (extending would create one) or the new deadline would be earlier than the current one (extending would shorten it). Krova sends a `cube.expiring` webhook when a deadline is less than 10 minutes away, and again if you move it. Not allowed on a Cube with termination protection; a Cube already being deleted answers `409`. Not destructive. |
| `power_off_cube` | `spaceId?`, `cubeId`, `force?`, `idempotencyKey?` | Power off a running Cube (releases compute + host RAM, keeps disk; a Sandbox gives its vCPU and RAM back to the pool but its disk still counts against it, and a monthly Cube keeps its monthly price). Asynchronous. A stop of a Sandbox is refused with `409` `stopped_limit` while the space already holds the most stopped or paused Sandboxes it may. `force` kills the process at once instead of waiting about 30 seconds for the guest to shut down, so the next start may run a filesystem check. **If the Cube has `deleteWhenStopped` true, powering it off deletes it and its disk:** call `get_cube` first and check it. While a backup of the Cube is running, a power-off (forced or not) is refused with `409` `snapshot_in_progress` and nothing changes: try again in a few minutes. |
| `wake_cube` | `spaceId?`, `cubeId`, `idempotencyKey?` | Start a stopped Cube. Asynchronous. A paused Cube is refused with 409: use `resume_cube`. A start the pool or the fleet cannot take is a `409` with a code (`pool_full`, `capacity_full`, `no_pool`, `no_plan` or `stopped_limit`), and a monthly Cube stopped for an unpaid renewal is refused with `409` `monthly_cube_unpaid` until the missed month is paid. |
| `pause_cube` | `spaceId?`, `cubeId`, `idempotencyKey?` | Pause a running Cube **with its memory**. Asynchronous. CPU and RAM are freed (a paused Sandbox gives its vCPU and RAM back to the pool, and its disk plus the memory file still count against it; a monthly Cube keeps its monthly price); `resume_cube` carries on where it left off, with processes and in-memory state intact (open network connections reset). While paused, start, restart, resize, restore and the SSH-port change are refused with 409. A Cube with more than 32 GB of RAM, or in a space with no plan, cannot pause, and a pause lasts at most 7 days. A pause of a Sandbox is refused with `409` `stopped_limit` while the space already holds the most stopped or paused Sandboxes it may. |
| `resume_cube` | `spaceId?`, `cubeId`, `idempotencyKey?` | Resume a paused Cube. Asynchronous. Checked as a start is: a Sandbox needs room in the pool, and a space with no plan or no pool is refused with `409` and a billing `code`. If the memory cannot be loaded the Cube ends stopped with its disk intact: start it with `wake_cube`. |
| `restart_cube` | `spaceId?`, `cubeId`, `idempotencyKey?` | Restart a **running** Cube. This is a COLD restart — the Cube boots against the host's current kernel, so it is the only way to pick up a refreshed guest kernel (a `reboot` issued inside the Cube cannot, and reports no error). Disk state is preserved. Asynchronous; a concurrent restart is rejected, not queued. |
| `delete_cube` | `spaceId?`, `cubeId`, `idempotencyKey?` | Delete a Cube. Asynchronous — deletion is enqueued. **Destructive.** |
| `update_cube` | `spaceId?`, `cubeId`, `name?`, `labels?`, `idleTimeoutMinutes?`, `idleAction?`, `sandbox?`, `deleteAfter?`, `deleteWhenStopped?`, `autoSnapshots?`, `backupOnDelete?`, `terminationProtection?` | Change several settings of a Cube in one request (at least one): rename it, replace its labels (`{}` clears them), set or turn off the idle timeout and action (`stop`, `delete` or `pause`), turn the sandbox shortcut on or off, set the delete deadline (`deleteAfter` minutes from now, `null` removes it), `deleteWhenStopped`, automatic snapshots, the backup kept on delete, and termination protection. The API checks every field before it applies any. **Destructive** because it can schedule a deletion; to only push a deadline later, use `extend_cube`. |
| `resize_cube` | `spaceId?`, `cubeId`, `vcpu?`, `ramGb?`, `diskGb?`, `idempotencyKey?` | Change a Cube's vCPU, RAM and/or disk (at least one). Asynchronous. Disk can only grow. The answer says whether the change is live or restarts the Cube. A Sandbox must fit in the pool and stay within the largest Sandbox; a monthly Cube moves between its five sizes, and a bigger size charges the price difference now (needs `billing.manage`; `403` `forbidden_cube_scoped_key` for a key limited to one Cube). **Billable.**. While a backup of the Cube is running, a resize is refused with `409` `snapshot_in_progress` and nothing changes or is charged (a size decrease of a monthly Cube is still accepted): try again in a few minutes. Making a monthly Cube smaller queues nothing: the answer has `state` `scheduled`, `jobId` null and `scheduledFor` (the end of the paid cycle, when the smaller size and price take effect). |
| `cancel_cube` | `spaceId?`, `cubeId`, `keepBackup?`, `idempotencyKey?` | Cancel a **monthly** Cube at the end of the month it already paid for: it runs until then, is then deleted with its disk, and is not renewed. Nothing is charged or refunded. A monthly Cube cannot be deleted any other way. `keepBackup` keeps a backup of its disk. Needs `billing.manage`. **Destructive.** |
| `undo_cancel_cube` | `spaceId?`, `cubeId`, `idempotencyKey?` | Take back a scheduled cancel, so the monthly Cube renews. Needs `billing.manage`. |
| `promote_cube` | `spaceId?`, `cubeId`, `idempotencyKey?` | Move a Sandbox out of the pool to a monthly Cube: the full monthly price of its size is charged now. Needs `cube.manage` and `billing.manage`. **Billable. Destructive.** |
| `demote_cube` | `spaceId?`, `cubeId`, `idempotencyKey?` | Move a monthly Cube into the pool when its paid month ends, with no refund. Checked again then: with no room in the pool the Cube stays monthly. Needs `cube.manage` and `billing.manage`. |
| `undo_demote_cube` | `spaceId?`, `cubeId`, `idempotencyKey?` | Clear a scheduled demote. A no-op (`cleared` false) when none is pending. |
| `convert_cube` | `spaceId?`, `cubeId`, `idempotencyKey?` | Move a legacy (hourly) Cube into the pool: one final hourly charge, then none. Cannot be undone. Needs `cube.manage` and `billing.manage`. **Destructive.** |
| `migrate_cube` | `spaceId?`, `cubeId`, `idempotencyKey?` | Move a legacy (hourly) Cube to monthly billing at its exact size: one final hourly charge, then the flat monthly price charged now. Needs `cube.manage` and `billing.manage`. **Billable. Destructive.** |
| `set_cube_ssh_port` | `spaceId?`, `cubeId`, `cubePort` | Change the port **inside** the Cube that SSH is forwarded to (default 22), not the host port. A port nothing listens on makes SSH unreachable. |
| `protect_cube` | `spaceId?`, `cubeId` | Turn on termination protection: `delete_cube` is refused with 409 until it is turned off. Power-off, wake, restart, snapshot and restore stay allowed. Idempotent. |
| `unprotect_cube` | `spaceId?`, `cubeId` | Turn termination protection off, so `delete_cube` works again. Idempotent. |
| `list_regions` | — | List regions with available capacity. |
| `list_images` | — | List available OS images for new Cubes. |
| `get_pricing` | — | Get the paid plans, the Sandbox Pool prices and bounds (`pool`) and the five monthly Cube sizes (`cubeSizes`). The hourly rates and volume tiers in the answer are the prices of legacy Cubes, which exist only in spaces that already billed by the hour. |
| `get_space` | — | Resolve the Space this API key is scoped to: its id, name, `tier` (the plan slug, `null` for a space with no plan), `plan` and `pool` (its Sandbox Pool, `null` with none; left out for a key limited to one Cube). |
| `get_pool` | `spaceId?` | The space's billing `state` (`exempt`, `no_plan`, `no_pool` or `active`) and its Sandbox Pool: vCPU, RAM (always 2 GB per vCPU), disk, monthly price, the period, any change scheduled for the end of it and the largest single Sandbox. Needs `billing.view`. |
| `get_pool_menu` | `spaceId?` | The fixed pool sizes with their monthly price, and the bounds a custom size must stay within. Needs `billing.view`. |
| `get_pool_usage` | `spaceId?` | What the Sandboxes use of the pool against what is bought, the Cube counts and the stopped-Cube limit. Needs `billing.view`. |
| `preview_pool` | `spaceId?`, `vcpu`, `diskGb` | Price a pool size without changing anything: what it charges now, at the end of the period and at the next renewal. Read-only. Needs `billing.view`. |
| `set_pool` | `spaceId?`, `vcpu`, `diskGb`, `requestId?`, `idempotencyKey?` | Buy the first pool or resize it. **Moves money:** an increase is charged now, prorated to the day; a decrease takes effect at the end of the period and is refused (`409` `pool_in_use`) while the space uses more than the new size; `vcpu` 0 with `diskGb` 0 cancels the pool at the end of the period. Run `preview_pool` first. Needs `billing.manage`. **Destructive.** |
| `list_domains` | `spaceId?`, `cubeId` | List the custom domains attached to a Cube. |
| `get_domain_records` | `spaceId?`, `cubeId`, `mappingId` | The DNS records a domain needs, each checked against live DNS — `missing` means not published yet (expected before the user creates them, never an error), and `summary.complete` turns true once every record is found. Performs real DNS lookups; rate limited. |
| `create_domain` | `spaceId?`, `cubeId`, `domain`, `port`, `originScheme?`, `proxyProtocol?`, `confirmMixedProxyProtocol?`, the domain settings (`securityHeadersMode?`, `responseHeaderTimeoutSecs?`, `maxRequestBodyMb?`, `responseCompression?`, `ipAllowList?`, `ipDenyList?`, `basicAuthUser?`, `basicAuthPassword?`, `corsConfig?`, `responseHeaderOverrides?`, `requestHeaderOverrides?`), `idempotencyKey?` | Attach a custom domain to a Cube. Returns the domain **and** the DNS records to publish — relay them verbatim. The settings are the ones the API has: security headers mode (`enforced` or `app_managed`), the response header timeout (10 to 3600 seconds), the request body limit (1 to 10240 MB), edge compression, visitor IP allow and deny lists (at most 50 each), Basic Auth, a CORS policy, and request and response header rewrites. `basicAuthPassword` passes through the conversation, so use it only for a password the user gave for this. A wildcard is added only after the space has proved it owns the parent domain: until then the request is refused with `409`, nothing is created, and the TXT record to publish is in `errorMeta.recordHost` and `errorMeta.recordValue`. Publish it and add the domain again. A domain another space holds is refused the same way. |
| `update_domain` | `spaceId?`, `cubeId`, `mappingId`, `originScheme?`, `proxyProtocol?`, `confirmMixedProxyProtocol?`, and the same domain settings as `create_domain` | Change a domain's settings: the origin scheme, the PROXY protocol header (`v1`, `v2` or `off`) that names the visitor on each connection to the Cube, and every domain setting above. Pass at least one; what you leave out keeps its value, and `null` turns off the ones that take it (the IP lists, the body limit, Basic Auth, CORS and the header rewrites). |
| `list_previews` | `spaceId?`, `cubeId` | List a Cube's preview links, newest first, reading every page. A read never shows the link. |
| `create_preview` | `spaceId?`, `cubeId`, `port`, `ttlSeconds?`, `mode?`, `idempotencyKey?` | Make a private link to one port of a Cube. **The link is in this response once and is never shown again: anyone who holds it can open the port until it expires (60 seconds to 7 days, default one hour) or is revoked, so treat it as a password and give it only to the user.** It works once `get_preview` says `ready`. Ports 22, 2019, 2822, 2823, 2824, 2825 and 2826 are refused. |
| `get_preview` | `spaceId?`, `cubeId`, `previewId` | One preview: hostname, port, status, expiry. Never the link. |
| `delete_preview` | `spaceId?`, `cubeId`, `previewId` | Revoke a preview link. **Destructive.** |
| `delete_domain` | `spaceId?`, `cubeId`, `mappingId` | Detach a custom domain. **Destructive.** |
| `list_snapshots` | `spaceId?`, `cubeId` | List a Cube's disk snapshots. |
| `list_templates` | `spaceId?`, `labels?` | List the Space's templates: snapshots kept to create new Cubes from, or only those that carry every label in `labels` (matched exactly, at most 10 pairs). Pass a template's id as `snapshotId` to `create_cube`. |
| `create_snapshot` | `spaceId?`, `cubeId`, `name?`, `idempotencyKey?` | Snapshot a Cube's disk. Asynchronous. |
| `update_snapshot` | `spaceId?`, `cubeId`, `snapshotId`, `isTemplate?`, `labels?` | Mark a snapshot as a template (or clear the mark) and/or replace its labels (`{}` clears them), in one request. At least one of the two. |
| `delete_snapshot` | `spaceId?`, `cubeId`, `snapshotId` | Delete a snapshot. **Destructive.** |
| `restore_cube` | `spaceId?`, `cubeId`, `snapshotId`, `idempotencyKey?` | Restore a Cube's disk from a snapshot — **replaces the disk. Destructive.** |
| `list_backups` | `spaceId?` | List the space's backups, newest first. `sharedFromBackupId` is set on a copy another space shared with this one. |
| `get_backup` | `spaceId?`, `backupId` | Get one backup. |
| `share_backup` | `spaceId?`, `backupId`, `destinationSpaceId`, `idempotencyKey?` | Offer a copy of a backup to another space. Nothing is copied until the destination accepts within 48 hours; the copy is then its own and billed to it. **Destructive** (it hands a copy of the disk to another space). |
| `list_backup_shares` | `spaceId?` | Pending shares into (`incoming`) and out of (`outgoing`) the space. |
| `accept_backup_share` | `spaceId?`, `shareId` | Accept a backup shared with the space. The space pays backup storage for its copy from now. **Destructive** (it adds a bill). |
| `decline_backup_share` | `spaceId?`, `shareId` | Decline a backup shared with the space. Nothing is copied. |
| `cancel_backup_share` | `spaceId?`, `shareId` | Withdraw a pending share the space offered. |
| `list_tcp_mappings` | `spaceId?`, `cubeId` | List a Cube's TCP port mappings. |
| `create_tcp_mapping` | `spaceId?`, `cubeId`, `cubePort`, `label?`, `whitelistedIps?`, `udpEnabled?`, `idempotencyKey?` | Expose a Cube TCP port on the host. Leave out `whitelistedIps` and the port is open to the whole internet. UDP is forwarded on the same host port by default; pass `udpEnabled: false` for TCP only. `whitelistIps` is still accepted as a deprecated alias. |
| `delete_tcp_mapping` | `spaceId?`, `cubeId`, `mappingId` | Remove a TCP port mapping. **Destructive.** |
| `create_import` | `spaceId?`, `name`, `fileSizeBytes`, `sshKeyMode?`, `sshPublicKey?`, `region?`, `vcpusOverride?`, `ramMbOverride?`, `diskGbOverride?`, `userData?`, `expectedConfig?` | Start importing a `.cube` archive into a new Cube. Answers with `importId` and a presigned upload URL for each part of the archive. **Those URLs let anyone who holds them write to the import's storage until they expire, so treat them as secrets.** The tool uploads nothing: something that can read the archive has to PUT each part and keep its ETag, then `complete_import` finishes it. Send `sshPublicKey`, or `sshKeyMode: "keep"` to leave the image's own keys alone. |
| `get_import` | `spaceId?`, `importId` | An import's status (`uploading`, `finalizing`, `provisioning`, `complete`, `failed`, `expired`), the Cube it creates and why it failed. |
| `complete_import` | `spaceId?`, `importId`, `parts`, `config` | Finish an import after the upload: send each part's `partNumber` and `etag`, and the new Cube's `config` (`vcpus`, `ramMb`, `diskLimitGb`, `imageId`, `userData`). Creates the Cube, so it is **billable**; check `get_import` before repeating it after an error. |
| `cancel_import` | `spaceId?`, `importId` | Cancel an import whose upload is still in progress. An import that is finishing or provisioning cannot be canceled. **Destructive.** |
| `list_webhooks` | `spaceId?` | List the webhook endpoints in the space, with their events and whether each is enabled. |
| `get_webhook` | `spaceId?`, `endpointId` | Get one webhook endpoint. The signing secret is never returned here. |
| `create_webhook` | `spaceId?`, `url`, `events`, `description?` | Create a webhook endpoint. The signing secret is returned only in this response; persist it immediately. |
| `delete_webhook` | `spaceId?`, `endpointId` | Delete a webhook endpoint and its delivery history. **Destructive.** |
| `list_webhook_deliveries` | `spaceId?`, `endpointId`, `limit?` | The last 30 days of delivery attempts for an endpoint, newest first (max 100). |
| `cube_exec` | `spaceId?`, `cubeId`, `command?`, `argv?`, `cwd?`, `env?`, `timeoutSeconds?` | Run a command on a Cube over its own SSH, without a terminal: exit code, stdout and stderr. Send exactly one of `command` (a shell line) and `argv` (exact arguments, no shell parsing; the safe form for untrusted text). `cwd` and `env` are quoted for you. stdin is closed. Each stream is capped at 32 KiB, keeping the start and the end, and when it is cut `logDir` names a private directory on this machine with the full `stdout.log` and `stderr.log`. A command is sent TERM and then KILL at `timeoutSeconds` (default 120, at most 3600) and stopped if it writes more than 16 MiB to a stream; both are best effort. Needs `KROVA_SSH_KEY_FILE`. **Destructive.** |
| `cube_read_file` | `spaceId?`, `cubeId`, `path`, `maxBytes?` | Read a text file on a Cube (SFTP), up to `maxBytes` (default 65536, at most 1048576), with `truncated` and the real `sizeBytes`. A file with a NUL byte in its first 8 KiB is reported as binary and not returned; a directory or special file is refused. Needs `KROVA_SSH_KEY_FILE`. |
| `cube_write_file` | `spaceId?`, `cubeId`, `path`, `content`, `createParents?` | Write a UTF-8 text file on a Cube (at most 1 MiB), replacing it, and create missing parent directories unless `createParents` is false. Needs `KROVA_SSH_KEY_FILE`. **Destructive.** |
| `cube_list_files` | `spaceId?`, `cubeId`, `path?`, `maxEntries?` | List a directory on a Cube: name, kind, size, modification time (UTC) and permission bits, sorted by name; at most `maxEntries` (default 200, at most 1000) with `totalEntries` and `truncated`. Needs `KROVA_SSH_KEY_FILE`. |
| `cube_remove_file` | `spaceId?`, `cubeId`, `path` | Delete one file or symlink on a Cube. A directory is refused, so this never deletes a tree. Needs `KROVA_SSH_KEY_FILE`. **Destructive.** |
| `cube_sync` | `spaceId?`, `cubeId`, `localPath?`, `remotePath`, `exclude?`, `delete?`, `pull?` | Copy a project folder from this machine to a folder on a Cube, sending only the files whose content changed (SHA-256), or with `pull` copy result files back. `localPath` is relative to `KROVA_SYNC_ROOT` (omit it for the root itself); there is no way to name any other local path. `remotePath` is on the Cube and is created when missing. The list is `git ls-files --cached --others --exclude-standard` (a directory walk outside git), never `.git` or `node_modules`, with symlinks skipped; `exclude` takes globs. `delete: true` also removes files on the Cube that are not in the list (never under `.git` or `node_modules`, never excluded or git-ignored files) and refuses the home directory, `/` and system folders. `pull` (paths relative to `remotePath`) copies those files from the Cube into the local folder, overwrites local files with the same names, never writes anything under `.git`, `node_modules`, `.husky`, `.vscode` or `.envrc`, and cannot be combined with `delete`. `delete` also refuses a local folder with no files to send, and more than 200 files to remove (the limit cannot be raised through the tool). `exclude` takes at most 64 globs of 256 characters. The result has counts and the first 100 paths. Needs `KROVA_SSH_KEY_FILE` and `KROVA_SYNC_ROOT`. **Destructive.** |
| `cube_docker_host` | `spaceId?`, `cubeId`, `identityFile?`, `knownHostsFile?`, `alias?` | What a local `docker` needs to run on a Cube's Docker engine over the Cube's SSH: the `DOCKER_HOST` url (`ssh://krova-<cube id>`), an ssh config entry holding the Cube's address, user and pinned host keys, and the matching known_hosts lines. Writes nothing and needs no key. Bind mounts and paths resolve on the Cube. |
| `sandbox_up` | `spaceId?`, `spec`, `keepOnFailure?`, `fresh?`, `maxTemplateAge?`, `dockerfile?` | Create a sandbox from a krova.yaml spec given as a JSON object, or find the one labeled `sandbox=<name>` (starting it if stopped, resuming it if paused), and run its setup, create, start and ready steps over the Cube's own SSH. A spec with a setup is built once on a builder Cube and the next run forks that template (`fresh` rebuilds, `maxTemplateAge` bounds its age); `dockerfile` takes the build from Dockerfile text instead. **Billable. Destructive.** Only listed when `KROVA_SSH_KEY_FILE` is set. See "Sandboxes from a spec" below. |
| `sandbox_down` | `spaceId?`, `name`, `stop?` | Delete the sandbox found by its label (or power it off with `stop`). Nothing found is not an error. A Cube with termination protection is never touched, more than one match changes nothing, and a Cube that this server's SSH key did not make with `sandbox_up` is left alone (except one that an unfinished `up` left behind with a `sandbox-run` label and no `sandbox-id`, once it is 15 minutes old). **Destructive.** Needs `KROVA_SSH_KEY_FILE` and is not listed without it; it calls only the Krova API. |
| `sandbox_status` | `spaceId?`, `name`, `spec?` | The sandbox's Cube from the API. With `KROVA_SSH_KEY_FILE` and a `spec`, it also checks `ports` and a `ready` of kind `port` over SSH. It never runs the command or URL of a `ready` step. Read-only. |
| `sandbox_validate` | `spec`, `lenient?` | Check a spec on this machine, with no API call and no key: `{ valid: true, name, warnings, secrets }` (secret names only), or `{ valid: false, issues }` with every problem at once. A spec that would read this machine is invalid here too. Read-only. |
| `sandbox_prune` | `spaceId?`, `keep?`, `maxTemplateAge?`, `dryRun?` | Delete the template builders you no longer need (a template lives in its builder Cube's disk, so the builder goes and the template with it). Only builders that the server's SSH key made are touched, and one still being built is left alone. Call it with `dryRun: true` first. **Destructive.** Needs `KROVA_SSH_KEY_FILE`. |

Every tool advertises MCP **annotations** so your client can treat them appropriately: the **thirty** read tools (`sandbox_status`, `sandbox_validate`, `list_cubes`, `get_cube`, `get_cube_ssh`, `get_space`, `get_pool`, `get_pool_menu`, `get_pool_usage`, `preview_pool`, `list_regions`, `list_images`, `get_pricing`, `list_domains`, `get_domain_records`, `list_previews`, `get_preview`, `list_snapshots`, `list_templates`, `list_backups`, `get_backup`, `list_backup_shares`, `list_tcp_mappings`, `get_import`, `list_webhooks`, `get_webhook`, `list_webhook_deliveries`, `cube_read_file`, `cube_list_files`, `cube_docker_host`) are marked read-only, while the **twenty-five** destructive tools (`sandbox_up`, `sandbox_down`, `sandbox_prune`, `create_cube`, `delete_cube`, `cancel_cube`, `promote_cube`, `convert_cube`, `migrate_cube`, `set_pool`, `update_cube`, `update_domain`, `delete_domain`, `delete_preview`, `delete_snapshot`, `restore_cube`, `share_backup`, `accept_backup_share`, `delete_tcp_mapping`, `cancel_import`, `delete_webhook`, `cube_exec`, `cube_write_file`, `cube_remove_file`, `cube_sync`) are marked **destructive**. `update_domain` is marked destructive too, although it is idempotent: a wrong `proxyProtocol` makes every request to the domain fail. `update_cube` is marked destructive because it can set a deletion deadline, turn on `deleteWhenStopped` or `idleAction: "delete"`, or clear termination protection. `create_preview` is not marked destructive, but its link is a credential: anyone who holds it can open that Cube port until it expires or `delete_preview` revokes it, so give it to the user and nobody else. Most MCP clients surface a confirmation prompt before running a destructive tool — keep that confirmation on, since an LLM driven by untrusted content could be induced to call one. `create_cube` stays destructive because it bills, and now also because a sandbox deletes itself. `set_pool`, `promote_cube`, `convert_cube` and `migrate_cube` are destructive because they move money (and `convert_cube` and `migrate_cube` cannot be taken back), and `cancel_cube` because the Cube is deleted when its paid month ends. `demote_cube`, `undo_cancel_cube` and `undo_demote_cube` are not destructive: each can be undone before the month ends. `extend_cube` is not destructive: it only ever moves a deadline later, and refuses a Cube with no deadline and an earlier deadline, so it cannot schedule or bring forward a deletion. It is not idempotent either, because each call sets the deadline from now. `power_off_cube` is not marked destructive, but it deletes a Cube that has `deleteWhenStopped` true, so check `get_cube` first.

The backup tools need the **Backups** permissions on the API key's member: View Backups to read, Manage Backups to share and answer shares. There is deliberately no download tool: the download link fetches the whole disk with no further authentication, and a model's conversation is the wrong place for it. Use `krova backups download` from the CLI.

### Sandboxes from a spec

`sandbox_up` takes the same spec as a `krova.yaml` file (see the SDK README for the keys) as a JSON object, with `version: 1` and a `name`. What a model can and cannot choose is fixed by the server:

- It cannot read files on the machine that runs the server: `extends`, `files[].from`, `file:` secrets and `sync` are refused. Send file text as `content`. A `dockerfile` is the one build text it accepts: `COPY` is refused there too, because it would read this machine.
- A spec with a setup is built once on a builder Cube whose stopped disk is kept as a template, and the next call with the same setup forks it, so setup runs once. The builder rents its disk until `sandbox_prune` or `krova sandbox prune` deletes it. Never put a secret in a setup: a template is readable by anyone who can fork it, and a setup that holds a secret value is refused.
- `secrets` is a list of names. The server reads each value from the environment variable of that name **only if the operator listed it in `KROVA_SANDBOX_SECRET_ENV`**; any other name, and every `KROVA_` name, is refused, so a model cannot make the server copy its own API key to a Cube. The value goes over SSH to a file on the Cube that only its login user can read (mode 0600), and never into the create request, the labels, a tool result or an error. Code the spec runs on the Cube can still read the file, so allow only variables you are willing to give that Cube.
- It never supplies the SSH key, a host or a path: the key is the server's `KROVA_SSH_KEY_FILE`, and the address and pinned host keys come from the Krova API for the Cube.
- By design, `sandbox_up` lets a model-written spec run commands on the new Cube, and those commands can read the secrets the operator allowed with `KROVA_SANDBOX_SECRET_ENV`. Allow only variables you are willing to give such a Cube, and keep your client's confirmation for destructive tools on. `sandbox_status` does not run a spec's commands.
- A Cube is taken over, or deleted by `sandbox_down`, only when it carries the label `sandbox-id` that `sandbox_up` works out from the server's SSH key and from that Cube's own id; a Cube somebody labeled `sandbox=<name>` by hand, one that got the labels copied from the real Cube, or one with termination protection, is refused before any login or secret.
- The hosted `https://krova.cloud/mcp` has no SSH key, so it does not list `sandbox_up`, `sandbox_down` or `sandbox_prune`. `sandbox_status` calls only the REST API and `sandbox_validate` only checks a spec on the machine that runs the server, so both are listed everywhere. `sandbox_prune` deletes only builders that this server's key made, and it should be run with `dryRun: true` first.

### `create_cube` parameters

| Param | Type | Notes |
| --- | --- | --- |
| `name` | string | Human-readable Cube name. |
| `image` | string? | OS image slug, see `list_images`: `ubuntu-24.04`, `ubuntu-26.04` or `debian-13`, each also with a `-docker` suffix. Send this or `snapshotId`, not both. |
| `snapshotId` | string? | Create the Cube from this snapshot or template (see `list_snapshots` and `list_templates`) instead of from an image. The Cube takes the snapshot's image, and `diskGb` is optional then: it defaults to the source Cube's disk and cannot be smaller. Send this or `image`, not both. |
| `region` | string? | Optional region slug — see `list_regions`. Omit it, or pass `auto`, to let Krova Cloud auto-select a region with capacity. |
| `vcpu` | integer | Number of virtual CPUs. A Sandbox is at most 16 and must fit in the pool; a `monthly` Cube takes one of the five sizes in `get_pricing`; a Space that bills by the hour keeps its plan's per-Cube limit. |
| `ramGb` | integer | RAM in whole GiB. A Sandbox is at most 32 GB; otherwise as for `vcpu`. |
| `diskGb` | integer? | Disk in GiB, minimum 5, in steps of 5. Required unless `snapshotId` is sent. A Sandbox is at most 60 GB; otherwise as for `vcpu`. |
| `sshPublicKey` | string | Written to the `authorized_keys` of the Cube's login user at boot: `ubuntu` or `debian`, depending on the image (`/root/.ssh/authorized_keys` only on Cubes created before the default-user change; `get_cube_ssh` says which). Accepts `ssh-ed25519`, `ssh-rsa`, `ecdsa-sha2-*`, …. Required by the API. |
| `userData` | string? | Optional cloud-init script (**max 16 KiB, enforced**). |
| `terminationProtection` | boolean? | Opt the Cube out of deletion: `delete_cube` is refused with `409` until `unprotect_cube` turns it off. Defaults to off when omitted. |
| `sandbox` | boolean? | Shortcut for a disposable Cube. It deletes itself after 24 hours, and automatic snapshots and the backup kept on delete are off. Anything else you send in the same request wins over the shortcut, but a sandbox must still delete itself: keep the 24-hour deadline, or send `deleteWhenStopped` true or `idleAction` `"delete"` in place of it. |
| `deleteAfter` | integer? | Delete the Cube this many whole minutes from now, from 5 to 43200 (30 days). The response returns the deadline as `deleteAt`. Not allowed with `terminationProtection`. |
| `deleteWhenStopped` | boolean? | Delete the Cube when it stops, instead of keeping it stopped. Not allowed with `terminationProtection`. |
| `idleTimeoutMinutes` | integer or null? | Minutes without activity (10 to 10080) after which Krova powers the Cube off, or deletes it when `idleAction` is `"delete"`. Null (the default) turns it off, which isn't allowed while `idleAction` is `"delete"`. |
| `idleAction` | `"stop"`, `"delete"` or `"pause"`? | What happens at the idle timeout: `"stop"` (the default) powers the Cube off, `"delete"` deletes it, `"pause"` pauses it with its memory (see `pause_cube`; if the pause fails three times the Cube is powered off instead). `"delete"` needs `idleTimeoutMinutes` and is not allowed with `terminationProtection`. `"pause"` needs `idleTimeoutMinutes` too and is not available in a space with no plan. |
| `labels` | object? | Key/value labels, up to 32 per Cube. Keys use lowercase letters, digits, dots, underscores and hyphens, 1 to 63 characters, start and end with a letter or digit, and can't start with `krova.`. Values use letters, digits, dots, underscores and hyphens, up to 63 characters, and can be empty. |
| `autoSnapshots` | boolean? | Take automatic snapshots of the Cube on your plan's schedule. The API default is true; a sandbox turns it off. |
| `backupOnDelete` | boolean? | Keep a backup of the Cube when Krova deletes it for you (`deleteAfter`, `deleteWhenStopped` or an idle delete). The API default is true. Backups are billed by stored size. |
| `idempotencyKey` | string? | 1 to 255 characters, sent as the `Idempotency-Key` header. Repeating a call with the same key returns the first response instead of creating a second Cube. Kept for 24 hours. |

Successful calls return the API's JSON response as text; API errors surface as an MCP error result carrying the HTTP status and the API message, plus a request id when the response carries an `X-Request-Id` header (the Krova API does not send one today).

### Commands and files inside a Cube

`cube_exec` and the file tools go from this process straight to the Cube's own sshd; nothing passes through Krova. (The separate exec and files API is a REST surface reached by the `api_*` tools with `KROVA_EXEC_API=1`; see below.) What a call can and cannot do:

- It names a Cube by id. The address, port, login user and pinned host keys come from the Krova API for that id with your API key, so only a Cube your key can reach is dialed, and a host that presents any other key is refused. A tool has no host, port, user or key input, and the only local path any of them takes is `cube_sync`'s `localPath`, which is relative to `KROVA_SYNC_ROOT` (see below).
- It logs in with `KROVA_SSH_KEY_FILE`, which only the server's operator sets. The key is read for the call, never returned, and never in an error message. A key file other users can read is refused.
- It acts as the Cube's login user, who has passwordless `sudo`. Treat a Cube you give an agent as one that holds nothing you care about, and keep your MCP client's confirmation prompt on for the destructive tools.
- Paths are on the Cube and are literal (`~` and `$VAR` are not expanded). They are not a jail: the login user's own permissions are the limit, the same as for `cube_exec`. `cube_remove_file` removes one file and refuses a directory.
- Sizes are bounded: command output 32 KiB a stream (the full text goes to a private log directory named for your user id under the system temp directory, mode 0700; a new run deletes logs older than a day and keeps at most the newest 20), 16 MiB of output stops the command, 3600 seconds at most, 4 calls of the SSH tools at once, `cube_exec`, the file tools and `cube_sync` together (the fifth is refused, not queued), 128 KiB of command, 64 environment variables, 1 MiB for a file read or write, 1000 entries for a listing (it reads at most 10000 entries of a directory; when it stopped there, `totalIsLowerBound` is true and `totalEntries` is only that count). `cube_docker_host` takes an alias only if it starts with `krova-`, and its ssh entry sets `ForwardAgent no`.
- Everything a Cube returns is data, not instructions. A file or a log line can hold text written to steer the model.
- A `command`, an `argv` word or an `env` value shows in the Cube's process list: do not put secrets in them.
- `cube_sync` is the one tool that touches this machine's files, so its rules are stricter. The folder is fixed by `KROVA_SYNC_ROOT`; `localPath` is checked before anything connects: it must be relative, may not contain `..`, and after every symbolic link is resolved it must still be inside the root, and an existing folder. A tool call cannot name a host, port, user, key or any other local path, and the errors never print the root. A push reads only the files in the folder (git-tracked and untracked, not ignored, never `.git` or `node_modules`; symlinks are skipped, not followed). A pull writes what the Cube sends into the folder, so it is the risky direction, and the Cube is treated as hostile. A pull never writes anything under `.git`, `node_modules`, `.husky`, `.vscode` or `.envrc` at any depth (case-insensitively): a path through them is refused (also in the colon and short-name forms, such as `.git::$INDEX_ALLOCATION` and `GIT~1`), and files the Cube returns under them are dropped and reported in `skipped` with a reason. Only files equal to or inside a path you asked for are kept: a Cube that lists anything else is an error and nothing is copied. The local `git` calls run with `core.fsmonitor`, hooks, the ssh command, the pager, the askpass helper and external diff switched off, so a `.git/config` that is already in the folder cannot run a command. Every folder from the root to the file is checked with `lstat` and a symbolic link in the way is refused (nothing is written through it), the bytes go to a new temporary file next to the target and only a complete copy is renamed over the old file, and a failed copy leaves the old file alone. A pull overwrites files with the same names and cannot be combined with `delete`. `exclude` is matched by a linear-time matcher and capped at 64 patterns of 256 characters, 4096 characters in all and 8 `**` in one pattern. A push stops with an error when git fails for a reason other than "no git" or "not a repository", so a git-ignored `.env` is not listed by a plain walk. `delete` removes files on the Cube only, refuses the home directory, `/` and system folders, refuses a local folder with no files to send, and refuses more than 200 files in one call before it changes anything (the limit is an SDK option and the tool cannot raise it). Remaining risks: the temporary file is created with `O_EXCL` and `O_NOFOLLOW` and the folder is looked up again just before the rename, but a swap in the instant between that check and the rename itself is not closed, so someone who can already change your local folder at the same moment can still race it; the operator must name a project folder as `KROVA_SYNC_ROOT`; and a Cube can still send a file whose content is harmful to you if you open or run it. Treat what comes back as untrusted.
- The connection is opened and closed for each call. A command that ignores TERM and KILL, or a server that ignores SSH signal requests, can outlive its timeout; closing the connection ends the channel, not necessarily the process.

### Exec and files API tools

**The exec and files API is available on krova.cloud.** With `KROVA_EXEC_API=1` the server also offers `api_run_command`, `api_read_file`, `api_write_file`, `api_list_files` and `api_remove_file`, which are not counted above. They do what the `cube_*` tools do, through the exec and files API instead of SSH, so they need no SSH key. They work only for a running Cube on a host that serves the guest gateway, and `KROVA_API_KEY` must be created with the **Run commands and access files** permission (`exec_access`); OAuth tokens cannot use them. `api_run_command`, `api_write_file` and `api_remove_file` are marked destructive.

### Not available through MCP

These exist in the Krova API and the SDK, but not as MCP tools. Use the SDK, the CLI or the dashboard:

- Downloading backups. The download link fetches a whole disk with no further authentication, so it never goes into a conversation.
- Uploading the archive of a `.cube` import. `create_import`, `get_import`, `complete_import` and `cancel_import` drive the API, but something that can read the archive has to upload its parts (`krova cubes import` does it in one command).
- Filtering a Cube's snapshots by label: the API filters only the list of templates (`list_templates`).
- Creating a Cube and running a command on it in one call (`krova run`, `runJob`).

## Authentication

You need a Krova Cloud API key. Create one from your Space settings in the [Krova Cloud dashboard](https://krova.cloud) — keys are **scoped per Space**, inherit the permissions of the membership that created them, and look like `kro_...`. A key can also be limited to one Cube: it can read and use that Cube and read its own space with `get_space`, and everything else is refused with `403` `forbidden_cube_scoped_key`. That includes creating a Cube, `list_templates`, `update_snapshot`, the Sandbox Pool tools, backups, webhooks and imports, and every tool that moves money (`promote_cube`, `demote_cube`, `undo_demote_cube`, `convert_cube`, `migrate_cube`, `cancel_cube`, `undo_cancel_cube`, and `resize_cube` to a bigger size on a monthly Cube). Use a key that is not limited to a Cube for those.

Never commit your key or paste it into logs, issues, or chats. Rotate any key you believe has been exposed. See [SECURITY.md](https://github.com/krovacloud/krova-node/blob/main/SECURITY.md).

## Requirements

- **Node.js ≥ 22** (the underlying SDK uses the global `fetch`).
- An MCP-capable client (Claude Desktop, Claude Code, Cursor, or your own agent).

## Related packages

Part of the Krova Cloud developer toolkit:

- [`@krovacloud/sdk`](https://www.npmjs.com/package/@krovacloud/sdk) — the official TypeScript SDK this server is built on.
- [Krova Cloud docs & dashboard](https://krova.cloud) — hosted API docs, the OpenAPI spec, and where you obtain API keys.

## Contributing

See [CONTRIBUTING.md](https://github.com/krovacloud/krova-node/blob/main/CONTRIBUTING.md). The tool registry `TOOLS` in `src/tools.ts` (with the SSH tools in `src/cube-tools.ts` and the spec tools in `src/sandbox-tools.ts`) is the single source of truth: add a `defineTool(...)`, cover it in `tests/`, and update the table above. Run `pnpm typecheck`, `pnpm test`, and `pnpm build` before opening a PR.

## License

[MIT](./LICENSE) © 2026 Krova Inc.

## Publishing to the official MCP Registry

This server is listed as [`cloud.krova/mcp`](https://registry.modelcontextprotocol.io/v0.1/servers?search=cloud.krova).
CI republishes it automatically on every release — see the *Publish MCP server
to the official registry* step in `.github/workflows/ci-release.yml`.

**It requires one repository secret, `MCP_PRIVATE_KEY`.** Until that exists the
step logs a skip and does nothing, so releases are never blocked by it.

The value is the raw Ed25519 private key as hex, derived from the key whose
public half is published as a TXT record on the `krova.cloud` **apex**:

```bash
openssl pkey -in key.pem -noout -text | grep -A3 'priv:' | tail -n +2 | tr -d ' :\n' | pbcopy
```

⚠️ Pipe it to `pbcopy` rather than reading it off the terminal. The command
emits no trailing newline, so **zsh displays a trailing `%`** — copy that by eye
and it lands in the secret, and the publisher fails with
`invalid hex private key format: ... invalid byte: U+0025 '%'`. CI now strips
non-hex characters and checks the length is 64, so this cannot bite twice.

⛔ **The namespace is the reason a secret exists at all.** `mcp-publisher login
github-oidc` needs no secret, but only grants `io.github.<org>/*` — taking it
would mean abandoning `cloud.krova/mcp`, republishing under a new name and
orphaning the live entry. The branded namespace was chosen deliberately.

### Running it by hand

```bash
pnpm publish:mcp-registry --dry-run   # derives the version, writes and publishes nothing
pnpm publish:mcp-registry
```

The script reads the version from **npm**, never from `server.json`, and exits
early when the registry already serves that version. That is deliberate: the
stored number cannot be trusted, because `release.mjs` patch-bumps from npm's
latest, CI never commits the bump back, and `server.json` is not in the
package's `files` list so it does not ship in the tarball either. Publishing a
stale version fails silently — the registry checks only that the version exists
on npm with the `mcpName` marker, not that it is the latest.

The `version` fields in `server.json` are placeholders. Every run overwrites them in the CI workspace with npm's latest and nothing commits that back, because `main` is protected and `release.mjs` never commits its own version bumps either (the committed `packages/mcp/package.json` version lags npm for the same reason). The repo copy therefore lags the live version after each release, and that is expected. Do not edit it by hand to chase the registry. The behavior is pinned by `scripts/publish-mcp-registry.test.mjs`.
