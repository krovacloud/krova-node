# Changelog

All notable changes to `@krovacloud/cli` are documented here.

## 0.13.0

### Added

- App-platform commands, alongside the existing legacy Cube commands:
  - `krova launch` deploys the current directory in one step: detects the Git remote and branch (or takes `--image`), creates/reuses the project and app, sets env from `krova.toml [env]`, `./.env` and `--env`, deploys, streams logs, waits and prints the live URL and `krova open` hint. Flags include `--name`, `--org`, `--project`, `--git`, `--branch`, `--image`, `--env`, `--env-file`, `--no-deploy`, `--no-wait`, `--yes` and `--json`. Local directory/Dockerfile upload is not on the v1 API yet.
  - `krova deploy [app]` redeploys an existing app (optionally `--image` or `--commit`), streams logs and prints the URL.
  - `krova apps list|get|status|open|update|start|stop|restart|rollback|destroy`. `apps update` changes the spec (name, project move, source, port, limits, restart policy, command/args, log limits, labels, auto-deploy, previews) and reports revision conflicts.
  - `krova apps logs [app]` reads runtime logs (`--tail`, `--after-line`, `--before-line`, `--max-chars`, `--since`, `--until`, `--service`, `--follow`). `krova logs -a <app> [-f]` remains deployment/build logs and gains the same line/time filters.
  - `krova mounts list|add|update|rm` manages an app's mount entries; `krova volumes list` lists its named volumes with backup pointers. `krova build estimate` shows the build-memory estimate and `krova build purge-cache` cleans the saved build cache.
  - `krova deployments list|get|cancel`; `get` shows the step timeline, duration, trigger, source and error; `build-logs <deployment-id>` prints numbered build output (`--tail`, `--after-line`).
  - `krova apps previews list|create|get|rm` for preview deployments (create prints the private link once); `--ref-type` accepts `branch`, `tag`, `commit`, `pr` or `image`, and `--commit-sha` passes the 40-hex head SHA for a pull request preview.
  - `krova env list|set|unset|import|export` (`env set` takes `--secret`, `--scope` and per-key `--secret-flag`/`--scope-flag`; `env list` shows scope; `env export [--format dotenv|json]` prints a names-only empty-value template, values are never read); `krova env shared list|set|unset` manages workspace-shared variables merged under every app.
  - `krova domains add|list|remove` in app mode with `--app` (prints the one routing CNAME); `domains records <hostname> --app <app>` and `domains verify <hostname> --app <app>` cover app domains; the legacy Cube forms keep working.
  - `krova projects list|create|get|update|delete|apps|databases`.
  - `krova usage`, `krova billing`, `krova cap` / `krova cap set <usd>` (with confirmation), and `krova scaling` / `krova scaling on|off` (usage-based scaling switch and spend cap only; no manual resize, upgrade, downgrade or pause).
  - `krova db create|list|get|links|link|unlink` (`link` and `unlink` take `--idempotency-key`).
  - `krova templates list|get|deploy` for stack templates (`deploy` takes `--confirm-requires` and `--database-only`); `templates run|retry|cancel` follow, retry and cancel a template run; `templates delete` still handles legacy snapshot templates.
  - `krova backups create|restore|rm|list|get|download|log|policies|destinations` in app mode (`--app` or `krova.toml app`); `backups log` shows an app backup job's run log, `backups download` prints an app backup download link, and `backups policies run <policy-id>` queues a manual run. Legacy Cube backups and shares keep working.
  - `krova init` writes `krova.toml` (`app`, `project`, `source`, `build`, `env`) and `krova config` shows it; `krova auth whoami` is the same check as `krova whoami`.
- `krova.toml` / `krova.json` config with a dependency-free TOML subset reader, `.env` parsing and Git remote parsing. No new dependencies.

## 0.12.1

Every merge to `main` publishes a patch, so this entry ships in the next patch of 0.12.

### Fixed

- `krova backups list`, `backups shares`, `domains list`, `previews list`, `snapshots list`, `templates list`, `tcp list` and `webhooks list` keep printing every result now that the API returns 10 items a page by default: they use the SDK list methods, which read every page at 100 a page. No command gained a `--page` or `--limit` flag.

## 0.12.0

### Added

The exec and files API is available on krova.cloud. It needs an API key created with the Run commands and access files permission (`exec_access`), OAuth tokens cannot use it, and the Cube must be running on a host that serves the guest gateway. Where it is not available, these calls reject with a `KrovaError` that says why; SSH works as before.

- `--api` on `krova exec` and `krova files ls|cat|rm` uses the exec and files API instead of SSH, with an API key that has the Run commands and access files permission. Without the flag these commands behave as before.

## 0.11.7

Every merge to `main` publishes a patch, so this entry ships in the next patch of 0.11.

### Fixed

- `krova sandbox up` and `krova run --cube` resume a paused Cube instead of waiting until they time out. A Cube resumed this way stays running and keeps billing. A refused resume (`host_full`, `pool_full` and the like) is reported with its code.
- `krova cubes wait` for `running` fails at once on a paused Cube and names `krova cubes resume`.

