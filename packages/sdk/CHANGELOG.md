# Changelog

All notable changes to `@krovacloud/sdk` are documented here. This project adheres to
[Semantic Versioning](https://semver.org/spec/v2.0.0.html) and the
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/) format.


## 0.11.0

### Added

- App-platform client: `client.appPlatform` (plus `client.apps`, `client.deployments` and `client.projects` shortcuts) covers the `/api/v1/spaces/{spaceId}` app-platform routes. Resource groups: `apps` (list/get/create/update/delete/start/stop/restart/rollback/usage/ports/logs), `mounts` (list/create/update/delete), `volumes` (list), `build` (estimate/purgeCache), `deployments` (list/listForApp/create/get/cancel/logs/buildLogs), `env` (list/write/set/unset/import), `spaceEnv` (list/write/set/unset), `domains` (list/add/delete/verify), `databases` (credentials/rotatePassword/external access/links), `backups` (list/create/get/download/log/delete/restore), `backupPolicies` (list/create/update/delete/run), `backupDestinations`, `templates` (catalogue/get/deploy/run/retryRun/cancelRun), `previews`, `schedules`, `usage`, `capacity`, `spendCap`, `usageScaling`, `accessTokens` and `files`. Cursor lists expose `listPage` plus an all-pages `list`, and writes accept `idempotencyKey`.
- App runtime logs via `client.apps.logs(spaceId, appId, { tail, afterLine, beforeLine, maxChars, since, until, service })`, returning structured lines and the page cursors; `deployments.logs` takes the same filters (minus `service`) and `deployments.buildLogs` reads the numbered build log page (`tail`, `afterLine`). `templates.deploy` accepts `databaseOnly` and `confirmRequires`, `templates.run` returns run inputs, and `templates.cancelRun` cancels a run with `{ confirm: true }`.
- Env contracts include `scope` (`runtime`/`build`/`both`) on `AppEnvKey` and `SpaceEnvKey`, `redeployRequired` on env reads and writes, and `secret`, `scope`, `secretFlags`, `scopeFlags` (plus `descriptions` for `spaceEnv`) on the write inputs.
- Exported types for those resources (`App`, `AppSummary`, `AppPort`, `AppMount`, `BuildEstimate`, `SpaceEnv`, `Deployment`, `DeploymentStep`, `DeploymentSourceDetail`, `DeploymentBuildLogs`, `AppLogs`, `AppLogsOptions`, `AppUsage`, `Project`, `AppBackup`, `AppBackupDownload`, `AppBackupLog`, `BackupPolicyRunResult`, `AppTemplateDetail`, `AppPreview`, `AppSchedule`, `CubeCapacity`, `SpendCapState` and the rest).
- App env export via `client.appPlatform.env.export(spaceId, appId, "dotenv" | "json")` (also exported `AppEnvExport`, `AppEnvExportFormat`): a names-only template with empty values.
- App previews accept `refType` `commit` or `pr`, optional `commitSha` (40-hex), per-preview `env` overrides (`WriteEnvInput`) and expose `commitSha`, `pullRequestNumber`, `pullRequestUrl` and `title` on `AppPreview`; create results also carry `updated`, `deploymentId` and `envKeys`. `DropAppSource` (`type: "drop"`) is part of `AppSource`; responses omit its upload `archiveKey`.
- The OpenAPI snapshot and generated types follow the final Cloud head: app create/update/preview request bodies and preview responses are documented; the snapshot adds `GET /spaces/{spaceId}/apps/{app}/env/export`, app metrics, database list/detail, docs search and workspace events, the `AppPlatformPricing`, `AppTemplate*` and `SnapshotTemplateList` schemas, and `Space.productMode`/`cube` and webhook event copy. `openapi-pending.json` lists the new ahead-of-deploy pointers.
- The app-platform routes are in the committed OpenAPI snapshot ahead of the API deploy (listed in `openapi-pending.json`); the helpers keep typed response shapes and the same auth, error mapping and retry policy.

## 0.10.1

Every merge to `main` publishes a patch, so this entry ships in the next patch of 0.10.

### Added

- `listPage(..., { page?, limit? })` on `backups`, `backupShares`, `templates`, `snapshots`, `domains`, `tcpMappings`, `webhooks` and `previews`, returning one page with its `pagination` envelope (the API now paginates those lists: default page 1, limit 10, max 100). `backupShares.listPage` returns each direction's pagination (`pagination.incoming` and `pagination.outgoing`). The page types are exported.

### Changed

- Every `list()` method on those helpers still resolves to the complete array: it requests 100 a page and walks `pagination.totalPages`, keeps filters such as `templates` labels on every page, deduplicates by id and throws on a failed page rather than returning part of the list. `backupShares.list()` walks both directions until the longer one ends. Before the API change, callers received the whole list in one response; none is truncated at the new default of 10.
- The OpenAPI snapshot and generated types follow the deployed krova-cloud audit API: the pagination parameters and response field on the eight list endpoints, the 429 responses on public catalog routes and Cube cancel/undo-cancel, and the updated idempotency-key and backup/pool descriptions. `openapi-pending.json` is empty because the live API now serves the snapshot.

## 0.10.0

### Added

The exec and files API is available on krova.cloud. It needs an API key created with the Run commands and access files permission (`exec_access`), OAuth tokens cannot use it, and the Cube must be running on a host that serves the guest gateway. Where it is not available, these calls reject with a `KrovaError` that says why; SSH works as before.

- `krova.guest(spaceId, cubeId)`: a client for the exec and files API, with `run`, `processes` and `files`. It works for a running Cube on a host that serves the guest gateway when the API key has the Run commands and access files permission; otherwise it rejects with `GuestUnavailableError` or a `KrovaError` that says why. `@krovacloud/sdk/ssh` is unchanged and nothing switches to the API by itself.

## 0.9.7

Every merge to `main` publishes a patch, so this entry ships in the next patch of 0.9.

### Fixed

- `sandboxUp` (and `Sandbox.create`) resumes a paused sandbox instead of waiting for the boot timeout, and waits out a pause that is under way. It never cold starts a paused Cube. A resume the API refuses (`host_full`, `pool_full` and the other billing codes) fails at once with the code and leaves the Cube paused.
- `runJob` resumes a paused Cube given as `cubeId`. A custom `RunJobClient` needs the optional `cubes.resume` for this; without it the job fails at once. The resumed Cube stays running and keeps billing after the job: it is not paused again.

## 0.9.1

Every merge to `main` publishes a patch, so this entry ships in the next patch of 0.9.

### Changed

- The README, the doc comments and the sandbox spec schema say "Sandbox" and "Sandboxes" where they said "Sandbox Cube" and "Sandbox Cubes". Names, types, error codes and field names are unchanged.
- The `ssh2` dependency moves from `^1.17.0` to `^2.0.0`. The `@krovacloud/sdk/ssh` entry (`connectCube`, `run()`, files, processes) behaves the same; it was checked against real OpenSSH servers. `ssh2` 2.0.0 needs Node 16 or newer (this package already needs 22), drops Pageant (Windows agent) support and no longer generates an ed25519 key whose public half cannot be read back. The `ssh2` 1.x line is no longer in this package's range, so an app that pins its own `ssh2` next to the SDK should move to 2.x too.

