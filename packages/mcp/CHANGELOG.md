# Changelog

All notable changes to `@krovacloud/mcp` are documented here. The format is based on
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and this project
adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## 0.8.1

Every merge to `main` publishes a patch, so this entry ships in the next patch of 0.8.

### Fixed

- The `list_*` tools keep returning every item now that the API returns 10 a page by default: the SDK list methods read every page at 100 a page, and `list_webhooks` now uses `client.webhooks.list` instead of one unfiltered raw request so it walks every page too.
- `list_previews` no longer says "at most 200"; `accept_backup_share` drops the retired `destination_pool_full` refusal and says a kept backup is billed per GB-month and is not counted against the Sandbox Pool disk.

## 0.8.0

### Added

The exec and files API is available on krova.cloud. It needs an API key created with the Run commands and access files permission (`exec_access`), OAuth tokens cannot use it, and the Cube must be running on a host that serves the guest gateway. Where it is not available, these calls reject with a `KrovaError` that says why; SSH works as before.

- With `KROVA_EXEC_API=1`: `api_run_command`, `api_read_file`, `api_write_file`, `api_list_files` and `api_remove_file`, which use the exec and files API and need no SSH key, with an API key that has the Run commands and access files permission. The `cube_*` tools are unchanged.

### Fixed

- The `create_preview` description and the README list port 2826 with the ports a preview refuses (22, 2019, 2822, 2823, 2824, 2825 and 2826), matching the API.

## 0.7.7

Every merge to `main` publishes a patch, so this entry ships in the next patch of 0.7.

### Fixed

- `sandbox_up` resumes a paused sandbox instead of waiting until it times out. A refused resume (`host_full`, `pool_full` and the like) is reported with its code.

## 0.7.1

Every merge to `main` publishes a patch, so this entry ships in the next patch of 0.7. It also moves the server to the SDK patch that stops a `503` from repeating a call that creates a Cube or moves money.

### Changed

- Tool descriptions, the tool title "Promote Sandbox To Monthly", the README, `server.json` and the skill say "Sandbox" and "Sandboxes" where they said "Sandbox Cube" and "Sandbox Cubes". Tool names, arguments, error codes and field names are unchanged.

### Fixed

- Tool descriptions and the README follow the live model. Nothing says the pools are about to launch (`get_pricing`, `get_space`, `get_pool` and `create_cube` did), `power_off_cube` and `pause_cube` say that a Sandbox Cube gives its vCPU and RAM back to the pool while its disk still counts against it and a monthly Cube keeps its monthly price (they said a paused Cube was billed for storage only, and that powering off saves money), "the Free plan" is "a space with no plan", and `create_cube` no longer lists `stopped_limit` as a create refusal (it comes from a stop, a pause or a start).
- `wake_cube`, `resume_cube`, `power_off_cube` and `pause_cube` name the refusals the billing rails give them (`pool_full`, `capacity_full`, `no_pool`, `no_plan`, `stopped_limit`, and `monthly_cube_unpaid` for a monthly Cube stopped for an unpaid renewal). `resize_cube` says a bigger monthly Cube is charged the price difference at once, needs `billing.manage` and is refused for a key limited to one Cube. Every tool that moves money says a key limited to one Cube gets `403` `forbidden_cube_scoped_key`, and the README says which tools those are. `create_cube` gives the real size bounds of a Sandbox Cube (16 vCPU, 32 GB RAM, 60 GB disk) in place of "16 vCPU, 32 GB, 100 GB, raisable for your space".
- `get_pricing` says the hourly rates in its answer are the prices of legacy Cubes, so a model does not quote them to a new customer. `accept_backup_share` lists the `destination_*` codes, including `destination_pool_full`.

## 0.7.0 (2026-12-19)

This release is 0.7.0 (the SDK it depends on is 0.9.0, a breaking change).

### Added