## 0.11.1

Every merge to `main` publishes a patch, so this entry ships in the next patch of 0.11. It also moves the CLI to the SDK patch that stops a `503` from repeating a call that creates a Cube or moves money.

### Changed

- The help text, the hints, the README and the `krova pool` table rows say "Sandbox" and "Sandboxes" where they said "Sandbox Cube" and "Sandbox Cubes" (the row `Largest Sandbox Cube` is now `Largest Sandbox`, and `Sandbox Cubes` is now `Sandboxes`). Commands, flags, `--json` keys and error codes are unchanged.
- `krova pricing` lists the plans, the Sandbox Pool and the five monthly Cube sizes first, and the hourly rates and volume tiers last under "Legacy hourly rates", with the API's note that they are the prices of Cubes in spaces that already billed by the hour. They used to be the first thing printed, with no label.
- `krova cubes get` no longer has code for a `Cost/hour` row: the API stopped sending `costPerHour` at the launch.

### Fixed

- A `409` that is not a billing refusal but where "try again in a moment" is wrong now has its own hint: `pool_in_use` (what to stop or delete, and `krova pool usage`), `monthly_cube_no_delete` (use `krova cubes cancel`) and `monthly_cube_unpaid` (the missed month has to be paid).
- The hint for a key limited to one Cube reads as a sentence.
- Help text and the README no longer say a paused Cube is billed for storage only, that a plan sets the create or start and stop limit, that the pools are about to launch, or "the Free plan" (it is a space with no plan). `cubes pause`, `cubes power-off` and `cubes resize` say what the pool and a monthly Cube do (a bigger monthly size charges the price difference now and needs `billing.manage`), and the README lists the commands a key limited to one Cube cannot run and the 600 changes a minute limit.

## 0.11.0 (2026-12-19)

The package is below 1.0, so a breaking change moves the minor number.

### Breaking