### Fixed

- A `503` on a call that creates a Cube or moves money (`cubes.create`, `pool.set`, `cubes.promote`, `cubes.convert`, `cubes.migrate` and `cubes.resize`) is no longer retried unless the call carries an `idempotencyKey` (or, for `pool.set`, a `requestId` in the body). A `503` does not prove the call did nothing, and a repeat could have created a second Cube or charged a monthly price or a pool increase twice. A `429` is still always retried, and a `503` on every other call is retried as before.
- `runJob` (and so `krova run` and `krovaRunJobTool`) sends an `Idempotency-Key` of its own with the one Cube it creates, so a repeat of that create after a `503` returns the first Cube and cannot make a second.
- The OpenAPI snapshot and the generated types follow the live spec again (the comments, the examples and `PricingPlan.limits.maxVcpus` and `maxRamMb` at 16 and 32768 on every plan). The type shapes are unchanged.
- The OpenAPI snapshot and the generated types follow the live spec again for the comments on `Space.plan.includedUsageUsd` and `includedUsageRemainingUsd`, which now call the amount plan credit and say that a Sandbox Pool, a Cube or a backup charge draws on it (the plan fee does not) and that unused credit is lost each month. The field names and types are unchanged.
- The OpenAPI snapshot and the generated types follow the live spec again for the wording "Sandbox Cube", which the API now writes as "Sandbox" in 27 descriptions and summaries. Only comments change; the type shapes, field names and enum values are unchanged.
- The docs no longer say the pools are about to launch. `catalog.pricing()` returns `pool` and `cubeSizes` filled in, a `billing` value on create and the pool routes work, and a paused or powered-off Sandbox Cube gives its vCPU and RAM back to the pool while its disk still counts against it.
- The rate limit text in the README follows the API: changes are limited to 600 a minute per space (a space that already ran hourly Cubes keeps its Running Cubes limit, never fewer than 10), reads are not limited, and a plan no longer sets a start and stop limit.
- The docs name the refusals that were missing: `stopped_limit` on a stop, a pause or a start, `monthly_cube_unpaid` on a start or a resume, the billing codes on a start and a resume, `cycle_ended` and a charge on a resize of a `monthly` Cube, and `403` `forbidden_cube_scoped_key` on every call that moves money.

## 0.9.0 (2026-12-19)

The package is below 1.0, so a breaking change moves the minor number.

### Breaking