- The Sandbox Pool and monthly Cube pricing (krovacloud/krova#995), 12 tools. Pool: `get_pool`, `get_pool_menu`, `get_pool_usage` and `preview_pool` (read-only; `preview_pool` is a POST that changes nothing) and `set_pool` (`vcpu`, `diskGb`, `requestId?`, `idempotencyKey?`; moves money, so destructive). Cube billing: `cancel_cube` (`keepBackup?`; deletes the Cube when its paid month ends, so destructive), `undo_cancel_cube`, `promote_cube`, `convert_cube` and `migrate_cube` (charge money or cannot be undone, so destructive), and `demote_cube` and `undo_demote_cube` (reversible, not destructive). `create_cube` takes `billing` (`pool` or `monthly`). `get_pricing` and `get_space` describe the new `pool`, `cubeSizes` and null `tier`.
- A failed call now reaches the model with its machine-readable code, and for a billing refusal the fields the API sent beside it: `Krova Cloud API error (409): <message> — code: pool_full — details: {...}`. Before, only the sentence was passed on, so a model could not tell `no_pool` from `pool_full` without parsing prose. An error with no code reads as before.
- The tools were checked against the OpenAPI document and a local mock. No tool is removed; `get_cube` and `list_cubes` return what the API returns, which has no `costPerHour`, and no `maxConcurrentCubes` on a plan.

- Pause and previews. `pause_cube` and `resume_cube` (`cubeId`, `idempotencyKey?`) pause a running Cube with its memory and resume it. `list_previews`, `create_preview` (`cubeId`, `port`, `ttlSeconds?`, `mode?`, `idempotencyKey?`), `get_preview` and `delete_preview` (revoke) make and manage private links to a Cube port. The link is returned once and is a credential, so the description tells the model to give it to the user only. `idleAction` on `create_cube` takes `pause` as well as `stop` and `delete`, and `wake_cube` says that a paused Cube needs `resume_cube`.

- REST operations the server lacked: `get_space` (`GET /space`), `resize_cube` (`vcpu?`, `ramGb?`, `diskGb?`, at least one), `set_cube_ssh_port` (`cubePort`, the port inside the Cube), `update_snapshot` (`isTemplate?` and `labels?` in one request), `update_cube` (one PATCH for `name`, `labels`, `idleTimeoutMinutes`, `idleAction`, `sandbox`, `deleteAfter`, `deleteWhenStopped`, `autoSnapshots`, `backupOnDelete` and `terminationProtection`; marked destructive because it can schedule a deletion) and the four import operations `create_import`, `get_import`, `complete_import` and `cancel_import`. The API has no list of imports, and the tools upload nothing: the part URLs `create_import` returns are write credentials for the import's storage, so the description says to treat them as secrets. The backup download link is still not offered.

- `sandbox_validate` (`spec`, `lenient?`: checks a spec on this machine, with no API call and no key, and answers `{ valid, ... }`) and `sandbox_prune` (`keep?`, `maxTemplateAge?`, `dryRun?`: deletes the template builders this server's SSH key made; destructive, so it is listed only with `KROVA_SSH_KEY_FILE`). `packages/cli/parity-ssh.json` now names both.

- Fields the API had and the tools lacked: `autoSnapshots` and `backupOnDelete` on `create_cube`; `label` on `create_tcp_mapping`; `labels` on `list_templates`; `force` on `power_off_cube`; and on `create_domain` and `update_domain` the domain settings `securityHeadersMode`, `responseHeaderTimeoutSecs`, `maxRequestBodyMb`, `responseCompression`, `ipAllowList`, `ipDenyList`, `basicAuthUser` and `basicAuthPassword` (each needs the other), `corsConfig`, `responseHeaderOverrides` and `requestHeaderOverrides`, where `null` turns a setting off as in the API. There is no label filter on `list_snapshots`, because the API has none for a Cube's snapshots.

- `idempotencyKey` (1 to 255 characters, sent as the `Idempotency-Key` header) on `create_cube`, `delete_cube`, `power_off_cube`, `wake_cube`, `restart_cube`, `restore_cube`, `pause_cube`, `resume_cube`, `resize_cube`, `create_snapshot`, `create_domain`, `create_tcp_mapping`, `create_preview` and `share_backup`, so a retried call returns the first response instead of running twice.

- `KROVA_ALLOW_INSECURE_BASE_URL` (`1`, `true` or `yes`): lets `KROVA_BASE_URL` be an `http://` URL to a host that is not loopback. Since the SDK now refuses that unless `allowInsecureBaseUrl` is set, a server pointed at such a URL stops at start-up without it. `loadConfig` returns `allowInsecureBaseUrl` and `createClient` passes it on.

- Commands and files inside a Cube, over the Cube's own SSH: `cube_exec` (`command` or `argv`, `cwd?`, `env?`, `timeoutSeconds?`), `cube_read_file` (`path`, `maxBytes?`), `cube_write_file` (`path`, `content`, `createParents?`), `cube_list_files` (`path?`, `maxEntries?`) and `cube_remove_file` (`path`), each with `spaceId?` and `cubeId`. They log in with `KROVA_SSH_KEY_FILE` (and `KROVA_SSH_KEY_PASSPHRASE`), set in the server's environment, and `createServer` lists the five that need it only when `sshKeyFile` is configured (a server given an API credential and no key never offers them): a tool has no host, port, user, key or local path input, the address and pinned host keys come from the Krova API for the Cube id, and a key file other users can read is refused. Output is capped at 32 KiB per stream with the full text in a private log directory, a command stops at its timeout or at 16 MiB of output, and a file read, write or listing is bounded. `cube_exec`, `cube_write_file` and `cube_remove_file` are marked destructive. `cube_remove_file` refuses a directory.

- `cube_docker_host` (`cubeId`, `identityFile?`, `knownHostsFile?`, `alias?`): the `DOCKER_HOST` url, an ssh config entry and the pinned known_hosts lines for running a local `docker` on a Cube's engine. It writes nothing and needs no key. The alias must start with `krova-`, and the entry says `ForwardAgent no`.

- Safety limits on the SSH tools, from a security review: at most 4 `cube_exec` calls run at once (more are refused); the exec log folder is `<tmp>/krova-mcp-<uid>`, a new run deletes logs older than a day and keeps the newest 20, and a late chunk from a command that outlived its stop is no longer written to a closed log file; `cube_list_files` reads at most 10000 entries of a directory and says `totalIsLowerBound` when it stopped there; `cube_sync` takes at most 64 `exclude` globs of 256 characters, never writes under `.git`, `node_modules`, `.husky`, `.vscode` or `.envrc` on a pull, does not follow a symbolic link in the local folder, and refuses `delete` with nothing to send or with more than 200 files to remove.

- `cube_sync` (`cubeId`, `localPath?`, `remotePath`, `exclude?`, `delete?`, `pull?`): copies a folder from this machine to a Cube over its own SSH, sending only the files whose SHA-256 changed (the engine of `shell.files.sync` in `@krovacloud/sdk/ssh`), or with `pull` copies result files back. The local folder is fixed by the new environment variable `KROVA_SYNC_ROOT`, an absolute path; `localPath` is relative to it and is refused, before anything connects, when it is absolute, contains `..`, does not exist, or resolves outside the root once symbolic links are followed. A tool call cannot name a host, port, user, key or any other local path. It logs in with `KROVA_SSH_KEY_FILE` like the other SSH tools, and `createServer` lists it only when both the key and `KROVA_SYNC_ROOT` are configured (the hosted server never offers it). `delete` refuses the home directory, `/` and system folders; `pull` refuses a path under `.git`, `node_modules`, `.husky`, `.vscode` or `.envrc` (any depth, any letter case, and the colon and short-name forms such as `.git::$INDEX_ALLOCATION` and `GIT~1`), keeps only files that are equal to or inside a path you asked for (a Cube that lists anything else is an error and nothing is copied), reports the files it left out with a reason in `skipped`, and cannot be combined with `delete`. `exclude` is also refused at the schema when it has more than 4096 characters in all or more than 8 `**` in one pattern. A push stops with an error when git fails for a reason other than "no git" or "not a repository", instead of listing a git-ignored `.env`. Marked destructive. Live-tested against real Cubes at 0410870 and 78d1020; the connection changes since (keepalive, close timeout, lost-connection handling, DNS last resort) are not live-tested. There is no MCP tool that creates a throwaway Cube and runs a command on it (`krova run`, `runJob`): that is left out on purpose.

- The README said the server has 38 tools, and the code had 39. It now has 46 (40 without `KROVA_SSH_KEY_FILE`, 45 with the key but without `KROVA_SYNC_ROOT`).

- Create from a snapshot and templates. `create_cube` takes `snapshotId` (a snapshot or template) in place of `image`: it sends exactly one of the two and refuses both, or neither, before calling the API, and `diskGb` is optional with a snapshot (it defaults to the source Cube's disk and cannot be smaller) but still required with an image. `list_templates` (`spaceId?`) lists the Space's templates and is read-only; a template is deleted with its source Cube, so each one names the Cube it came from. Not live yet: these need the krova-cloud change to be deployed, and have not run against the live API.

- Sandbox options on `create_cube`: `sandbox`, `deleteAfter` (whole minutes, 5 to 43200, rejected by the schema outside that range), `deleteWhenStopped`, `idleTimeoutMinutes`, `idleAction` and `labels`. The description says a sandbox deletes itself, and the tool keeps `destructiveHint: true`. `idleTimeoutMinutes` is new here, because `idleAction: "delete"` needs it.

- `extend_cube` (`cubeId`, `deleteAfter`): moves a Cube's delete deadline later, to that many minutes from now. It reads the Cube first and refuses, sending nothing, a Cube with no deadline and a deadline that would be earlier, so it cannot schedule or bring forward a deletion. Not destructive, and not idempotent: each call sets the deadline from now.

- `power_off_cube`, `get_cube` and `list_cubes` say that a Cube with `deleteWhenStopped` true is deleted, with its disk, when it is powered off. A `labels` object with a `__proto__` key is rejected instead of being dropped. `idleTimeoutMinutes` accepts `null`.

- `labels` on `list_cubes`: only Cubes that have every label, exactly (up to 10 pairs).

- Backup tools: `list_backups`, `get_backup`, `share_backup`, `list_backup_shares`, `accept_backup_share`, `decline_backup_share` and `cancel_backup_share`. `share_backup` and `accept_backup_share` are marked destructive, so a client asks before handing a copy of a disk to another space or adding a storage bill. There is deliberately no download tool: the presigned link fetches the whole disk with no further authentication and must not land in a model transcript. Use the CLI or SDK for downloads.

- `proxyProtocol` (`v1`, `v2` or `off`) and `confirmMixedProxyProtocol` on
  `create_domain` and `update_domain`.

- The server info now carries the Krova logo (`icons`) and `websiteUrl`, so MCP clients that display server icons show Krova's.
- Every tool now declares `readOnlyHint`, `destructiveHint` and `openWorldHint` explicitly. `create_domain`, `create_snapshot`, `create_tcp_mapping` and `create_webhook` are marked not destructive (a missing `destructiveHint` means destructive under the MCP spec), and `update_domain` is marked destructive because it overwrites existing settings.

- `sandbox_up`, `sandbox_down` and `sandbox_status`: a sandbox Cube from a krova.yaml spec given as a JSON object. `sandbox_up` creates the Cube or finds it by its label `sandbox=<name>`, writes env and secrets over SSH and runs the setup, create, start and ready steps; it is listed only when `KROVA_SSH_KEY_FILE` is set, so the hosted `krova.cloud/mcp` (which has no key) does not offer it. `sandbox_down` needs the key as well (it deletes only a Cube whose `sandbox-id` this key works out for that Cube) and is listed only with it; `sandbox_status` calls only the REST API and is always listed, and also checks `ready` and `ports` when the server has a key and the call carries the spec. A spec from a model cannot read files on the server (`extends`, `files[].from`, `file:` secrets and `sync` are refused), a secret name resolves only from an environment variable the operator allowed with the new `KROVA_SANDBOX_SECRET_ENV` (never a `KROVA_` one), and no secret value is in a result or an error. New setting: `KROVA_SANDBOX_SECRET_ENV`. `sandbox_status` never runs the command or URL of a `ready` step (only `ports` and a `ready` of kind `port`), so it stays read-only. `sandbox_down` never touches a Cube with termination protection, changes nothing when more than one Cube carries the label, and leaves a Cube that this key's `sandbox_up` did not make (also one that only got the labels copied onto it); `sandbox_up` refuses a protected Cube or one without the `sandbox-id` label.

### Changed

- `region` is optional: omitting it, or passing `auto`, lets Krova choose any region with capacity.

- README: the `KROVA_SSH_KEY_FILE` row said the server hides "those eight tools" and left out `sandbox_prune`; it now names all nine. The other counts (66 tools, 57 without a key, 65 without `KROVA_SYNC_ROOT`, 26 read-only, 20 destructive, 14 with `idempotencyKey`) were checked against the registry and are right; a test now keeps the first three and the read-only and destructive lists in step.
- The `pause_cube` description said the answer shows the Cube still `running` with operation `"pausing"`. It reads `state` `stopping` with operation `"pausing"` (the Cube is claimed before the answer), and a failed pause puts the Cube back to `running`, or ends it `stopped` when it keeps failing.
- Bug: `list_cubes` returned one page of 10 Cubes, so for a Space with more than 10 Cubes an agent saw only the first 10. It now returns every Cube, reading all pages (`{ cubes }`), and takes `page` and `limit` to read a single page and get its `pagination`. This needs `@krovacloud/sdk` 0.6.0.
- The `pause_cube` description said a `404` means pausing is not available on the platform. Pausing is live for every Space, so a `404` now means the Cube or Space was not found; a server that cannot pause still answers `409` (`pause_not_available`).
- `create_cube` accepts a disk of 5 GiB (minimum lowered from 10 GiB; steps of 5 are unchanged).
- README: the tool table now lists every registered tool (37), including the termination protection and webhook tools it had been missing.
- Docs: README covers the remote server at https://krova.cloud/mcp.
- `update_domain` takes `originScheme` or `proxyProtocol` (at least one), so it
  can change one setting without touching the other.
- The `originScheme` description no longer says it is verified against the Cube
  before it applies: the API now applies it as saved.
- Dependencies: `@modelcontextprotocol/sdk` 1.30.0 to 1.32.2 and `zod` 4.4.3 to 4.6.7. The server uses stdio only, so the SDK's HTTP redirect and OAuth changes do not apply.
- The `create_preview` description and the README now list port 2825 with the ports a preview refuses (22, 2019, 2822, 2823, 2824 and 2825), matching the API.



## 0.3.2

### Changed

- Docs-only republish: README tool count corrected to 23, `get_domain_records`
  added to the tool table and the read-only list. No code change.

## 0.3.1

### Changed

- Automated patch republish (2026-08-27, PR #46): the package is now built with
  **tsdown** (replacing the unmaintained tsup) and formatted with **oxfmt**
  (replacing Prettier). No tool or behavior change.

## 0.3.0

### Added

- `get_domain_records` — the DNS records a domain needs, each with its live
  state, so an agent can answer "what DNS do I add?" and check progress.
- `create_domain` now returns the records alongside the domain, and its
  description tells the agent to relay them verbatim.

## 0.2.2

### Changed

- Republished to validate the automated release pipeline. No code changes.


## 0.2.1

### Changed

- Reworded the resource-cap descriptions to not reference internal tooling.
## 0.2.0

### Added

- 10 new tools covering a Cube's attached resources: `list_domains` /
  `create_domain` / `delete_domain`, `list_snapshots` / `create_snapshot` /
  `delete_snapshot` / `restore_cube`, and `list_tcp_mappings` /
  `create_tcp_mapping` / `delete_tcp_mapping`. Deletes and `restore_cube`
  (which replaces the disk) are marked **destructive** so clients gate them
  behind confirmation.
## 0.1.8

### Changed

- `create_cube` now documents the per-space default resource caps (16 vCPU /
  32 GB RAM / 100 GB disk, raisable for your space) and enforces the disk
  rule (minimum 10 GiB, in steps of 5), so an assistant is less likely to
  request an invalid size.

## 0.1.7

### Fixed

- The server now starts correctly when launched via `npx -y @krovacloud/mcp`
  (or any `.bin` symlink). The entrypoint check compared unresolved paths, so
  under `npx` it never matched and the server started without serving.

## 0.1.6

### Changed

- Re-homed into the **krova-node** monorepo. The source now lives at
  `github.com/krovacloud/krova-node` — this release restores npm provenance and
  the correct repository link (the previous per-package repo was made private).

## 0.1.3 - 2026-07-02

### Added

- **MCP tool annotations** on every tool (`readOnlyHint` / `destructiveHint` /
  `idempotentHint` / `openWorldHint`). Read tools (`list_cubes`, `get_cube`,
  `list_regions`, `list_images`, `get_pricing`) are flagged read-only;
  `create_cube` and `delete_cube` are flagged **destructive** so MCP clients can
  require human confirmation before executing them — the spec-standard guard
  against a prompt-injected model firing a destructive call on untrusted input.

### Changed

- **Enforced the documented 16 KiB `userData` cap** in the `create_cube` schema
  (previously the "max 16 KB" was only described, not validated) so an oversized
  or injected cloud-init payload is rejected at the boundary instead of forwarded.
- Tightened `create_cube` input bounds: string fields (`name`, `image`,
  `region`, `sshPublicKey`) carry length ceilings, and `vcpu`/`ramGb`/`diskGb`
  are integer-and-max-bounded (generous client-side sanity ceilings; the Krova
  Cloud API remains authoritative on real tier/host limits).
- Sharpened the `delete_cube` / `create_cube` descriptions to state they are
  destructive/billable and should only run on explicit user intent.
- Bumped the MCP `serverInfo.version` advertised to clients to `0.1.3`.

## 0.1.2 - 2026-07-02

### Changed

- Consume the published [`@krovacloud/sdk`](https://www.npmjs.com/package/@krovacloud/sdk)
  from npm (`^0.1.1`) instead of the local `file:../krova-js` workspace link.
  No sibling checkout is needed to build or contribute.
- Overhauled the README to best-in-class: version/downloads/license/Node badges,
  a one-line pitch, a copy-paste **client setup** section with the exact MCP
  config for **Claude Desktop**, **Claude Code** (`claude mcp add` + `.mcp.json`),
  and **Cursor** (`.cursor/mcp.json`), a full **Tools reference** (all 9 tools with
  parameters + a `create_cube` field table), and **Authentication**, **Requirements**,
  and **Related packages** sections.
- Sharpened the package `description` and expanded `keywords`
  (`ai`, `llm`, `claude`, `cursor`, `anthropic`, `mcp-server`, `cubes`, …) for npm
  discoverability.
- Bumped the MCP `serverInfo.version` advertised to clients to `0.1.2`, matching
  the package version.

## 0.1.1 - 2026-07-01

### Changed

- Rebuilt against `@krovacloud/sdk` **v0.1.1**, which corrects the `Cube` type
  (`state` / `resources: { vcpu, ramGb, diskGb }` / `image`; the old
  `status` / `vcpus` / `imageId` and `spaceId` fields are gone). Tool handlers
  are pass-through and required no field-name changes; the `create_cube`
  handler already sent the nested `resources` shape. Test fixtures updated to
  the `state` field for accuracy. Still linked via `file:../krova-js` for
  workspace development (tracks `^0.1.1`).

## 0.1.0 - 2026-07-01

### Added

- Initial release: a Model Context Protocol (MCP) server for Krova Cloud,
  served over stdio.
- Tools for managing Cubes and browsing the catalog: `list_cubes`, `get_cube`,
  `create_cube`, `sleep_cube`, `wake_cube`, `delete_cube`, `list_regions`,
  `list_images`, `get_pricing`.
- Environment configuration: `KROVA_API_KEY` (required), `KROVA_BASE_URL`
  (optional), `KROVA_SPACE_ID` (optional default Space).
- Built on the official `@krovacloud/sdk` client and `@modelcontextprotocol/sdk`.