- Output follows the API after the Sandbox Pool and monthly Cube pricing launch (krovacloud/krova#995). `krova cubes get` prints a `Billing` row (and, for a monthly Cube, `Monthly price`, `Paid through` and `Cancels at cycle end`). `krova list` has a new `BILLING` column after `STATE`, so a script that cuts columns by position moves. `--json` output carries `billing`, `monthlyPriceUsd`, `paidThrough` and `cancelAtCycleEnd` on every Cube and no `costPerHour`.

### Added

- `krova pool show|set|menu|preview|usage`: the space's Sandbox Pool (`GET`, `PUT`, `/menu`, `/preview` and `/usage` of `/spaces/{spaceId}/pool`). `set` takes `--vcpu`, `--disk`, `--cancel` (the same as 0 and 0), `--request-id`, `--idempotency-key` and `-y`, and in a terminal shows the price from `preview` and asks first, because it moves money.
- `krova cubes cancel` (`--keep-backup`), `undo-cancel`, `promote`, `demote`, `undo-demote`, `convert` and `migrate`, each with `--idempotency-key`; the ones that charge or delete (`cancel`, `promote`, `convert`, `migrate`) ask `[y/N]` in a terminal and take `-y`.
- `--billing pool|monthly` on `krova cubes create`.
- A refusal of the billing rails (a `409` with `no_plan`, `no_pool`, `pool_full`, `capacity_full`, `stopped_limit`, `insufficient_funds`, `period_ended`, `cycle_ended`, `cancel_pending` or `cube_in_error`) now prints a hint for its own code instead of "The resource is busy or in a conflicting state. Try again in a moment.", and a `403` `forbidden_cube_scoped_key` says the key is limited to one Cube.
- `krova pricing` prints the plans, the Sandbox Pool prices and the five monthly Cube sizes as tables instead of a JSON blob.
- This was checked against the OpenAPI document and a local mock.

### Other changes

- `region` is optional: omitting it, or passing `auto`, lets Krova choose any region with capacity.

- `krova run`: when the connection to the Cube drops while the command runs, it says so (`lost the connection to Cube <id> ... the job was cut off`) and exits 255, as `ssh` does for a connection error. Before, it exited 1 with no message. A Cube the run created is deleted as before; one given with `--cube` is left alone, and the message says the command may still be running on it. A normal run now prints `Cube <id> deleted` when it deletes the Cube.
### Security

Found in a review that treats the Cube as hostile:

- `krova sync --pull` no longer lets rsync write into the local folder. rsync runs with `--no-links --no-perms --no-owner --no-group --no-devices --no-specials` into a fresh staging folder; only the regular files that were asked for are accepted (a symlink, a device, a file nobody asked for or a `.git` is an error and nothing is copied), and each one is written into the folder through the SDK's safe writer: no symbolic link in the local folder is followed, a new file is renamed into place, and a failed copy leaves the old file. Without rsync (or when it fails) each file is read with `cat` over ssh; no archive is unpacked on this machine any more (before, `tar -x` ran here on whatever the Cube sent). Nothing under `.git`, `node_modules`, `.husky`, `.vscode` or `.envrc` is ever pulled. A pull keeps the execute bit over rsync but no longer copies other permission bits; the `cat` fallback writes with the default mode, so a pulled script loses +x there.
- The tar fallback for a push puts `./` in front of every name, so a file called `--version` or `-C` is a name and not a tar option.
- `krova sync --delete` refuses a local folder with no files to send, and more than 200 files to remove; `--max-delete <n>` raises the limit. Both checks run before anything is sent.
- `krova files ls` and the `krova sync` listing print file names with terminal escape sequences removed and other control characters shown as `?` (tables everywhere get the same treatment; `--json` is unchanged).
- A pull accepts only files that are equal to or inside a path you passed to `--pull`. The check that rsync sent only what was asked for now compares against your paths, not against the list the Cube printed, so a Cube that lies about what it has cannot add a `package.json` or a CI workflow to your project. A file in a pulled folder with a colon in its name or a Windows short name (`GIT~1`) is left out like a `.git`.
- A pull lists, after the result, each file it left out because of the name rules, with the reason.
- `--exclude` is checked before anything connects: at most 64 patterns, 256 characters each, 4096 in all, and 8 `**` in one pattern.
- A push stops with an error when git fails for a reason other than "no git" or "not a repository" (a repository owned by another user, for example), instead of listing every file and sending a git-ignored `.env`.
- `krova docker-context --add-include` writes `~/.ssh/config` through a temporary file and a rename (a link is followed to the real file and kept, the mode is kept), and an `Include` line inside a `Host` or `Match` block no longer counts as already present.
- The host keys from the API are checked before they are pinned in `~/.config/krova/known_hosts`: the type must be `ssh-ed25519`, `ecdsa-sha2-nistp256`, `ecdsa-sha2-nistp384`, `ecdsa-sha2-nistp521` or `ssh-rsa`, the key a base64 blob, and the host one plain token. A newline, space, comma or wildcard is refused and nothing is written, so a hostile API response can no longer add a `@cert-authority` or wildcard pin line that every later Cube connection would trust.

### Added

- Pause a Cube with its memory: `krova cubes pause <cube>` and `krova cubes resume <cube>` (both take `--wait`, `--wait-timeout <seconds>` and `--idempotency-key <key>`). `--wait` blocks until the Cube is `paused` or `running`, and `resume --wait` stops at once when the Cube ends `stopped` because the memory could not be loaded. `paused` is a state `krova cubes wait --state` accepts, and `--idle-action pause` works on `cubes create` and `cubes update`. Needs the pause feature to be live on the platform; not yet run against the live API.
- `--idempotency-key <key>` on `krova cubes power-off`, `wake`, `restart`, `delete` and `krova snapshots restore` (retries are safe for 24 hours), and `krova cubes power-off --force` to kill the Cube's process at once instead of waiting about 30 seconds for the guest to shut down (the next start may run a filesystem check; the API refuses it while a power-off is already running).
- `krova previews list|create|get|rm <cube>`: private links to a Cube port. `create --port <n>` takes `--ttl-seconds` (60 to 604800), `--mode view|control` and `--idempotency-key`, and prints the link once with a warning; `--json` prints `{ preview, link }`. `rm` revokes (alias `delete`). Not yet run against the live API.
- `krova sync <cube>[:path] [localDir]` copies a local folder to a Cube over the CLI's pinned-host-key SSH and sends only the files whose content changed (SHA-256), using the same engine as `shell.files.sync` in `@krovacloud/sdk/ssh`. The list is `git ls-files --cached --others --exclude-standard` (a directory walk outside git), never `.git` or `node_modules`, with symlinks skipped; bytes move with `rsync -az`; when rsync is missing or fails, a push uses `tar` over ssh and a pull uses `cat` over ssh (one file at a time, nothing is unpacked here). `--exclude <glob>` (repeatable), `--delete` (removes files not in the list, never `.git`, `node_modules`, excluded or git-ignored files, and refuses `/`, a home directory and system folders), `--pull <path...>` (copies result files back, sends nothing, not with `--delete` or `--watch`), `--watch` (sync again on each local change), `-i <file>` and `--json`. With no `:path` the folder on the Cube is named after the local one. Live-tested against real Cubes at 0410870 and 78d1020; the connection changes since (keepalive, close timeout, lost-connection handling, DNS last resort) are not live-tested.

- `krova run [options] -- <command...>` runs a command on a throwaway Cube and exits with its exit code. It creates a sandbox Cube that Krova deletes by itself after `--delete-after` (default 2h), syncs the current folder, runs the command with streamed output, copies the `--pull` paths back, and deletes the Cube, also on a failure and on Ctrl-C (exit 130). Options: `--image` or `--from-snapshot`, `--vcpu`, `--ram`, `--disk`, `--region`, `--name`, `--keep`, `--dir`, `--exclude`, `--env KEY=VALUE`, `-i <private key file>`, `--wait-timeout`, `--run-timeout`, and `--cube <cube> -i <file>` to run on an existing Cube that is never deleted. Live-tested against real Cubes and a mock API at 0410870 and 78d1020; the connection changes since (keepalive, close timeout, lost-connection handling, DNS last resort) are not live-tested.

- `krova files ls`, `cat` and `rm` list, print and delete files on a Cube over its own SSH, with the SDK's SSH module. They need a private key file (`-i` or `KROVA_SSH_KEY_FILE`, plus `KROVA_SSH_KEY_PASSPHRASE` for an encrypted one) that other users cannot read. `rm` deletes one file or symlink, refuses a directory and asks first in a terminal (`-y` skips it).

- `krova exec` takes `--cwd <dir>`, `-e/--env NAME=value` (repeatable) and `--command-timeout <duration>`. The directory and the values are quoted by the SDK's `buildCommand`. The timeout stops the local `ssh` and exits with 124. It is not named `--timeout`, because that is the global API request timeout.

- `krova docker-env <cube>` prints `export DOCKER_HOST=ssh://krova-<cube id>`, and `krova docker-context <cube> [--name]` creates or updates a docker context for it and never switches the default. Both save a separate ssh config entry and the Cube's pinned host keys under `~/.config/krova/docker/` and leave `~/.ssh` alone, unless `--add-include` is given: it adds one `Include` line at the top of `~/.ssh/config` and keeps a backup as `config.krova-backup`.

- Create from a snapshot and templates. `krova cubes create --from-snapshot <id>` creates the Cube from a snapshot or template instead of an image: the Cube takes the snapshot's image, so `--image` is not needed and is refused alongside it, and a terminal session skips the image question. `--disk` is optional with it: without it the Cube gets the source Cube's disk, and a size smaller than that is refused by the API (the prompt skips the disk question too). `krova snapshots template <cube> <snapshot-id>` marks a snapshot as a template (`--off` clears the mark), `krova templates list` shows the Space's templates with their source Cube (a template is deleted with its source Cube, so every row has one), and `krova templates delete <snapshot-id>` deletes one (it looks the template up in the list to find its source Cube, and refuses an id that is not a template; the API has no templates delete route, so it uses the snapshot delete route; it asks first in a terminal and `-y` skips the prompt). Not live yet: these need the krova-cloud change to be deployed, and have not run against the live API.

- `krova sandbox validate|up|status|down`: a sandbox Cube from a `krova.yaml` spec. `validate` checks the file on your machine and lists every problem (exit 1). `up` reads the SSH key (`--identity` or `KROVA_SSH_KEY_FILE`) and the secrets first, so a missing one fails before any API call, then creates the Cube or finds it by its label and runs the setup, create, start and ready steps; running it again is safe. Secrets are names in the spec, read from the environment or a file and sent over SSH to a 0600 file on the Cube, never to the API and never printed. `status` shows the Cube and, with a key, whether the ports listen (exit 1 when there is no such sandbox); it runs the spec's `ready` command or URL only with `--run-ready`, because that runs with secrets loaded and its output cannot be masked there. `down -y` deletes it, `--stop` keeps it powered off; it needs the key that `up` used, or `--label-only` to act on the label alone. All four take `--json`. `up` lists where each secret is read from (names only) and asks before sending: a `file:` inside the spec's folder is allowed, and every environment variable and any file outside the folder needs your yes at the terminal or `--allow-secret-env NAME` / `--allow-secret-file PATH` (without a terminal and a flag it refuses). `files[].from` must stay inside the spec's folder. Ctrl-C, SIGTERM and SIGHUP stop `up` and delete the Cube it made (a second one stops at once). Control, bidi and zero-width characters in a secret source name are printed as `?` in the approval prompt. `status` logs in only to a Cube whose `sandbox-id` this key verifies, and `down` also removes a leftover Cube that has `sandbox-run`, no `sandbox-id` and is over 15 minutes old. `down` never touches a Cube with termination protection, refuses more than one match (`--all-matching` acts on all that are not protected) and leaves a Cube the key did not make, including one that only got the labels copied onto it.

### Changed

- ⛔ Behavior change: the CLI refuses a cleartext base URL. A base URL from `--base-url`, `KROVA_BASE_URL` or a saved context that is `http://` to any host except `localhost`, `127.0.0.0/8` and `::1` stops the command before it reads the key or makes a request, because the API key travels in every request; a value with no scheme, or a scheme other than `http` and `https`, stops it too. The message names the scheme and host and never the credentials in the URL. The new global flag `--allow-insecure-base-url` accepts `http://` to any host (a trusted private network or a test server). This matches the SDK's `allowInsecureBaseUrl` and krova-python's `allow_insecure_base_url`. A context saved with such a URL needs the flag on every command.
- `KROVA_ALLOW_INSECURE_BASE_URL` (`1`, `true` or `yes`, the same parsing as the MCP server) does what `--allow-insecure-base-url` does, so a script or a shell profile can set it once.

### Fixed

- `--idempotency-key` with more than 255 characters now fails with an error before the request (the SDK checks it). The API ignores such a key without a word, so the action used to run with no dedupe. A whitespace-only `--idempotency-key` (such as `"  "`) now throws the same error, because it is truthy and reaches the SDK; an empty `--idempotency-key ""` is still dropped without a message, as before.
- `krova cubes pause --wait` and `krova cubes resume --wait` no longer poll out the whole timeout when the action fails. They exit 1 with `the pause did not happen` when a pause leaves the Cube `running` again (or `stopped`, when a pause never finishes and Krova's periodic audit force-stops the Cube, keeping its disk), and with `the resume did not happen` when a refused resume puts it back to `paused`. The API claims the Cube before it answers (a pause reads `stopping` with operation `pausing`, a resume `booting` with `resuming`), so the failure counts only after the Cube was seen doing the action, in the answer or in a poll; against a server that does not report `operation`, the wait behaves as before. Tested against a mock API; not run against the live API.
- The cleartext base URL check no longer blocks the commands that make no API call. With a context saved with an `http://` URL to a private host, `krova auth logout`, `krova version`, `krova update`, `krova auth status --offline` and `krova auth migrate-keychain` failed with the refusal, so the context could not even be removed with them. They skip the check now; every command that calls the API still stops. The refusal says how to recover: pass `--allow-insecure-base-url`, set `KROVA_ALLOW_INSECURE_BASE_URL=1`, or, when the URL came from a saved context, run `krova context rm <name>`.
- `krova cubes import` could tell you to start a new import after the import had succeeded. The API claims the import and then assembles the parts before it answers the finish step, so an edge timeout (502 or 524) can arrive after the work is done, and the retry then gets 409 "Import is not in uploading state". Starting a new import at that point would make a second Cube and bill twice. The same holds when every try of the finish step ends in 429 or 5xx, or the connection drops. When the finish step ends in a 409, in 429 or 5xx on all three tries, or in a connection error, the CLI now looks the import up and acts on its real status: provisioning or complete goes on as a success (`--wait` works as before, using the Cube ID from the import); failed or expired shows the server's reason; any other status, or a lookup that fails, shows the status and import id and points to `krova imports get <import-id>`. The CLI says to start a new import only for an import that failed or expired. Other refusals (a 400, 403 or 422) are reported as before.

## 0.8.1 (2026-12-04)

### Fixed

- `krova domains add --help` and `krova domains update --help` and the README gave 60 seconds as the default for `--response-header-timeout`. The API's default is 300 seconds. The range, 10 to 3600, is unchanged.

- When the finish step of `krova cubes import` is refused, the error no longer says the import "stays open". That holds only when the API refuses before it claims the import (a 400 for the body, the size or the image, a 403 for verification or an abuse notice, a 429 for the mutation rate limit). After the claim (a 400 for a size or `--disk` mismatch, a 403 for the plan, a 429 for the create rate, a 422 for the credit, a 502 or 503 for the storage) the API marks the import failed. The message now says the CLI does not run the finish step again, so you start a new `krova cubes import`, and that the server clears an import that is never completed. The CLI still does not cancel the import. The same correction is made in the README.

## 0.8.0 (2026-12-04)

### Added

- `krova cubes import <file>`: turns a `.cube` backup archive (from `krova backups download`) into a new Cube. It reads the Cube's configuration from the archive, uploads the file in parts straight to storage (four at a time, three tries a part, with a progress line on a terminal), completes the import, and prints the new Cube. `--name`, `--vcpu`, `--ram`, `--disk`, `--image`, `--region` and `--user-data` override the archive's values (the disk can only stay the same or grow); `--ssh-key <key>` writes your key, or `--keep-ssh-keys` leaves the image's own keys alone (one of the two is required); `--wait` waits for the import and then for the Cube to run, and `--wait-timeout <seconds>` sets how long (default 2400). Before it uploads anything it checks what the API would only refuse after the whole upload: a vCPU count, RAM or disk outside the platform's ranges is refused with a message that names the flag to change (`--vcpu`, `--ram`, `--disk`), and an image that is not in `krova images` only draws a warning, because the list holds the built images and an import brings its own root filesystem. Names taken from the archive are shown escaped, so a crafted archive cannot move the cursor or clear the screen. Each part gets five minutes an attempt and three attempts, a failed upload cancels the import, and Ctrl-C during the upload stops the upload, cancels the import and exits with status 130 without ever finishing it. The finish step is tried again, three tries in all, when the API answers 429 or 5xx (a Retry-After header sets the wait); when it still fails or is refused, `krova` shows the error and the import id and does not cancel, because the import stays open for another try and the server clears imports that are never completed. `krova imports get <import-id>` and `krova imports cancel <import-id>` look at and cancel one; the API has no list of imports. Only the archive's size, name and configuration are sent to Krova; the API key is never sent to the storage URLs.

- `krova cubes update` takes every field the API's PATCH takes, in one request: `--name`, `--idle-timeout`, `--delete-after`, `--sandbox` and `--no-sandbox`, `--delete-when-stopped` and `--no-delete-when-stopped`, `--idle-action <stop|delete>`, `--auto-snapshots` and `--no-auto-snapshots`, `--backup-on-delete` and `--no-backup-on-delete`, `--termination-protection` and `--no-termination-protection`, a repeatable `--label key=value` (replaces all labels) and `--clear-labels`. Only the flags you type are sent, and a 200 that does not carry the new value is an error.

- `krova domains add` and a new `krova domains update <cube> <domain-id>` take every domain setting: `--origin-scheme`, `--proxy-protocol`, `--confirm-mixed-proxy-protocol`, `--security-headers <enforced|app_managed>`, `--response-header-timeout <seconds>`, `--max-body-mb <n|off>`, `--compression` and `--no-compression`, repeatable `--allow-ip` and `--deny-ip` with `--clear-allow-ips` and `--clear-deny-ips`, `--basic-auth-user <user|off>` with `--basic-auth-password-stdin`, and `--cors`, `--response-headers` and `--request-headers`, which take inline JSON, `@file` or `off`. There is no flag that takes the Basic Auth password on the command line. `domains add` also takes `--idempotency-key`. `set-origin` and `set-proxy-protocol` are unchanged.

- `--idempotency-key <key>` on `krova snapshots create`, `krova cubes resize` and `krova tcp add`, and `--label <text>` on `krova tcp add`.

- Sandbox options on `krova cubes create`: `--sandbox`, `--delete-after <duration>` (`5m` to `30d`, like `90m`, `24h` or `7d`; sent as whole minutes), `--delete-when-stopped`, `--idle-action <stop|delete>`, `--no-auto-snapshots`, `--no-backup-on-delete` and a repeatable `--label key=value`. A bad value fails before a request is sent. When a sandbox flag asked for an auto-delete and the server does not report the Cube as deleting itself, the CLI warns on stderr, because an older server ignores the fields and the Cube is permanent.

- `krova cubes extend <cube> <duration>`: moves the Cube's delete deadline later, to that long from now (`5m` to `30d`). It replaces the old deadline, so it is also the keep-alive. It reads the Cube first and refuses, sending nothing, a Cube with no deadline and a deadline that would be earlier. It fails, and reports no extension, when the server returns no deadline. `krova cubes update <cube> --delete-after <duration|off>` is the setter: it sets or shortens a deadline, and `off` removes it. With `--idle-timeout` it is one request, so both apply or neither does. `krova cubes get` shows `Deletes when stopped`, and `power-off` says that a Cube with `deleteWhenStopped` on is deleted, disk included.

- `krova ls --label key=value` (and `krova cubes list --label`), repeatable: only Cubes that have every label, exactly. `krova cubes get` shows `Deletes at` and `Labels`.

- `--idle-timeout <minutes>` on `krova cubes create`, and a new `krova cubes update <cube> --idle-timeout <minutes|off>`: Krova powers the Cube off after that many minutes without activity. The value is a whole number from 10 to 10080, or `off` (sends `null`); anything else fails before a request. `krova cubes update` with no flag is an error. `krova cubes get` shows `Idle timeout` (`off` or `N min`) and `Last active`, and `--json` includes `idleTimeoutMinutes` and `lastActiveAt`; both show `-` on a server that does not send them. This needs a server with the idle-timeout feature. On a server without it, `cubes update` fails with the server's message (or says the server did not apply the flag), and `cubes create` warns on stderr that the flag was probably ignored.

- `krova cubes rename <cube> <new-name>`: renames a Cube (1 to 64 printable characters; names do not have to be unique). `--json` prints the updated Cube. A running Cube's hostname changes on its next cold restart.

- `krova cubes resize <cube> [--vcpu <n>] [--ram <gb>] [--disk <gb>] [-y]`: changes a Cube's vCPU, RAM and/or disk; send only what changes, and disk can only grow. It prints the job, each size before and after, and whether the API applies it live (`Applied live: the Cube does not restart.`) or restarts the Cube. In a terminal it first shows the current and new size and asks `[y/N]`, because some changes restart the Cube; `-y, --yes` skips the question and with no terminal (scripts, pipes) it runs without one. `--json` prints the API's result (`jobId`, `isLive`, `requiresRestart`, `previous`, `requested`) with the Cube `id`. A host without room for the size says so and suggests a smaller one.

- `krova whoami` shows when the API key expires (`Key expires`, an ISO date with the days left, or `never`), and `whoami --json` adds `apiKeyExpiresAt` (a date, or `null` for a key that never expires). Nothing is shown when the server does not say (an older server, or an OAuth login).

- `krova update`: asks the npm registry for the latest `@krovacloud/cli` and compares it with the installed version. It never installs anything: it prints `krova <latest> is available (you have <current>). Update with: npm install -g @krovacloud/cli@latest`, or `krova <version> is the latest version.` when there is nothing newer. `--json` prints `{ "current", "latest", "updateAvailable", "command" }`. A registry failure exits 1. `latest` is printed in plain `MAJOR.MINOR.PATCH[-prerelease]` form (no leading `v`, no build metadata). The check gives up after 10s, or sooner with a smaller `--timeout`. `KROVA_NPM_REGISTRY` overrides the registry base URL for mirrors.

- `krova tunnel <cube> [localPort:]cubePort` and `krova connect <cube> --port <cubePort> [--local-port <n>]`: a private SSH tunnel to a port inside a Cube, bound to `127.0.0.1` only, over the same pinned host keys and strict host-key checking as `krova ssh`. `connect` picks a free local port and prints the endpoint (`--json` prints `host`, `port`, `cube` and `cubePort`). Both accept `-i, --identity`. Prefer them to a public `krova tcp add` mapping for databases.

- `krova psql`, `krova redis` and `krova mysql`: open a private tunnel on a free local port, run `psql`, `redis-cli` or `mysql` against it, close the tunnel when the client exits, and exit with the client's code. Flags: `--user`, `--db`, `--port`, `-i`. Passwords are never taken as flags. A missing client is reported before anything connects.

- `krova exec <cube> -- <command...>`: run a command on a Cube over SSH without a terminal and exit with its exit code.

- `krova cp [-r] [-i <file>] <src> <dst>`: copy files between this machine and a Cube with `scp`. Exactly one side is `<cube>:<path>`; both-remote, both-local and a remote path starting with `-` are rejected.

- `krova auth logout [--context <name>]`: removes a saved context (the current one by default) and its API key from this machine. The key itself keeps working until you revoke it in the dashboard (Settings > API keys). If that was the current context and another one takes over, it prints `Now using <name>.`. `--json` prints `{ "context": "<name>", "result": "logged_out", "current": "<name>" | null }`.

- `--show-secrets` on `krova whoami`, `krova auth status` and `krova context list`: prints the full API key. It stays masked by default, in text and in `--json`. With the flag, `whoami --json` and `auth status --json` return `apiKey` in place of `apiKeyMasked`.

- `krova cubes delete` and `krova snapshots rm` take `-y, --yes`. In a terminal they now ask `[y/N]` before deleting; with no terminal (scripts, pipes) they run without a prompt, as before.

- `krova tcp add` warns on stderr when the port would be open to the whole internet (no `--whitelist`, or `0.0.0.0/0` or `::/0`) and suggests `--whitelist` or `krova tunnel`. In a terminal it also asks `[y/N]`; `-y, --yes` skips the question. With no terminal it adds the mapping as before.

- `krova cubes create` now asks for anything you leave out when run in a terminal: name, image and region from the catalog, vCPUs, RAM and disk, and an SSH public key (it offers `~/.ssh/id_ed25519.pub` and `~/.ssh/id_rsa.pub`, public keys only). It shows a one-line summary and asks `[Y/n]` before creating; `-y, --yes` skips that. Without a terminal, or with `--json`, nothing is prompted and a missing `--name`, `--image` or `--ssh-key` fails exactly as before.

- `krova completion <bash|zsh|fish>` prints a shell completion script for the commands, subcommands, aliases and flags of the installed version. `krova completion --help` shows how to install it for each shell.

- Global `-o, --output <format>` (`table` by default, or `json`). `-o json` is the same as `--json`; any other value fails with a one-line error.

- Errors with a status of 401, 403, 404, 409, 429 or 5xx, and connection failures, now print one extra line on what to try next, for example `Your API key was rejected. Run krova login, or check krova whoami.` for a 401 and `Could not reach <base URL>. Check your connection or KROVA_BASE_URL.` when the server cannot be reached. Nothing changes with `--json`.

- `krova login` and `krova cubes create` show a spinner on stderr while they wait, only in an interactive terminal and never with `--json`.

- `krova backups`: `list`, `get <backup>`, `download <backup>`, `share <backup> <destination-space-id> [--idempotency-key <key>]`, `shares`, `accept <share-id>`, `decline <share-id>` and `cancel <share-id>`. A backup can be named or given by ID. `download` warns on stderr that the printed link works for anyone who has it until it expires. These need the Backups permissions on the key's member (View Backups to read, Manage Backups for the rest).

- `krova domains add --proxy-protocol <v1|v2>` and
  `krova domains set-proxy-protocol <cube> <domain-id> <v1|v2|off>`: send a
  PROXY protocol header naming the visitor on each connection to the Cube. Both
  take `--confirm-mixed-proxy-protocol` to save a setting that differs from
  other domains on the same Cube port.

- API keys now go to the OS keychain: macOS Keychain (through the `security` tool) and, on Linux, the Secret Service (through `secret-tool`). `krova login` and `krova auth login` store the key there under service `krova-cli`, account = the context name, and keep only the context's settings plus `keyStorage: "keychain"` in `config.json`. Each write is read back before the key is trusted. When no keychain is available (Windows, headless Linux, `secret-tool` missing, or the call fails) the key stays in the `0600` config file and one line on stderr says why. Existing file contexts keep working; nothing is migrated unless you ask. `--api-key` and `KROVA_API_KEY` still win and never touch the keychain.

- `krova auth migrate-keychain`: moves the API keys saved in the config file into the keychain. A key leaves the file only after the keychain returns the same value. `--json` prints `{ "keychain": "<name>", "results": [{ "context", "result": "migrated" | "skipped" | "failed", "detail"? }] }`; it exits 1 if any context failed.

- `KROVA_NO_KEYCHAIN=1` forces new keys into the config file, for CI. It does not stop `krova` from reading a key that is already in the keychain.

- `krova whoami`, `krova auth status` and `krova context list --json` show where the key lives (`apiKeyStorage` / `keyStorage`: `keychain` or `file`), and `krova auth logout`, `krova context delete` and `krova context rename` delete or move the keychain item with the context, and only after the config file is saved. `krova context list` no longer reads the keychain unless you pass `--show-secrets`. The config file is now written atomically. Context names cannot start with `-`.

- `krova cubes create --wait` blocks until the Cube is running, and `--wait-timeout <seconds>` (default 300) sets how long. On a terminal it shows a progress line; with `--json` it prints the final Cube. It exits 1 with a clear message if the Cube lands in `error` or the time runs out.

- `krova cubes wait <cube> [--state running] [--timeout <seconds>]`: wait for a Cube to reach a state (any of `pending`, `booting`, `running`, `stopped`, `stopping`, `resizing`, `error`, `deleted`). It prints `Cube <id> is running` (`--json` prints the Cube) and exits 1 on a timeout (default 300 seconds) or when the Cube enters `error` or `deleted`.

### Fixed

- Bug: `krova cubes list`, `krova ls` and every command that takes a Cube name or ID read only the first page of the Space's Cubes, which the API makes 10 Cubes. In a Space with more than 10 Cubes the list was cut short, and `krova <command> <cube>` failed for the 11th Cube onward, even by exact ID. They read every page now. This needs `@krovacloud/sdk` 0.6.0.

- `krova auth login --context <name>` and `krova login --context <name>` save the context under the name you give. They used to save it as `default`.

- `--base-url` and `KROVA_BASE_URL` take a bare origin such as `https://krova.cloud` for every request the CLI makes, including the login and key checks, the same way the SDK does: a bare origin gets `/api/v1`, trailing slashes are dropped, and any other path is kept.

- `krova psql --help`, `redis` and `mysql` show each default once.

- `krova cubes list | head -1` and other pipes that close early end quietly with status 0, as standard tools do, instead of printing an `EPIPE` stack trace. Other write errors are still reported.

- `krova tunnel` prints `Forwarding ...` only once the local port is listening, so a tunnel that fails to start no longer claims to be forwarding.

- `krova login` on Windows no longer passes the verification URL through `cmd.exe`: it opens the browser with `rundll32` and no shell. A URL containing `& | ^ < > "` (or `%` on Windows) is not opened; the CLI prints it so you can open it yourself. The URL it opens is now the normalized form of the one the server sent.

## 0.6.2

### Changed

- Docs-only republish: `krova domains records <cube> <domain-id>` (the 0.6.0
  feature) is now documented in the README. No code change.

## 0.6.1

### Changed

- Automated patch republish (2026-08-27, PR #46): the package is now built with
  **tsdown** (replacing the unmaintained tsup) and formatted with **oxfmt**
  (replacing Prettier). No behavior change.

## 0.6.0

### Added

- `krova domains records <cube> <domain-id>` — the DNS records a domain needs
  and whether each one resolves yet.
- `krova domains add` now prints the records to publish. Attaching a domain does
  nothing until they exist, and for a wildcard two of the three were not
  discoverable from anything the CLI printed.

## 0.5.1

### Changed

- Republished to validate the automated release pipeline. No code changes.

## 0.5.0

### Added

- `krova domains` (list / add / rm) — manage a Cube's custom domains.
- `krova snapshots` (list / create / restore / rm) — snapshot and restore a
  Cube's disk.
- `krova tcp` (list / add / rm) — manage a Cube's TCP port mappings, with an
  optional `--whitelist` IP allow-list.
## 0.4.3

### Fixed

- `webhooks listen --addr` now correctly parses a bare hostname (e.g.
  `localhost`), a bare port, and IPv6 (`[::1]:4666`, `::1`). A bare host was
  previously replaced with `127.0.0.1`.

## 0.4.2

### Fixed

- `krova pricing` now shows the per-resource hourly **rates** — it previously
  printed only the volume-tier multipliers and dropped `rates`/`currency`/`note`.
- A one-off `--base-url` / `KROVA_BASE_URL` is no longer persisted into the
  stored context.
- `auth login --space` is honored instead of being overwritten by the resolved
  space.
- `cubes create` validates `--vcpu/--ram/--disk` are positive integers instead
  of forwarding `null`.

## 0.4.1

### Changed

- Re-homed into the **krova-node** monorepo. The source now lives at
  `github.com/krovacloud/krova-node` — this release restores npm provenance and
  the correct repository link (the previous per-package repo was made private).