- The OpenAPI snapshot and the generated types now describe the API as it is after the Sandbox Pool and monthly Cube pricing launch (krovacloud/krova#995). `Cube` no longer has `costPerHour`, and `PricingPlan.limits` no longer has `maxConcurrentCubes`: the API dropped both from every response at launch, with no deprecation period. `Cube` always has `billing` (`"pool"`, `"monthly"` or `"legacy"`), `monthlyPriceUsd`, `paidThrough` and `cancelAtCycleEnd`, which the API already sends. `Space.tier` is `string | null`: it is `null` for a space with no plan once the pools have launched.

### Added

- Sandbox Pool: `pool.get`, `pool.set`, `pool.menu`, `pool.preview` and `pool.usage` (`/spaces/{spaceId}/pool` and its `/menu`, `/preview` and `/usage`), with the types `PoolState`, `SetPoolInput`, `SetPoolResult`, `PoolMenu`, `PoolPreview` and `PoolUsage`. `Space.pool` (type `Pool`) is the space's pool, `null` with none. `catalog.pricing()` now returns `pool` and `cubeSizes` beside the plans.
- Monthly and pool billing of a Cube: `cubes.cancel`, `cubes.undoCancel`, `cubes.promote`, `cubes.demote`, `cubes.undoDemote`, `cubes.convert` and `cubes.migrate`, each taking `{ idempotencyKey }`, and `billing: "pool" | "monthly"` on `cubes.create`.
- `BillingRefusedError` (a `KrovaError`) for a `409` with one of `BILLING_REFUSAL_CODES`: `no_plan`, `no_pool`, `pool_full`, `capacity_full`, `stopped_limit`, `insufficient_funds`, `period_ended`, `cycle_ended`, `cancel_pending` and `cube_in_error`. `err.code` is typed as `BillingRefusalCode` and `err.details` holds the flat fields the API sends beside `code`. `CubeScopedKeyError` (a `KrovaError`) for a `403` `forbidden_cube_scoped_key`. Both are exported with `isBillingRefusalCode` and `CUBE_SCOPED_KEY_CODE`; `krovaErrorFrom` builds them, so every helper throws them. The shapes were checked against the OpenAPI document and a local mock.

### Changed

- `region` is optional: omitting it, or passing `auto`, lets Krova choose any region with capacity.

## 0.8.0 to 0.8.7 (2026-12-08 to 2026-12-12)

Every merge to `main` publishes a patch, so these entries span 0.8.0 (2026-12-08) to 0.8.7 (2026-12-12), and the entry for the `KrovaError.code` fix ships in 0.8.7. The version a given line first shipped in is in the npm registry history and the GitHub release notes, not recorded line by line here.

### Security

Found in a review of the sync engine, which treats the Cube as hostile:

- A pull never writes anything under `.git`, `node_modules`, `.husky`, `.vscode` or `.envrc`, at any depth and in any letter case (`PULL_BLOCKED`, `pullBlockedSegment`). A pull path through them is refused before any command runs, and files the Cube returns under them are dropped. Before, a pulled folder could bring a `.git/config` whose `core.fsmonitor` command a later `git ls-files` on that folder would run.
- Every local `git` call (`ls-files`, `check-ignore`) runs with `core.fsmonitor`, hooks, the ssh command, the pager, the askpass helper and external diff switched off on the command line, and with the environment variables that name a program removed.
- A pull no longer follows a symbolic link in the local folder. Each folder from the root to the file is checked with `lstat` and a link is refused; the bytes go to a new file made with `O_EXCL` and `O_NOFOLLOW` next to the target, and a finished copy is renamed over it (`writeLocalFile`, exported). Just before the rename the folder is looked up again, and a folder that now leads somewhere else, or a temporary file that is no longer the one that was made, cancels the write. A swap in the instant between that last check and the rename itself is not closed (it needs a local attacker who can write in the folder, and Node has no `renameat` on a folder handle). A copy that fails leaves the file that was there (it used to be truncated, then deleted).
- `exclude` globs are matched by a linear-time automaton, not a regular expression: `**a` repeated 14 times with `**b` used to take about 4 seconds on a 30-character path. At most 64 patterns of 256 characters, 4096 characters in all, and 8 `**` in one pattern (`MAX_EXCLUDE_PATTERNS`, `MAX_EXCLUDE_LENGTH`, `MAX_EXCLUDE_TOTAL`, `MAX_EXCLUDE_DOUBLE_STARS`); `**/**/` is merged into `**/`. The matcher runs on plain integers: the worst input the caps allow (64 patterns, a 2000-character path) takes about 25 ms a path, and an ordinary path well under a millisecond.
- A pull keeps only files that are equal to or inside a path that was asked for. A Cube whose `find` lists anything else (a `package.json`, a CI workflow, a `.pre-commit-config.yaml`) is an error that names the entry, and nothing is copied. `SyncTransport.pull` gets the requested paths as a fourth argument so a transport that receives files can check against them and not against the list the Cube gave; `isUnderPullPath` is exported.
- A pull also never writes a name with a colon (NTFS alternate data streams such as `.git::$INDEX_ALLOCATION`) or an 8.3 short name that stands for a blocked folder (`GIT~1`, `NODE_M~1`), on every platform.
- A push no longer falls back to a plain directory walk, which ignores `.gitignore` and would list a git-ignored `.env`, when git fails. The walk is used only when there is no git program or the folder is not a repository; any other git error (a repository owned by another user, for example) rejects with a `SyncError`.
- `delete` is refused when the local folder has no files to send, and when more than `maxDeletes` files would be removed (new option, default 200, `Infinity` turns it off). Both are decided before anything is sent or removed. A file name with a backslash is no longer sent or pulled.
- `files.list(path, { maxEntries })` reads a directory a batch at a time and stops at `maxEntries`. `dockerHost` needs an alias that starts with `krova-`, and its entry says `ForwardAgent no`.
- A host key from the API is written into `known_hosts` only when its type is one OpenSSH accepts (`ssh-ed25519`, `ecdsa-sha2-nistp256`, `ecdsa-sha2-nistp384`, `ecdsa-sha2-nistp521`, `ssh-rsa`) and its key is a base64 blob (`isValidHostKey`, exported). `@krovacloud/sdk/docker` and the CLI's pinning share the check, so a newline, space, comma or wildcard in either field can no longer add a pin line or widen one.

### Added

- Pause a Cube with its memory: `cubes.pause(spaceId, cubeId, opts?)` and `cubes.resume(spaceId, cubeId, opts?)` (both take `{ idempotencyKey }`) resolve to `{ success, cube }`, typed as `CubeActionResult`. The Cube's `state` is `"paused"` once the pause job ends (`operation` is `"pausing"` and `"resuming"` while it runs); `idleAction` accepts `"pause"`.
- `cubes.delete`, `cubes.powerOff`, `cubes.restart`, `cubes.wake` and `cubes.restore` take a last argument `{ idempotencyKey }` like `cubes.create`, and `cubes.powerOff` also takes `{ force: true }` to kill the Cube's process at once instead of waiting for a graceful shutdown. They resolve to `{ success, cube }` (`restart` adds `jobId`), typed as `CubeActionResult` and `RestartCubeResult`; `powerOff`, `restart` and `wake` used to be typed `unknown`, and `restore` and `delete` had an inferred type.
- Previews, the private link to a Cube port: `previews.list(spaceId, cubeId)`, `previews.create(spaceId, cubeId, { port, ttlSeconds?, mode? }, opts?)`, `previews.get(spaceId, cubeId, previewId)` and `previews.delete(spaceId, cubeId, previewId)` (revoke). `create` resolves to `{ preview, link }`; the link is shown once, and a replay with the same `idempotencyKey` returns `link: null` and `linkShownOnce: true`. The types `Preview`, `CreatePreviewInput` and `CreatePreviewResult` are exported.
- Sandboxes from a krova.yaml spec (`@krovacloud/sdk/sandbox`, Node only). `sandboxUp(krova, { spaceId, spec, secretValues, ssh })` creates a Cube, or finds the one labeled `sandbox=<name>` so a second call makes no new one, waits for it to run, logs in over SSH with the API's pinned host keys, and runs the phases: `setup` once with `setupEnv` only (no env or secrets), then `env` and the secrets are written, then `create` once, `start` every time, and `ready` retried until it passes. A failure after the call created the Cube deletes it unless `keepOnFailure`. `sandboxDown` deletes (or powers off) by label and is safe to run twice. `sandboxStatus` reads the Cube and, with a key and the spec, checks `ready` and `ports`. `Sandbox.create(krova, { spaceId, spec, ssh })` is the minimal object form; the full class is a later change. `loadSpecFile`, `parseSpecText`, `validateSpec`, `resolveSecrets`, `renderEnvFile`, `maskSecrets`, `specHash` and `canonicalJson` are exported too. `ajv` and `yaml` are new dependencies.
- The spec is the v1 JSON Schema shipped as `spec/krova-spec-v1.json` (the URL `https://krova.cloud/schemas/krova-spec/v1.json` is hosted by a separate Krova Cloud change and may not be live yet). YAML is read as 1.2 (`yes` and `no` are strings), duplicate keys, several documents and alias bombs are refused, an unknown key is an error that names it (`lenient` warns instead), keys starting with `x-` are kept and never sent or hashed, `user`, `network`, `source`, `volumes`, `gpu` and `dockerfile` are reserved, durations are strings such as `30m` (a bare number is refused), and `extends` merges up to three local files. `sync` is accepted by the schema but `sandboxUp` refuses to run it.
- Secrets are names in the spec. Their values are read from the local environment or a file, go over SSH on stdin to `~/.krova/secrets.env` (mode 0600, owned by the login user), and are never in `userData`, the create request, labels, events, errors or results; output that echoes one is masked best effort. A required secret with no value stops `sandboxUp` before any API call.
- `specHash(spec)` is the `h1` template hash: `h1-` and 32 hex digits of the SHA-256 of the canonical JSON of the baked inputs. `spec/vectors.json` holds the golden vectors for the hash and for validation that the Python SDK asserts too.
- Template build cache for sandboxes (`sandboxUp` with `templateCache`). A spec with a setup is built once on a builder Cube, whose stopped disk is kept as a template; a later run with the same `specHash` forks it with `snapshotId` and skips setup. `fresh` rebuilds, `maxAgeMs` (14 days by default) bounds a template's age, and `false` turns it off. A builder carries `sandbox-builder`, `spec-hash` and `sandbox-builder-id` (an HMAC of the Space, the hash and the Cube id keyed with the SSH key), and a template is used only when its builder's id matches, so a template someone else labeled with the same hash is never forked. A cache that cannot be used never fails `up`: setup runs on the sandbox Cube and a warning says why. `sandboxPrune(krova, { spaceId, ssh, keep, maxAgeMs, dryRun })` deletes builders (and with them their templates), because a template lives in its builder's disk. `sandboxUp` refuses a setup that holds a secret value: it would be baked into the template.
- The Dockerfile subset as a build language: `parseDockerfile`, `dockerfileToSetup` and `applyDockerfile(spec, text, { contextDir })` accept `FROM`, `ARG`, `ENV`, `WORKDIR`, `RUN` and `COPY` and refuse anything else with its line. The steps become a spec's image, baked files and one setup script, so the same Dockerfile hashes the same in both SDKs (`spec/vectors.json` holds the cases).
- Hardening of the sandbox code after a security review. The label `sandbox=<name>` is not proof of ownership, so a Cube made by `sandboxUp` also carries `sandbox-id`, an HMAC of the Space, the name and the Cube's own id keyed with the SSH private key (`sandboxOwnerId`, so labels copied onto another Cube do not match), and `sandboxUp` refuses a Cube that lacks it or has termination protection before it logs in. `sandboxUp` makes the Cube with a `sandbox-run=<uuid>` label of its own and binds the Cube with `cubes.setLabels` (the labels are then `sandbox`, `sandbox-id` and the spec's); a Cube that comes back with another run's label is waited for (`ownershipWaitMs`), never deleted, and reported as `created: false`. A second run in the same 10-minute window gets 422 `idempotency_key_reused` (the API binds a key to the body of its first request): `sandboxUp` then adopts the one live Cube with the label if its `sandbox-id` verifies, refuses several or one that does not verify, and with none creates once more under `<key>-<uuid>`; a key passed as `idempotencyKey` is never replaced. The bind reads the Cube's labels first and keeps any that another tool added (`boundLabels`); a Cube that was made but could not be read back is deleted; `sandboxDown` with the key also removes a Cube that has `sandbox-run`, no `sandbox-id` and is over 15 minutes old; `sandboxStatus` logs in only to a Cube whose `sandbox-id` verifies. The id's HMAC key is the PEM private key with line endings, trailing white space and surrounding blank lines normalized (`ownerKeyBytes`; golden vectors in `spec/vectors.json`, section `ownerId`); a key re-encrypted with `ssh-keygen -p` gives another id. `sandboxDown` re-checks the label on every Cube, skips a protected Cube (delete and `stop`), refuses more than one match unless `allMatching` is set (`SandboxDownError`), requires `ssh` (reason `no-key`) or `labelOnly: true`, and leaves a Cube whose owner id does not match. The create `Idempotency-Key` is stable for the Space, name, request and a 10-minute window (two runs started together make one Cube; a replayed answer for a deleted Cube is noticed and asked again). `connectCube` retries the case where the API has no host keys yet, with backoff until `sshTimeoutMs`; a key that does not match is still never retried. `signal` on `sandboxUp` stops a run and deletes the Cube it made. `files[].from` must stay inside the folder of the spec file, also through symbolic links; a link that points to nothing is refused, and `readBakedFile` checks again when the file is read. `maskSecrets` has `.stream()` (a rolling buffer, so a value split across chunks is masked), also masks base64, base64url and URL-encoded forms, and masks before the error text is cut; secrets under 4 characters are refused (`assertMaskable`). `resolveSecrets` returns values with no prototype. `sandboxStatus` takes `runReadyCommands: false`. A spec file is at most 256 KB and 5000 keys, and duplicate keys are found in linear time. Files on the Cube are written through a temporary name that holds the shell's pid. The `labels` limit in the schema is 30, because the two labels above take two of 32. `ajv` and `yaml` are runtime dependencies, installed for every user of the SDK.
- Connection failures are handled instead of hanging. `connectSsh` sends an SSH keepalive every 10 seconds (`keepaliveIntervalMs`, 0 turns it off) and drops the connection after 3 unanswered ones. `CubeShell.close({ timeoutMs })` destroys the socket after 3 seconds if the Cube never answers the goodbye, so `runJob` always gets to delete a Cube it made. `RunResult.connectionLost` (and `RunJobResult.connectionLost`) is `true` when a command's channel ended with neither an exit status nor a signal, that is, the connection dropped under it: before, this looked like a normal end with `exitCode: null`. `runJob` then skips the copy back, deletes a Cube it created and leaves an existing one alone.
- Host name lookup: `connectSsh` looks a dotted host name up with `dns.resolve4` and `dns.resolve6` first and prefers the A record. When neither type has an answer for the whole wait (up to 20 seconds, at most half of `readyTimeoutMs`) it asks the OS resolver (`dns.lookup`) once, so a hosts file, split DNS and DNS64 still work. A host name whose address cannot be reached (no route, refused) is looked up again until `readyTimeoutMs` has passed, and `readyTimeoutMs` now caps the lookup wait and the handshake together (before, the handshake got the full value on top of the wait).

- `generateEd25519KeyPair()` in `@krovacloud/sdk/ssh`: an ed25519 key pair (`{ private, public }`, OpenSSH format) whose public half ssh2 can read back. ssh2's own `utils.generateKeyPairSync("ed25519")` writes a public key one byte short about 6 times in 1000, and such a key can never log in; this makes another pair until one parses. `runJob` uses it for its one-job key.

- `SyncResult.skippedWhy`: each path in `skipped` with the reason it was left out. A pull now reports the listed files it did not write because of the name rules (`.git`, `node_modules`, a colon, a short name) in `skipped` and `skippedWhy`; before they were dropped without a word. A push reports each skipped symlink there too.

- Sync a folder over SSH. `shell.files.sync(localDir, remotePath, { exclude?, delete?, pull? })` in `@krovacloud/sdk/ssh` copies a local folder to the Cube and sends only the files whose SHA-256 differs from the Cube's. The file list is `git ls-files --cached --others --exclude-standard` (a directory walk outside git), never `.git` or `node_modules`; symlinks are skipped and reported. `exclude` takes globs (a name without a slash matches at any depth, a path with a slash is anchored to the root, a trailing slash means directories, `!` is refused). `delete` removes files on the Cube that are not in the list, but never `.git`, `node_modules`, excluded or locally git-ignored files, and refuses `/`, a home directory and the system folders before anything is sent. `pull` copies the named files or folders back into `localDir` and cannot be combined with `delete`. Files move with `cat` over exec channels, so the Cube needs only `sh`, `xargs`, `sha256sum` and `find`. The engine (`syncDirectory`, `listLocalFiles`, `compileExcludes`, `SyncTransport`, `SyncError`) is exported; `krova sync` runs it over the system `ssh`. Live-tested against real Cubes at 0410870 and 78d1020; the connection changes since (keepalive, close timeout, lost-connection handling, DNS last resort) are not live-tested.

- Run a command on a throwaway Cube. `runJob(krova, spec, command, options)` in `@krovacloud/sdk/ssh` creates a sandbox Cube with a delete deadline (2 hours by default) and a key made for the job, waits for it, syncs the folder, runs the command in it with streamed output, copies the `pull` paths back, and deletes the Cube, also on failure and on abort (`signal`). With `cubeId` it runs on an existing Cube and never deletes it. The exit code is the command's; a failed copy back is `pullError`, a failed delete is `deleteError`; a failure after the Cube exists rejects with `RunJobError` (`cubeId`, `deleted`, `deleteError`, `aborted`). Live-tested against real Cubes at 0410870 and 78d1020; the connection changes since (keepalive, close timeout, lost-connection handling, DNS last resort) are not live-tested.

- Files on a Cube, over SSH. `shell.files.list(path)` returns a directory's entries sorted by name as `{ name, kind, sizeBytes, modifiedAt, mode, permissions }` (`permissions` is `mode` as octal text, such as `"0644"`; `kind` is `file`, `directory`, `symlink` or `other`; `modifiedAt` is ISO 8601 in UTC), `shell.files.stat(path)` returns the same for one path and follows a symlink, and `shell.files.remove(path)` deletes a file or a symlink and refuses a directory with an `SshError`, so it never deletes a tree. `shell.files.read(path, { maxBytes })` reads only the first `maxBytes` bytes. A missing or unreadable path is an `SshError` that names the path (for `read` too, which used to reject with the library's own error). New types `FileInfo`, `FileKind` and `ReadFileOptions`. There is no REST endpoint behind any of this.

- `@krovacloud/sdk/docker`: `dockerHost(krova, spaceId, cubeId, { knownHostsFile, identityFile?, alias? })` returns what a local `docker` needs to run on a Cube's engine over the Cube's own SSH: the `DOCKER_HOST` url (`ssh://krova-<cube id>`), an ssh config entry with the Cube's address, port, user, key and pinned host keys, and the known_hosts lines. It writes nothing. Docker 29.8.2 runs plain `ssh` and cannot pass `-i`, `-F` or `-o`, so the url names only an alias that the entry resolves. A Cube with no pinned host key is refused, and every value that goes into the config text is checked first. `buildDockerHost` and `defaultDockerAlias` are exported too.

### Changed

- `KrovaError.code` is now read from the JSON error body (`code` beside a string `error`, or `error.code` in the nested form), not only from the `X-Error-Code` header, which the API never sends. The header still wins when present. Before, `code` was `undefined` on every error except `TerminationProtectedError`. `KrovaErrorBody` gains an optional `code`.
- ⛔ Behavior change: an `idempotencyKey` that is empty or longer than 255 characters (after trimming) now throws a `TypeError` before any request, on every call that takes one (`cubes.create`, `resize`, `delete`, `powerOff`, `restart`, `wake`, `pause`, `resume` and `restore`, `domains.create`, `previews.create`, `snapshots.create`, `tcpMappings.create` and `backups.share`). The API ignores such a key without an error, so before, the action ran with no dedupe and a retry ran it twice. An empty string used to be dropped silently as well. `sandbox` `up` adds a suffix to a key you give it, so a key close to 255 characters can now fail there.
- Docs: the `cubes.pause` and `CubeActionResult` comments and the README said a paused Cube still reads `running` with `operation` `"pausing"` in the answer. The API claims the Cube before it answers, so the answer reads `state` `"stopping"` with `operation` `"pausing"` (and a resume `"booting"` with `"resuming"`). A failed pause puts the Cube back to `"running"`, or ends it `"stopped"` when it keeps failing.
- OpenAPI snapshot refreshed after pausing went live for every Space: the `cubes.pause` doc comment no longer says a `404` means pausing is unavailable (a `404` now means the Cube or Space was not found), and the generated type of the pause `404` response now carries the standard error body (`components["responses"]["NotFound"]`, as every other operation does), a type-level change on the exported `paths` type. No method signature changes.
- OpenAPI snapshot refreshed for the preview create description: ports 22, 2019, 2822, 2823, 2824 and 2825 are refused (2825 is new). The generated type for `POST /spaces/{spaceId}/cubes/{cubeId}/previews` carries the new text; no field or type shape changed.
- ⛔ Behavior change: the client refuses a cleartext base URL. `new KrovaClient` now throws when the base URL (the `baseUrl` option or `KROVA_BASE_URL`) is `http://` to any host except `localhost`, `127.0.0.0/8` and `::1`, because the API key travels in every request. A value with no scheme, a scheme other than `http` and `https`, or no host throws too; before, such a value was passed on unchanged and failed at the first request. The message names the scheme and host and never the credentials in the URL. The new option `allowInsecureBaseUrl: true` permits `http://` to any host (a trusted private network or a local test server). This matches `allow_insecure_base_url` in krova-python. Code that points the client at `http://` on a non-loopback host must set the option.

## 0.7.0 (2026-12-05)

### Added

- Live output over SSH (`@krovacloud/sdk/ssh`). `shell.run` takes `onStdout` and `onStderr`, which get each chunk as a UTF-8 string while the command runs (a character cut by a chunk boundary is held back until it is whole); the buffered result is returned as before. If a callback throws, the channel is closed and `run` rejects with that error. `shell.spawn(command, { cwd?, env? })` returns `{ stdout, stderr, write, closeStdin, kill, wait }`: `stdout` and `stderr` are Node `Readable` streams of bytes, `kill(signal = "TERM")` sends an SSH signal request (only the names in the SSH protocol; it works after `closeStdin()` too, and does nothing once the command has ended), and `wait()` resolves with `{ exitCode, signal? }`.

- Background processes. `shell.processes` runs a command under `setsid nohup` so it survives the connection, and keeps `out`, `err`, `pid`, `exit` and `name` files in `~/.krova/proc/<id>/` on the Cube (mode 0700; the start time is the `pid` file's modification time, the layout the Python SDK uses too). `start(command, { name?, cwd?, env? })` returns `{ id, pid }`, `list()`, `get(id)`, `logs(id, { stream?, offset?, limitBytes?, follow? })` reads from a byte offset so a client that dropped resumes where it stopped (with `follow: true` it is an async iterable that ends after the process exits), `wait(id, { timeoutMs? })`, `kill(id, signal = "TERM")` signals the whole process group, and `remove(id)` refuses while the process runs. Every id must be `p` and 12 lowercase hex digits, the format `start` returns, and every argument is quoted with `shellQuote`. The command runs with the Cube's own umask (the private umask is only for the SDK's own files), a process started this way ignores `HUP`, `INT` and `QUIT` (use `TERM` or `KILL`), a directory whose process has not written its pid yet reads as running rather than ended and is not removed, and a `~/.krova/proc` or process directory that is a symbolic link is refused. `wait` stays within its `timeoutMs` plus at most one second. New errors: `ProcessNotFoundError`, `ProcessRunningError` and `WaitTimeoutError`; `assertProcessId` is exported.

- Exit webhook for background processes. `processes.start(cmd, { onExit: { url, secret? } })` makes the wrapper on the Cube send one `process.exited` POST (`{ type, processId, name, exitCode, signal, startedAt, exitedAt, cubeHostname }`) after it has written `exit`, signed with the same scheme as Krova's own webhooks (`X-Krova-Signature: t=<unix>,v1=<hex>`, so `@krovacloud/webhook` verifies it) when a `secret` is given. `X-Krova-Delivery` is the process id. The URL and the secret reach the Cube on standard input into 0600 files (`hook.url`, `hook`), never a command line; the secret is 1 to 4096 bytes. Delivery is `curl` (with `-q -g`), else GNU `wget` (never BusyBox wget), else `python3` (both under `timeout 12` when it exists), 3 attempts (1 s, then 5 s apart) with a 10 s timeout, no redirects, deleting the secret and the URL file when it is done (`hook.log` stays), sending nothing and logging `reason=missing_<tool>` when a secret is set and `od`, `sha256sum` or `date` is missing, `https://` only (`http://` for `localhost` and `127.0.0.1`), each attempt logged in `hook.log` as `attempt=<n> tool=<tool> status=<code or -> at=<epoch>` and `gave_up at=<epoch>`. The sender script is byte for byte the one in krova-python, so processes started by either SDK read the same in the other. `get` and `list` return `hook: { delivered, status, attempts }` for such a process. `remove` refuses while a delivery may be on its way (no 2xx and no `gave_up` in `hook.log`, `exit` under 120 s old). The URL may have no `@` before the host. `kill` records the signal it was asked to send for `TERM`, `KILL`, `ABRT`, `ALRM`, `FPE`, `ILL`, `PIPE`, `SEGV`, `USR1` and `USR2`, so the webhook names it as `signal` (what was requested, not proof it ended the process). The process's wrapper traps all of those but `KILL` and survives, so it records the command's real exit code and a command that handles the signal keeps running; The shell that runs the command (dash does not exec it, so it sits between the wrapper and the program) now traps those signals too and, for `TERM` and `INT`, exits with the program's status once the program has ended, so a program that handles `USR1` or `TERM`, or ignores `TERM`, is no longer reported as ended while it still runs. `KILL` ends the wrapper too, so `kill` leaves exit code 137 (instead of no exit code) and sends the webhook itself. The Cube's clock must be within 5 minutes of the receiver's for the signature to verify. New types `ProcessExitHook`, `ProcessExitedEvent`, `ProcessHookState`.

- Wait until a port is up. `processes.start(cmd, { waitForPort: { port, host?, timeoutMs? } })` returns only once something listens on the port inside the Cube, and `processes.waitForPort(port, { host?, timeoutMs? })` waits for a process started elsewhere. One remote script polls `/proc/net/tcp` and `/proc/net/tcp6` every 250 ms; `host` is an IPv4 address or `localhost`, with the same address rules as krova-python (a listener on `::1` alone counts for `127.0.0.1`), and `timeoutMs` must stay under 2147468648 ms. It rejects with the new `PortWaitTimeoutError` (`reason` `"timeout"` or `"process-exited"`, the latter with `exitCode` and the last 4 KB of `stderr`, and `processId` from `start`); the process is not killed. `@krovacloud/webhook` is now a dev dependency of the SDK, for the tests.

- Create from a snapshot and templates. `cubes.create` takes `snapshotId` in place of `image`: the new Cube takes the snapshot's image, and sending both throws a `TypeError` before anything is sent. `snapshots.setTemplate(spaceId, cubeId, snapshotId, isTemplate)` marks a snapshot as a template or clears the mark, `templates.list(spaceId)` lists the Space's templates, and `templates.delete(spaceId, template)` (or `(spaceId, sourceCubeId, snapshotId)`) deletes one. There is no templates delete route: it calls the snapshot delete route of the template's source Cube, and refuses an object that says `isTemplate: false`, so it cannot delete an ordinary snapshot by mistake. `Snapshot` has the new fields `isTemplate` and `sourceCubeId` (the Cube the snapshot was taken from; a template is deleted together with its source Cube), both always set, and the optional `spaceId` and `completedAt` (`null` until the snapshot completes). With `snapshotId`, `resources.diskGb` is optional too: it defaults to the source Cube's disk and cannot be smaller.

### Changed

- `image` is no longer required in `CreateCubeInput`, because `snapshotId` can stand in for it. The API still refuses a create with neither.

- Not live yet: the `openapi.json` snapshot is ahead of the live API for create from a snapshot and templates, and the new spec locations are listed in `openapi-pending.json` until the krova-cloud deploy. The calls were written against the agreed request and response shapes and have not run against the live API: they need the krova-cloud change to be deployed.

### Documentation

- `RunResult.signal` and `SpawnResult.signal` are documented as the name ssh2 reports, such as `SIGTERM` (the comment said `TERM`).

## 0.6.1 (2026-12-04)

### Documentation

- The generated types describe the domain `responseHeaderTimeoutSecs` default as 300 seconds, not 60, to match the live OpenAPI spec. Only the doc comment changed; no type, method or runtime behavior did.

## 0.6.0 (2026-12-04)

The sections below are grouped by the release that first shipped each change, taken from the `@krovacloud/sdk@<version>` git tags. Version 0.6.0 is published to npm.

### Added

- Sandbox options. `cubes.setDeleteAfter(spaceId, cubeId, minutes | null)` sets a Cube's delete deadline to that many minutes from now (5 to 43200), or removes it with `null`; it can add a deadline to a permanent Cube and shorten one, and a `NaN`, `Infinity` or fraction throws a `TypeError` before any request, because `JSON.stringify` would send it as `null` and remove the deadline. `cubes.extendDeleteAfter(spaceId, cubeId, minutes)` is the keep-alive: it reads the Cube first and throws the new `ExtendRefusedError`, sending no `PATCH`, when the Cube has no deadline or the new deadline would be earlier. `cubes.patch(spaceId, cubeId, body)` sends several fields in one `PATCH`. `create` and `setIdleTimeout` also reject `NaN` and `Infinity`. `cubes.setSandbox(spaceId, cubeId, on)` turns the sandbox shortcut on or off. `cubes.setLabels(spaceId, cubeId, labels)` replaces all labels. `cubes.list(spaceId, { labels })` keeps only Cubes that have every label exactly. `CreateCubeInput` takes `sandbox`, `deleteAfter`, `deleteWhenStopped`, `idleAction`, `autoSnapshots`, `backupOnDelete` and `labels`, and the new `UpdateCubeInput` type is the `PATCH` body from the spec. The API serves these fields now, and the `OpenAPI` snapshot matches it.

- `cubes.list(spaceId, { labels, page, limit })` takes `page` (from 1) and `limit` (1 to 100) and returns that one page with its `pagination`. The new `cubes.listAll(spaceId, { labels })` returns every Cube as an array: it asks for 100 a page and stops at `pagination.totalPages`, sends `labels` on every page, returns a Cube once when offset paging shows it on two pages, and throws if a page fails instead of returning part of the list.

- `domains.create`, `snapshots.create` and `tcpMappings.create` take `opts.idempotencyKey`, as `cubes.create`, `cubes.resize` and `backups.share` already do. `tcpMappings.create` takes `label` in the body.

- `cubes.setSshPort(spaceId, cubeId, cubePort)`.

### Changed

- Bug: `cubes.list` returns one page, and the API's page is 10 Cubes unless `limit` says more, so for a Space with more than 10 Cubes it returned only the first 10, with no error. It still returns one page, now documented as such: read `pagination.totalPages`, or use `cubes.listAll` for every Cube.

- `cubes.update` is deprecated. It never updated a Cube: it sets the in-Cube SSH port, exactly like `cubes.setSshPort`, and now calls it. Use `cubes.patch` to change a Cube's name, labels or settings.

- `Cube` has eight new always-present fields: `deleteAfter`, `deleteAt`, `deleteWhenStopped`, `idleAction`, `autoSnapshots`, `backupOnDelete`, `labels` and `sandbox`. Code that builds a `Cube` by hand (a test fixture, say) now has to include them to typecheck.

- `Webhook.description` and the `description` field of the `webhooks.create()` body now come from the generated OpenAPI types, because krova-cloud declares them in its spec. The `Webhook` and `CreateWebhookInput` types keep the same shape, with `description` optional.

### Documentation

- README: Node.js 22 or later; `code` and `requestId` on `KrovaError` come from response headers the Krova API does not send today, so they are normally `undefined` (only `TerminationProtectedError` carries a code); `DnsRecord`, `DnsRecordStatus` and the webhook types are reached through `components["schemas"]`, not exported by name; the full `Cube` shape, `imports.cancel`, TCP mapping `label` and `udpEnabled`, the other custom-domain settings, the 600 requests per minute per key limit and the per-plan hourly cap on Cube creates (a `429` with `Retry-After`); `cubes.update` is the SSH port only and RAM is in whole GB. Comment-only changes in the source.

## 0.5.4

### Added

- `baseUrl` on `new KrovaClient()` is optional and now falls back to the `KROVA_BASE_URL` environment variable (where `process.env` exists; browsers and edge runtimes just use the default), then to `https://krova.cloud/api/v1`. An empty or whitespace value counts as unset, trailing slashes are removed, and a bare origin such as `https://krova.cloud` gets `/api/v1` appended; any other path is kept as given. `client.baseUrl` shows the resolved value.

### Changed

- `Cube.idleTimeoutMinutes` and `Cube.lastActiveAt` are now always present (`number | null` and `string | null`), because krova-cloud has deployed the idle-timeout feature. The OpenAPI snapshot and generated types match the live API again.

## 0.5.2

### Added

- `cubes.setIdleTimeout(spaceId, cubeId, minutes | null)`, `idleTimeoutMinutes?: number | null` on the `cubes.create()` body, and `idleTimeoutMinutes` and `lastActiveAt` on `Cube`: Krova powers a Cube off after that many minutes without activity (10 to 10080, or `null` for off). The OpenAPI snapshot and generated types include them. krova-cloud has since deployed the feature, so the live API serves them.

- `cubes.rename(spaceId, cubeId, name)` and `cubes.resize(spaceId, cubeId, { vcpu?, ramGb?, diskGb? }, opts?)`, with the exported types `ResizeCubeInput` and `ResizeCubeResult`. `resize` resolves to `{ success, state: "queued", jobId, isLive, requiresRestart, previous, requested }`; the Cube keeps its size until the worker applies the change. `getSpace()` now returns `apiKey: { name, expiresAt } | null` (`expiresAt` is `null` for a key that never expires; `apiKey` is `null` for an OAuth token and absent on an older server). The OpenAPI snapshot and generated types include these API changes, and the live API serves them.

## 0.5.1

### Added

- `@krovacloud/sdk/ssh`, a Node-only entry for running commands and moving files on a Cube over its own SSH with a private key you supply: `connectCube(krova, spaceId, cubeId, { privateKey, passphrase?, readyTimeoutMs?, hostKeys? })` returns a shell with `run()`, `files.write/read/upload/download` and `close()`. The host key is checked against the keys from `cubes.ssh()` and a mismatch throws `HostKeyMismatchError`; there is no way to skip the check. Also exports `shellQuote`, `RunTimeoutError` and `SshError`. Adds the `ssh2` dependency; the main entry does not load it.

## 0.4.14

### Added

- Backups and sharing them between spaces: `backups.list()`, `backups.get()` and `backups.share()` (with an optional `idempotencyKey`), and a new `backupShares` group with `list()`, `accept()`, `decline()` and `cancel()`. New exported types `Backup`, `BackupShare`, `BackupShareList` and `AcceptedBackupShare`. These endpoints read the Backups permissions (`backup.view`, `backup.manage`), not the Cube ones. The OpenAPI snapshot is refreshed from the live API and the types regenerated.

## 0.4.13

### Documentation

- README documents `cubes.setTerminationProtection` (and `TerminationProtectedError`), `terminationProtection` on `cubes.create()` and on `Cube`, the `resizing` state, and `client.webhooks`. It no longer says webhooks need `client.raw`.

## 0.4.12

### Added

- `proxyProtocol` (`"v1"`, `"v2"` or `null`) on `domains.create()` and
  `domains.update()`, and on every returned `Domain`, which now also carries
  `originScheme`. `confirmMixedProxyProtocol: true` saves a setting that differs
  from other domains on the same Cube port; without it that save is a `409`
  naming them. Types regenerated from the API's spec.

### Changed

- The README no longer says HTTPS to the Cube is verified before it applies: the
  API now applies it as saved.

## 0.4.3

### Changed

- **BREAKING** — `KrovaErrorBody` no longer has an open `[key: string]: unknown`
  index signature; only `error?: string` is part of the public shape. The
  documented API contract (`components.schemas.Error` in the bundled OpenAPI
  spec) is the strict `{ error: string }`, and no internal consumer reads any
  field other than `body?.error`. Callers that were treating the body as an
  arbitrary record should narrow to `body?.error` (or cast the body to a
  concrete shape they actually expect).

## 0.4.2

### Changed

- Docs-only republish: the `domains.create()` example now destructures the
  `{ domain, records }` result (the 0.4.0 shape), and `domains.records()` plus
  the `DnsRecord`/`DnsRecordStatus` types are documented in the README. No code
  change.

## 0.4.1

### Changed

- Automated patch republish (2026-08-27, PR #46): the package is now built with
  **tsdown** (replacing the unmaintained tsup) and formatted with **oxfmt**
  (replacing Prettier). No API change.

## 0.4.0

### Changed

- **BREAKING** — `domains.create()` now resolves to `{ domain, records }`
  instead of `Domain`. The records are the DNS entries you must publish for the
  domain to work, so you can create them in the same run.

  Why it changed rather than being added alongside: for a wildcard, two of the
  three records (the ownership `TXT` and the `_acme-challenge` delegation) were
  not derivable from anything the SDK returned. An integration had to read the
  record shapes out of the docs and hope they still matched the server, which is
  the arrangement that eventually breaks quietly.

  ```diff
  - const domain = await client.domains.create(spaceId, cubeId, { domain, port });
  + const { domain, records } = await client.domains.create(spaceId, cubeId, { domain, port });
  ```

### Added

- `domains.records(spaceId, cubeId, mappingId)` — the same records, each checked
  against live DNS. Poll it after publishing them; `summary.complete` turns true
  only once every record is `found`. Rate limited, because it performs real
  lookups.
- `DnsRecord` and `DnsRecordStatus` types.

  Each record carries `mustBeGrey` and `proxyOk`, which are deliberate
  opposites: the routing record may sit behind Cloudflare's proxy, the
  `_acme-challenge` record must not. Automation needs both — one alone would let
  you confidently orange-cloud the single record that has to stay grey.

  `state: "missing"` means NOT PUBLISHED YET — the expected state before you
  create the record, never an error. `state: "unknown"` means the lookup could
  not be completed, which is never a statement about your DNS.

## 0.3.2

### Changed

- Docs: the npm package description no longer references physical infrastructure.


## 0.3.1

### Changed

- Docs: removed a physical-infrastructure reference from the README.
## 0.3.0

### Added

- First-class typed helpers for a Cube's attached resources:
  - `client.domains` — `list` / `create` / `update` / `delete` custom domains.
  - `client.snapshots` — `list` / `create` / `delete`, plus `client.cubes.restore`.
  - `client.tcpMappings` — `list` / `create` / `delete` TCP port mappings.
  - `client.imports` — `create` / `get` / `complete` / `cancel` a `.cube` import.
  - `client.backups.download` — a time-limited backup download URL.
- Exported `Domain`, `Snapshot`, `TcpMapping`, and the create/update input types.

## 0.2.0

### Added

- `client.getSpace()` — resolve the `Space` your API key is scoped to, so you no
  longer have to hardcode a `spaceId`.
- `client.cubes.ssh(spaceId, cubeId)` — fetch a Cube's SSH connection info
  (`host`, `port`, `user`, and pinned `hostKeys`).
- Exported `Space` and `CubeSshInfo` types.

### Changed

- Refreshed the bundled OpenAPI spec to the current API (26 paths / 35
  operations). `client.raw` can now reach `GET /space`, the cube SSH-info
  endpoint, and the CLI device-auth endpoints, which the stale bundle omitted.

## 0.1.6

### Fixed

- Auto-retry no longer throws `TypeError: unusable` on requests with a body
  (POST/PUT/DELETE) — a pristine copy of the request is captured before its body
  is consumed, so retries of the mutating, rate-limited endpoints work.
- A hostile or misconfigured `Retry-After` is now capped at the maximum backoff
  (10s), so the client can't be parked for minutes/hours.

## 0.1.5

### Changed

- Re-homed into the **krova-node** monorepo. The source now lives at
  `github.com/krovacloud/krova-node` — this release restores npm provenance and
  the correct repository link (the previous per-package repo was made private).

## 0.1.3

### Security

- **Prevent API-key leakage via HTTP redirects.** The client now sets
  `redirect: "manual"` on every request, so a `3xx` response is never
  auto-followed. Previously the SDK relied on `fetch`'s default
  (`redirect: "follow"`), and because the Fetch spec only strips
  `Authorization` / `Cookie` / `Proxy-Authorization` — **not** a custom header
  like `X-API-KEY` — on a cross-origin redirect, a redirect from the API host to
  another origin (via a compromised/misconfigured proxy, an open-redirect, or a
  MITM) would silently resend the API key to the redirect target. The Krova
  Cloud API is a plain JSON API that never legitimately redirects a data call;
  with `"manual"`, a redirect now surfaces as a `KrovaError` instead of leaking
  the key. Regression-tested in `tests/redirect.test.ts`.

## 0.1.2

### Changed

- **Documentation & packaging polish** — no runtime behavior change.
  - Rewrote the README to a complete public reference: npm/license/types
    badges, a runnable Quickstart traced against the shipped API, a per-export
    reference for `KrovaClient`, every `client.cubes.*` and `client.catalog.*`
    helper, `client.raw`, and `KrovaError` (with its full field table), plus
    Auth, Error-handling, Configuration, TypeScript, Requirements, and a
    **Related packages** section linking `@krovacloud/cli`,
    `@krovacloud/webhook`, `@krovacloud/mcp`, and `n8n-nodes-krova`.
  - Sharpened the `package.json` `description`, expanded `keywords`
    (added `api`, `api-client`, `cubes`, `openapi`), and pointed `homepage`
    at [krova.cloud](https://krova.cloud).
  - Added a top-level `"types"` fallback and a `"./package.json"` entry to the
    `exports` map for broader tooling compatibility.

## 0.1.1

### Fixed

- Regenerated the vendored OpenAPI types from the corrected Krova Cloud spec so
  the SDK's response types match what the API actually returns. The most
  visible changes:
  - **`Cube`** now has the real shape: `state` (was `status`), a nested
    `resources: { vcpu, ramGb, diskGb }` object (replacing the flat `vcpus` /
    `ramMb` / `diskLimitGb` fields), and `image` (was `imageId`). The
    `spaceId` field was removed (a Cube is addressed via its Space in the path,
    not carried in the body). All fields are now `required`.
  - **`TcpMapping`** now returns `hostPort` (was `publicPort`), a structured
    `whitelistedIps: { id, cidr }[]` (was a flat `whitelistIps: string[]`), plus
    `label`, `status`, `isSsh`, `createdAt`, and `updatedAt`.
  - **`Snapshot`** gained `kind`; **`Domain`** gained `corsConfig`.
  - `Domain`, `Snapshot`, `Webhook`, `WebhookDelivery`, and `Error` schema
    fields are now `required` rather than optional, matching the real responses.
- Updated the README quickstart and the client tests to the corrected `Cube`
  shape (`cube.state`, `cube.resources.vcpu`, `cube.image`).

## 0.1.0

Initial release.

### Added

- `KrovaClient` — a typed client for the Krova Cloud API, generated from the
  vendored OpenAPI spec via `openapi-typescript` + `openapi-fetch`.
- `client.raw` — the underlying fully typed `openapi-fetch` client covering every
  operation in the spec (31 operations across 22 resource paths: Cubes, Domains,
  TCP mappings, Snapshots, Backups, Imports, Webhooks, and the public catalog).
- Ergonomic helpers that unwrap `data` and throw on non-2xx:
  - `client.cubes`: `list`, `create`, `get`, `update`, `delete`, `sleep`, `wake`.
  - `client.catalog`: `regions`, `images`, `pricing`.
- `KrovaError` — thrown by the helpers on non-2xx responses, with `status`,
  `code`, `requestId`, and the parsed error `body`.
- `X-API-KEY` authentication (the spec's scheme) with an optional
  `authScheme: "bearer"` mode.
- Automatic retry on `429` / `503`, honoring the `Retry-After` header.
- Dual ESM + CJS builds with bundled `.d.ts` type declarations.
