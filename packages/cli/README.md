# @krovacloud/cli

The [**Krova Cloud**](https://krova.cloud) command-line interface (`krova`) — manage Cubes (Firecracker
microVMs), browse the catalog, log in through your browser, and SSH into a Cube,
all from your terminal. A pure Node.js CLI built on
[`@krovacloud/sdk`](https://www.npmjs.com/package/@krovacloud/sdk) — no native
binary, no Go toolchain.

```sh
npm i -g @krovacloud/cli
krova --help
```

Requires Node.js ≥ 22.

Every list command (Cubes, backups, backup shares, domains, previews, snapshots, templates, TCP mappings and webhooks) reads every page of the API's paginated list at 100 items a page and prints the complete result; there are no `--page` or `--limit` flags.

## Log in

```sh
krova login            # browser device-authorization flow (--no-browser only prints the URL)
# or paste an API key:
krova auth login       # prompts (hidden) for a kro_… key
krova whoami           # confirm the active context + space
```

Logins are saved as named **contexts** in `~/.config/krova/config.json` (mode `0600`) — switch accounts/spaces like `kubectl`/`aws` profiles. The file format is compatible with the previous CLI, so existing logins keep working.

The API key itself goes to your OS keychain when there is one: the macOS Keychain (via `security`) or the Linux Secret Service (via `secret-tool`, from `libsecret-tools`), under service `krova-cli` with the context name as the account. The config file then holds only the context's settings and `"keyStorage": "keychain"`. Without a keychain (Windows, headless Linux, `secret-tool` not installed, or the keychain call fails) the key stays in the `0600` config file and `krova` prints one line on stderr saying so. `krova whoami` and `krova auth status` show which one is in use.

```sh
krova auth migrate-keychain   # move keys already saved in the config file into the keychain
```

Keys in an existing config file keep working and are never moved unless you run that command. `KROVA_NO_KEYCHAIN=1` forces new keys into the config file (for CI). `--api-key` and `KROVA_API_KEY` always win and never touch the keychain.

The keychain item is keyed by context name only (service `krova-cli`, account = the name), so two config directories (for example different `XDG_CONFIG_HOME` values) that use the same context name share one keychain item. Use different context names if you keep separate configs. Context names cannot start with `-`.

The keychain keeps the key out of plaintext files, in backups of your home directory and in dotfile repos. It does not protect the key from other programs running as you: any process in your login session can ask the keychain for it, and may get a prompt or not depending on your system.

On macOS the key is passed to `security` on its standard input, never as a command-line argument, so other users on the machine cannot see it in the process list. `secret-tool store` reads the key from standard input too.

```sh
krova context list
krova context use <name>
krova context current            # print the active context's name
krova context rename <old> <new>
krova context delete <name>
krova auth logout [--context <name>]   # remove a saved context and its key from this machine
```

`krova auth logout` only clears the local copy. The API key keeps working until you revoke it in the dashboard (Settings > API keys).

`krova whoami`, `krova auth status` and `krova context list --json` mask the API key. Add `--show-secrets` to print it in full.

## App platform

On an app-platform Space, `krova` deploys an app in one command and manages apps, projects, domains, env, mounts, volumes, builds, databases, backups and usage. Legacy Cube commands keep working on legacy Spaces.

```sh
krova init                          # write krova.toml (app, project, source, build, env defaults)
krova launch                        # detect the Git remote, create/reuse app, set env, deploy, stream logs, print URL
krova launch --image nginx:1.27     # deploy a container image instead of a Git repo
krova launch --name web --project shop --env NODE_ENV=production --yes
krova deploy web                    # redeploy an existing app (--image / --commit / --message)
krova apps list                     # list/get/status/open/update/start/stop/restart/rollback/destroy
krova apps update web --image nginx:1.28 --port 8080   # change the spec; applies on the next deployment
krova apps logs web --follow        # runtime logs (--tail, --since, --until, --service, --after-line, ...)
krova mounts list|add|update|rm web # app mounts (volumes, bind directories, inline files)
krova volumes list web              # named volumes with their backup pointers
krova build estimate web            # build-memory estimate and active build counts
krova build purge-cache web         # clean the saved build cache (--idempotency-key)
krova apps previews list|create|get|rm  # preview deployments (--ref-type branch|tag|commit|pr|image, --commit-sha); create prints the private link ONCE
krova deployments list|get|cancel   # deployment history, step timeline and cancel
krova deployments build-logs <id>   # numbered build output (--tail, --after-line)
krova logs -a web -f                # deployment/build logs; -f follows until it finishes
krova env list|set|unset|import|export  # -a <app>; `env set KEY VALUE --secret --scope build`; `env import [.env]`; `env export [--format dotenv|json]`
krova env shared list|set|unset     # workspace-shared variables merged under every app
krova domains add example.com --app web   # prints the one routing CNAME; list/remove with --app
krova domains records example.com --app web   # app domain DNS record and verification state
krova domains verify example.com --app web    # re-check a custom domain's DNS and route
krova projects list|create|get|update|delete|apps|databases
krova usage                         # this month's usage, overage estimate and cap (also `krova billing`)
krova cap                           # read the spend cap; `krova cap set 40` sets it (asks first; --yes skips)
krova scaling                       # usage-based scaling state; `krova scaling on|off [--cap <usd>]`
krova db create cache --engine redis   # list/get/links/link/unlink
krova templates list|get|deploy     # stack templates (legacy snapshot templates keep working)
krova templates deploy postgres --database-only --confirm-requires   # database subset; confirm Cube growth
krova templates run|retry|cancel <run-id>   # template run status, retry and cancel
krova backups create|list|restore|rm --app web   # policies, destinations, download and log subcommands too
krova backups log <backup-id> --app web          # app backup run log
krova backups policies run <policy-id> --app web # queue a manual run of a policy
```

`krova.toml` (or `krova.json`) holds non-secret project settings: `app`, `project`, `[source]` (`type = "git"` with `provider/owner/repo/ref`, or `type = "image"` with `image`), `[build]` and `[env]` defaults. `.env` and `--env KEY=VALUE` supply secret values at launch and are never written to `krova.toml`. Local directory/Dockerfile upload is not supported by the v1 API yet: launch from a Git remote or pass `--image`.

The app platform has no manual resize, upgrade, downgrade or pause: the only size controls are the usage-based scaling switch (`krova scaling on|off`) and the spend cap (`krova cap set`). `krova auth whoami` is the same check as `krova whoami`.

## Cubes

```sh
krova list                         # list Cubes (alias: krova cubes list, ls)
krova get <cube>                   # show one Cube (name or ID)
krova cubes create \
  --name web --image ubuntu-24.04 \
  --vcpu 1 --ram 1 --disk 10 \
  --ssh-key "$(cat ~/.ssh/id_ed25519.pub)"
# More create options: --region <slug> (see `krova regions`; omit it, or use auto, for any region with capacity), --user-data <script>
# (cloud-init), --idempotency-key <key> (retries are safe for 24 hours),
# --termination-protection, --idle-timeout <minutes>, --wait, and the sandbox
# options below (--sandbox, --delete-after, --delete-when-stopped, ...)
krova cubes wait <cube>              # block until the Cube is running (--state, --timeout <seconds>)
krova cubes power-off <cube>     # --force kills the process at once (no graceful shutdown; the next start may run fsck)
krova cubes wake <cube>            # power-off, wake, restart, delete and snapshots restore all take --idempotency-key <key>
krova cubes restart <cube>   # cold restart — the only way to pick up a new kernel
krova cubes pause <cube>     # pause with the memory: CPU and RAM are freed (a Sandbox gives them back to the pool) (--wait, --idempotency-key)
krova cubes resume <cube>    # carry on where it left off; open connections reset (--wait, --idempotency-key)
krova cubes ssh-port <cube> --port 2222   # in-Cube sshd port, NOT the host port
krova cubes rename <cube> <new-name>      # 1-64 printable characters; names need not be unique
krova cubes resize <cube> --vcpu 4 --ram 8 --disk 40   # any of the three; disk only grows
krova cubes update <cube> --idle-timeout 60   # power off after 60 idle minutes (10 to 10080); "off" turns it off
krova cubes extend <cube> 24h        # move the deadline later, to 24 hours from now (5m to 30d)
krova cubes update <cube> --delete-after off   # remove the deadline (or a new duration to move it)
# `cubes update` takes every field the API can change, in one request; only the flags you type are sent:
#   --name, --idle-timeout, --delete-after, --sandbox / --no-sandbox, --delete-when-stopped / --no-delete-when-stopped,
#   --idle-action stop|delete|pause, --auto-snapshots / --no-auto-snapshots, --backup-on-delete / --no-backup-on-delete,
#   --termination-protection / --no-termination-protection, --label key=value (repeat; replaces ALL labels), --clear-labels
krova cubes update <cube> --no-sandbox --label team=ml   # make a sandbox permanent, and label it
krova ls --label team=ml             # only Cubes with this label (repeat --label to add terms)
krova cubes import backup.cube --ssh-key "$(cat ~/.ssh/id_ed25519.pub)" --wait   # a new Cube from a .cube backup archive
krova imports get <import-id>        # an import's status, the Cube it makes, and why it failed
krova imports cancel <import-id>     # only while it is still uploading
krova cubes protect <cube>           # turn on termination protection: delete is refused until it is off
krova cubes unprotect <cube>         # turn it off again
krova cubes delete <cube>            # asks first in a terminal; -y/--yes skips the prompt
krova cubes create ... --billing pool|monthly   # which rail pays for the Cube (see "Sandbox Pool and monthly Cubes")
krova cubes cancel <cube> [--keep-backup]   # monthly Cube: delete it when its paid month ends
krova cubes undo-cancel <cube>       # take that back before then
krova cubes promote <cube>           # Sandbox to monthly: the full monthly price is charged now
krova cubes demote <cube>            # monthly Cube to Sandbox when its paid month ends, no refund
krova cubes undo-demote <cube>       # clear a scheduled demote
krova cubes convert <cube>           # legacy (hourly) Cube to Sandbox
krova cubes migrate <cube>           # legacy (hourly) Cube to monthly, charged now
```

In a terminal, `krova cubes delete` and `krova snapshots rm` ask `[y/N]` before deleting, because it is permanent. In scripts and pipes (no terminal) they run without a prompt, as before. Pass `-y, --yes` to skip it.

`krova cubes pause` writes the Cube's memory and device state to its server's disk and ends its process, so the Cube stops using CPU and RAM. A paused Sandbox gives its vCPU and RAM back to the Sandbox Pool, and its disk plus the memory file (rounded up to a whole GB) still count against the pool; a monthly Cube keeps its monthly price. A pause or a power-off of a Sandbox is refused with `409` `stopped_limit` while the space already holds the most stopped or paused Sandboxes it may (`krova pool usage` shows the count). `krova cubes resume` loads the memory again and the Cube carries on with its processes and in-memory state intact; open network connections reset. While a Cube is paused, `wake`, `restart`, `resize`, `snapshots restore` and a move are refused with 409 `cube_paused`; power-off, delete, snapshots, rename and labels still work. A Cube with more than 32 GB of RAM, or in a space with no plan, cannot pause, and a pause lasts at most 7 days (the Cube is then powered off, and a `cube.pause_expiring` webhook is sent about 24 hours before). Both commands only queue the change: `--wait` blocks until the Cube is `paused` (or `running` for `resume`; it stops at once if the memory could not be loaded and the Cube ended `stopped`, and `krova cubes wake` then boots it fresh). `--wait` also exits 1 with a message when the action did not happen: a pause that failed (the Cube is back to `running`, or ended `stopped` when the pause never finished and Krova stopped it) or a resume the server refused (back to `paused`, memory kept). It counts that only after the Cube was seen pausing or resuming, so a Cube that still reads `running` before the pause starts is not taken for a failure. Replaying an old successful pause with the same `--idempotency-key` within 24 hours returns the saved answer, which can make `--wait` report a failure for a pause that did happen; use a fresh key to wait on a new pause; `--wait-timeout <seconds>` limits it, and `krova cubes wait <cube> --state paused` waits for it separately. `krova cubes create` and `update` take `--idle-action pause` with `--idle-timeout`, so an idle Cube is paused rather than powered off.

While a backup of a Cube is running, `krova cubes power-off` and `krova cubes resize` are refused with `409` `snapshot_in_progress` and nothing changes (a size decrease of a monthly Cube is still accepted): try again in a few minutes.

Making a monthly Cube smaller queues nothing: the CLI says the resize is scheduled and when it takes effect, the end of the paid cycle.

`krova cubes resize` sends only the sizes you give it. The API queues the change and says whether it is applied live or restarts the Cube; the Cube keeps its size until then, so check it with `krova cubes get <cube>`. In a terminal it first shows the current and new size and asks `[y/N]`, because a RAM decrease, or a vCPU change on a Cube that cannot hotplug, restarts the Cube. Scripts and pipes run without a prompt, and `-y, --yes` skips it. A Sandbox must fit in the pool and stay within the largest Sandbox (`krova pool usage`); a monthly Cube moves between its five sizes, and a bigger size charges the price difference at once, so it needs `billing.manage` and a key that is not limited to one Cube (`409` `capacity_full`, or `cycle_ended` while the paid month waits to renew, are refusals; a smaller size is still accepted). `krova whoami` shows when the API key expires (`never` for a key that does not).

`--idle-timeout <minutes>` (on `krova cubes create` and `krova cubes update`) powers a Cube off after that many minutes without activity, so a forgotten Cube frees its CPU and RAM (a stopped Sandbox keeps its disk in the pool, and a monthly Cube keeps its monthly price). It takes a whole number from 10 to 10080 (7 days), or `off`; anything else fails before a request is sent. `krova cubes get` shows `Idle timeout` (`off`, or `N min`) and `Last active`, and `--json` includes `idleTimeoutMinutes` and `lastActiveAt`.

Sandbox options on `krova cubes create` make a Cube that deletes itself, so use them only for a Cube you can lose. `--sandbox` is the shortcut: the Cube deletes itself after 24 hours, with automatic snapshots and the backup kept on delete off. `--delete-after <duration>` sets the deadline (`5m` to `30d`, written like `90m`, `24h` or `7d`; anything else fails before a request is sent), `--delete-when-stopped` deletes the Cube when it stops, and `--idle-action <stop|delete|pause>` with `--idle-timeout` deletes it (or pauses it), rather than powering it off, after an idle stretch. `--no-auto-snapshots` and `--no-backup-on-delete` turn those two off, and `--label key=value` (repeat it, up to 32) attaches labels. A flag you give wins over `--sandbox`, but a sandbox must still delete itself. A Cube with termination protection can't have an auto-delete. If the server does not report the new Cube as deleting itself (an older server), the CLI warns on stderr, because the Cube is then permanent.

`krova cubes extend <cube> <duration>` moves the deadline later, to that long from now, `5m` to `30d`. It replaces the old deadline, it does not add to it, so running it again keeps the Cube alive; it prints the new deadline, and fails if the server did not set one. It reads the Cube first and refuses, sending nothing, a Cube with no deadline (it would create one) and a deadline that would be earlier (it would shorten it); `krova cubes update --delete-after` is the command that sets, shortens or removes a deadline. `krova cubes update <cube> --delete-after <duration|off>` sets the deadline to that long from now (including on a Cube with none, and a shorter one), or removes it with `off`. `--idle-timeout` and `--delete-after` can be given together and go out as one request, so both apply or neither does. Krova sends a `cube.expiring` webhook when a deadline is less than 10 minutes away, and again if you move it. `krova cubes get` shows `Deletes at`, `Deletes when stopped` and `Labels`, and `--json` includes `deleteAt`, `sandbox` and `labels`. `krova ls --label key=value` (also `krova cubes list`) keeps only Cubes that have every label you give, exactly; up to 10 terms. A bad `--label` fails before a request is sent, so a typo never lists every Cube. ⛔ `krova cubes power-off` deletes a Cube that has `deleteWhenStopped` on, disk included: check `krova cubes get` first.

`--termination-protection` on `krova cubes create` (or `krova cubes protect` later) makes the API refuse to delete the Cube, with a `409`, until `krova cubes unprotect` turns it off. `--ram` takes whole GB only.

The API limits how many Cubes a space can create, per minute and per month, to stop abuse, and deleted Cubes count toward it. `krova cubes create` (and any other way of creating a Cube) fails with a `429` once the space is over the limit. The API's `Retry-After` header says how long to wait before trying again. Every authenticated call, reads included, counts toward 600 requests per 60 seconds per API key. Changes are also limited per space, to 600 per 60 seconds, and starting, stopping, pausing and resuming have no per-space limit of their own. A space that already ran hourly Cubes is instead limited to its Running Cubes limit a minute (never fewer than 10), with starts and stops counted apart from other changes. Setting the Sandbox Pool, promote, migrate, convert, and a monthly create or monthly resize that may charge the saved card also share a budget of 20 an hour per space.

`<cube>` is a Cube **name or ID** — a unique name resolves automatically.

Add `--wait` to `krova cubes create` to block until the Cube is running, with `--wait-timeout <seconds>` (default 300). `krova cubes wait <cube> [--state running] [--timeout <seconds>]` does the same for a Cube that already exists, and works for any state (`stopped`, for example). On a terminal you get a progress line; with `--json` you get the final Cube. A timeout, or a Cube that lands in `error` or `deleted`, exits 1 with a one-line message, so it drops into scripts and CI:

```sh
krova cubes create --name web --image ubuntu-24.04 --ssh-key "$(cat ~/.ssh/id_ed25519.pub)" --wait
krova cubes wait web --state stopped --timeout 120
```

In a terminal, `krova cubes create` asks for whatever you leave out. Run it with no flags to pick the name, image, region, size and SSH key from lists:

```sh
krova cubes create                     # asks for everything
krova cubes create --name web --vcpu 2 # asks for the image, region, RAM, disk and key
```

It reads only `~/.ssh/id_ed25519.pub` and `~/.ssh/id_rsa.pub` (public keys, never private ones) to offer your key, and shows a one-line summary with `[Y/n]` before it creates anything. The region prompt takes a number, a slug, or `auto`; Enter lets Krova choose any region with capacity. Add `-y` / `--yes` to skip that question. A fully flagged command never asks anything, and without a terminal (scripts, CI) or with `--json` nothing is prompted: a missing `--name`, `--image` or `--ssh-key` is an error, as before.

### Sandbox Pool and monthly Cubes

A Cube is paid for in one of three ways, shown by the `BILLING` column of `krova list` and the `Billing` row of `krova cubes get`: `pool` is a Sandbox drawn from the space's Sandbox Pool (vCPU and GB of disk bought for the whole space, RAM fixed at 2 GB per vCPU, no price of its own), `monthly` is a Cube with a flat monthly price, and `legacy` is the per-second hourly Cube that only spaces already billing by the hour still have. A plan gives credit and features, never a pool. This is not the sandbox options above, which make a Cube delete itself.

⛔ Breaking in 0.11.0: `krova cubes get` no longer prints `Cost/hour` (the API no longer sends `costPerHour`), `krova list` has a `BILLING` column, and `--json` output has `billing`, `monthlyPriceUsd`, `paidThrough` and `cancelAtCycleEnd` on every Cube and no `costPerHour`. `krova pricing` lists the plans, the pool sizes and the monthly Cube sizes first, and the hourly rates last, labeled as the prices of legacy Cubes.

```sh
krova pool show                       # state (exempt, no_plan, no_pool, active), size, monthly price, period, any scheduled change (needs billing.view)
krova pool menu                       # the fixed sizes with their price, and the bounds of a custom size
krova pool preview --vcpu 4 --disk 80 # what a size charges now, at the end of the period and at the next renewal; changes nothing
krova pool set --vcpu 4 --disk 80     # buy or resize the pool: MOVES MONEY, shows the price first in a terminal (needs billing.manage; -y skips the question)
krova pool set --cancel               # end the pool at the end of the period; nothing is deleted (the same as --vcpu 0 --disk 0)
krova pool usage                      # what the Sandboxes use of the pool, the counts and the stopped-Cube limit

krova cubes create --name ci --image ubuntu-24.04 --ssh-key "$(cat ~/.ssh/id_ed25519.pub)" --vcpu 2 --ram 4 --disk 40 --billing pool
krova cubes create --name db --image ubuntu-24.04 --ssh-key "$(cat ~/.ssh/id_ed25519.pub)" --vcpu 1 --ram 2 --disk 40 --billing monthly   # one of the five sizes in `krova pricing`
```

`krova pool set` takes `--request-id <id>` (8 to 64 characters; an increase is never charged twice for the same id) and `--idempotency-key <key>`. An increase is charged now, prorated to the day, from plan credit, then the balance, then the saved card; a decrease takes effect at the end of the period and is refused while the space uses more than the new size. `--billing monthly` charges the flat monthly price at once, so it needs `billing.manage` as well as the create permission, and its size must be one of the five in `krova pricing`; with `--billing` left out the space decides (an hourly space keeps making hourly Cubes, a space with a pool makes Sandboxes, a paid plan with no pool is refused with `no_pool`, and no paid plan with `no_plan`).

A monthly Cube cannot be deleted: `krova cubes cancel <cube>` runs it to the end of the month it already paid for, then deletes it, with nothing charged or refunded (`--keep-backup` keeps a backup of its disk, refused if the plan keeps none), and `krova cubes undo-cancel` takes that back until then. `promote`, `demote`, `convert` and `migrate` move a Cube between the rails and need both `cube.manage` and `billing.manage`; `cancel`, `promote`, `convert` and `migrate` ask `[y/N]` in a terminal (`-y` skips it, scripts and pipes run without a prompt), and every one takes `--idempotency-key <key>`.

A refusal of the billing rails is a `409` with a `code`, and the CLI prints the API's message and a hint for the code instead of the generic "try again": `no_plan`, `no_pool`, `pool_full` (the message names the short resource and the price of adding it), `capacity_full`, `stopped_limit`, `insufficient_funds`, `period_ended`, `cycle_ended`, `cancel_pending` and `cube_in_error`. A key limited to one Cube gets `403` `forbidden_cube_scoped_key` on the pool commands, on `cubes create`, and on `cancel`, `undo-cancel`, `promote`, `demote`, `convert` and `migrate`, which move money. The CLI repeats a call after a `429` or a `503`, except that a `503` on a create, `pool set`, `promote`, `convert`, `migrate` or `resize` is repeated only when the call carries `--idempotency-key` (or `--request-id` for `pool set`), so a repeat can never charge twice.

## SSH

```sh
krova ssh <cube>                    # interactive shell
krova ssh <cube> -- uname -a        # run a command non-interactively
krova ssh <cube> -i ~/.ssh/id_ed25519 -L 8080:localhost:80   # -L (--local-forward) and -R (--remote-forward), repeatable
```

The CLI fetches the Cube's SSH endpoint — including **which user to log in as**
— so you never have to remember it. That is `ubuntu` on Ubuntu images and
`debian` on Debian images, both with passwordless `sudo` (`sudo su` for a root
shell); Cubes created before August 2026 log in as `root`. Direct root SSH is
disabled on the newer images, which is why the CLI reads the user from the API
rather than assuming one.

When the server provides them the CLI also **pins the host keys** to
`~/.config/krova/known_hosts` with strict host-key checking (no
trust-on-first-use window). The destination is always passed after
a `--` separator, with host/user validated against option-injection — a hostile
value aborts before `ssh` ever runs.

### Private tunnels, database clients, exec and copy

These use the same pinned host keys and strict host-key checking as `krova ssh`. For a database, a private tunnel is safer than a public `krova tcp add` mapping: the port is only reachable from your machine, over your SSH key.

```sh
krova tunnel <cube> 5432               # localhost:5432 -> the Cube's port 5432
krova tunnel <cube> 15432:5432         # localhost:15432 -> the Cube's port 5432
krova connect <cube> --port 5432       # free local port (or --local-port <port>), prints localhost:<port>
krova connect <cube> --port 5432 --json
krova psql <cube> [--user postgres] [--db postgres] [--port 5432]
krova redis <cube> [--port 6379]
krova mysql <cube> [--user root] [--db <name>] [--port 3306]
krova exec <cube> -- uname -a          # no terminal; exits with the remote exit code
krova exec <cube> --cwd /srv/app -e NODE_ENV=test --command-timeout 5m -- npm test
krova cp ./site.tar.gz <cube>:/tmp/    # upload (scp)
krova cp -r <cube>:/var/log ./logs     # download a directory
```

`exec --cwd <dir>` and `-e NAME=value` (repeatable) are quoted for you, so a value with spaces, quotes or `$(...)` stays data. `--command-timeout 90`, `30s`, `2m` or `1h30m` stops the command and exits with 124; it ends the local `ssh`, and whether sshd stops the remote command is up to sshd. The global `--timeout` is still the API request timeout. Commands and files go over the Cube's own SSH unless you pass `--api`.

### Files on a Cube

```sh
krova files ls <cube> [path]             # name, kind, size, modified (UTC), mode; --json for a script
krova files cat <cube> <path> > out.txt  # the file's exact bytes on stdout
krova files rm <cube> <path>             # one file or symlink; a directory is refused; -y skips the prompt
```

These use the SDK's SSH module, not the system `ssh`, so they need a private key file: `-i <file>` or `KROVA_SSH_KEY_FILE` (and `KROVA_SSH_KEY_PASSPHRASE` for an encrypted key). The file must not be readable by other users, as with `ssh`. The connection is checked against the Cube's pinned host keys, and a Cube with none is refused. Use `krova cp` to copy files, and `krova exec` for `mkdir` or a directory removal.

### Without SSH: `--api`

```sh
krova exec <cube> --api --cwd /srv/app -e NODE_ENV=test -- npm test
krova files ls <cube> --api
krova files cat <cube> <path> --api > out.txt
krova files rm <cube> <path> --api
```

**The exec and files API is available on krova.cloud.** `--api` uses the exec and files API instead of SSH, so no SSH key is needed. Your API key must be created with the **Run commands and access files** permission (`exec_access`), OAuth tokens cannot use it, and the Cube must be running on a host that serves the guest gateway; otherwise the command says so and SSH still works without the flag. Local stdin is not sent. `--command-timeout` is at most 24h, which is also the limit without it. Ctrl+C is passed to the command.

### Docker on a Cube

```sh
eval "$(krova docker-env <cube>)"        # export DOCKER_HOST=ssh://krova-<cube id>
docker run --rm hello-world              # runs on the Cube

krova docker-context <cube> --name dev   # or keep a docker context for it
docker --context dev ps
```

The Docker CLI runs the system `ssh` and cannot pass `-i`, `-F` or `-o`, so both commands save a separate ssh config entry and the Cube's pinned host keys under `~/.config/krova/docker/` (mode 0600) and the url names only its alias. `~/.ssh` is not touched, and the command tells you the one `Include` line to add at the top of `~/.ssh/config`; `--add-include` adds it for you (keeping a backup of the original as `config.krova-backup`). `-i` names your key for the entry; without it ssh picks one. The default docker context is never changed, so a plain `docker` still runs locally. Bind mounts resolve on the Cube: `krova cp` the files there first. The Cube's login user must be allowed to use Docker.

Tunnels listen on `127.0.0.1` only. `psql`, `redis` and `mysql` open a tunnel on a free local port, run the client (`psql`, `redis-cli` or `mysql`, which must be installed), and close the tunnel when it exits, with the client's exit code. They never take a password as a flag; the client prompts for it. `exec` joins the words after `--` and the remote shell runs them, like `ssh`. Put global flags such as `--space` before the `--`. In `cp`, exactly one side is `<cube>:<path>`; a remote path can't start with `-`. Write a local name that contains a colon as `./a:b`, or `cp` reads the part before the colon as a Cube. These commands refuse to run when Krova has no recorded host key for the Cube yet (`krova ssh` still connects, with ssh's own host-key prompt).

### Sync a project and run it on a throwaway Cube

```sh
krova sync <cube>:/srv/app             # copy the current folder, sending only files whose content changed
krova sync <cube> ./my-app --watch     # remote folder `my-app`; sync again on every local change
krova sync <cube>:/srv/app --delete --exclude '*.log' --exclude 'tmp/'
krova sync <cube>:/srv/app --pull reports coverage/lcov.info    # copy result files back
krova run --image ubuntu-24.04 --pull reports -- sh -c 'npm ci && npm test'
krova run --cube <cube> -i ~/.ssh/id_ed25519 --dir /srv/app -- make test
```

`krova sync <cube>[:path] [localDir]` copies `localDir` (default: the current folder) to the Cube over the same pinned-host-key SSH as `exec` and `cp`, using `rsync -az`. When rsync is missing on either side or fails, a push falls back to `tar` over ssh and a pull falls back to `cat` over ssh (one file at a time; no archive is ever unpacked on this machine). With no `:path` the folder on the Cube is named after `localDir` and sits in the login directory. What moves: the files `git ls-files` lists (tracked, plus untracked and not ignored), or a directory walk outside a git repository (the walk does not read `.gitignore`; use `--exclude`), never `.git` or `node_modules`; symlinks are skipped. A file is sent when its SHA-256 differs from the Cube's, so a second sync sends only what changed and touching a file does not resend it. `--delete` removes files on the Cube that are not in the list, but never `.git`, `node_modules`, an `--exclude` match or (in a git repo) a locally ignored file, and it refuses `/`, a home directory and system folders as the target. `--delete` is also refused when the local folder has no files to send, and when it would remove more than 200 files (`--max-delete <n>` changes the limit); both are decided before anything is sent. A pull never copies anything under `.git`, `node_modules`, `.husky`, `.vscode` or `.envrc` (nor a name with a colon, nor a Windows short name such as `GIT~1`), does not follow a symbolic link in the local folder, and treats the Cube as untrusted: rsync writes to a staging folder, and only files that are equal to or inside a path you asked for are moved in (a Cube that lists or sends anything else is an error and nothing is copied). Files a pull leaves out because of the name rules are listed after the result with the reason. `--exclude` takes globs, repeatable: `*.log` anywhere, `build/out` from the root, `tmp/` for directories (at most 64 patterns, 256 characters each, 4096 characters in all and 8 `**` in one pattern). A git failure other than "no git" or "not a repository" (for example a repository owned by another user) stops the push instead of listing every file. `--pull <path...>` copies those files or folders (relative to the Cube folder) back into `localDir` instead, sends nothing and cannot be combined with `--delete` or `--watch`; put it last on the line. `--watch` keeps syncing until Ctrl-C. `--json` prints the result. The same rules apply in `@krovacloud/sdk/ssh` (`shell.files.sync`).

`krova run [options] -- <command...>` runs one command on a throwaway Cube and exits with the command's exit code (255 if the connection to the Cube drops while it runs). It creates a sandbox (from `--image` or `--from-snapshot`; `--vcpu`, `--ram`, `--disk`, `--region` and `--name` as in `cubes create`) that Krova deletes by itself after `--delete-after` (default 2h, even if this process dies), waits for it, syncs the current folder to `--dir` (default `krova-job`, `--exclude` as above), runs the command there with its output streamed (`--env KEY=VALUE`, `--run-timeout <seconds>`), copies the `--pull` paths back whether the command passed or failed, and deletes the Cube, also on a failure and on Ctrl-C (exit 130). Without `-i` a key is made for the run; with `-i <private key file>` that key becomes the Cube's key, which is what lets you log in to a Cube you `--keep`. `--cube <cube> -i <file>` runs on an existing Cube instead and never deletes it. A paused Cube is resumed first; it stays running and keeps billing after the command, because it is not paused again (`krova cubes pause`). `--wait-timeout <seconds>` (default 300) limits the wait for the Cube. A Cube that could not be deleted is named on stderr and keeps billing until its deadline. `--json` prints one result object instead of streaming. The words after `--` are the program and its arguments, each passed exactly as typed (unlike `krova exec`, which joins them for the remote shell), so use `sh -c '...'` for `&&`, pipes and variables.

## Domains, snapshots & TCP mappings

Manage a Cube's attached resources. All take a `<cube>` name or ID and support
`--json`.

```sh
# Custom domains
krova domains list <cube>
krova domains add <cube> --domain app.example.com --port 8080
krova domains records <cube> <domain-id>   # the DNS records the domain needs,
                                           # and whether each one resolves yet
# App-platform apps: `krova domains records <hostname> --app <app>` and
# `krova domains verify <hostname> --app <app>` read and re-check an app domain.
krova domains rm <cube> <domain-id>
# A wildcard (*.example.com) is refused until the space has proved it owns the parent domain: the CLI
# prints the TXT record to publish, then run `domains add` again.

# Per-domain settings, on `domains add` and `domains update <cube> <domain-id>` (update sends only the flags you
# type). All are applied at the edge:
krova domains update <cube> <domain-id> --security-headers app_managed   # enforced (default) or app_managed
krova domains update <cube> <domain-id> --response-header-timeout 120    # seconds, 10 to 3600 (default 300)
krova domains update <cube> <domain-id> --max-body-mb 50                 # 1 to 10240, or "off"
krova domains update <cube> <domain-id> --compression                    # or --no-compression
krova domains update <cube> <domain-id> --allow-ip 203.0.113.0/24 --deny-ip 198.51.100.7   # repeat either; they replace the list
krova domains update <cube> <domain-id> --clear-allow-ips --clear-deny-ips
printf '%s' "$PASSWORD" | krova domains update <cube> <domain-id> --basic-auth-user deploy --basic-auth-password-stdin
krova domains update <cube> <domain-id> --basic-auth-user off            # remove Basic Auth
krova domains update <cube> <domain-id> --cors '{"allowedOrigins":["https://app.example.com"]}'   # or @cors.json, or off
krova domains update <cube> <domain-id> --response-headers '{"set":{"X-Env":"prod"},"remove":["Server"]}'   # or @file, or off
krova domains update <cube> <domain-id> --request-headers '{"set":{"X-Env":"prod"}}'                        # or @file, or off
# `domains add` takes the same flags, plus --idempotency-key <key> (retries are safe for 24 hours). The Basic Auth
# password is only ever read from stdin, so it never appears in `ps` or your shell history.

# Reach the Cube over HTTPS instead of cleartext — only for a Cube that
# terminates TLS itself (a control panel with its own certificate). Visitors
# are on HTTPS either way.
krova domains add <cube> --domain panel.example.com --port 443 --origin-scheme https
krova domains set-origin <cube> <domain-id> https

# Send a PROXY protocol header naming the visitor on each connection to the
# Cube, for an app that reads the visitor from the connection. The app must
# accept it on that port first. Every domain on the same Cube port needs the
# same setting; add --confirm-mixed-proxy-protocol to save a mix anyway.
krova domains add <cube> --domain app.example.com --port 8080 --proxy-protocol v2
krova domains set-proxy-protocol <cube> <domain-id> v2    # or v1, or off

# Preview links: a private link to one Cube port. The link is shown ONCE, when you create it, and is never stored;
# anyone who holds it can open the port until it expires or you revoke it, so share it like a password.
# App-platform preview deployments live under `krova apps previews list|create|get|rm` (branch, tag, commit, pull request or image source).
krova previews create <cube> --port 3000                    # --ttl-seconds 60 to 604800 (default 3600), --mode view|control, --idempotency-key <key>
krova previews list <cube>                                  # ID, port, mode, status, hostname, expiry; never a link
krova previews get <cube> <preview-id>                      # open the link once the status is ready
krova previews rm <cube> <preview-id>                       # revoke; the status reads revoking until the host confirms

# Snapshots + restore
# A running Cube keeps writing while its disk is read, so databases may not restore in a usable state.
# For a consistent copy, pause the Cube first and resume only after the snapshot completes.
# Powering off also works, but deletes a Cube that is set to delete when stopped.
krova snapshots list <cube>
krova snapshots create <cube> --name nightly   # --idempotency-key <key> makes a retry safe
krova snapshots restore <cube> <snapshot-id>   # replaces the Cube's disk
krova snapshots rm <cube> <snapshot-id>   # asks first in a terminal; -y/--yes skips the prompt

# Templates: a snapshot you create Cubes from
krova snapshots template <cube> <snapshot-id>         # mark a snapshot as a template; --off clears the mark; --label key=value sets labels (replaces all)
krova templates list                                   # the Space's templates, with their source Cube; --label key=value filters (repeatable)
krova cubes create --name web2 --from-snapshot <snapshot-id> \
  --ssh-key "$(cat ~/.ssh/id_ed25519.pub)" --disk 20   # takes the snapshot's image, so no --image; --disk is optional (default: the source Cube's disk, never smaller)
krova templates delete <snapshot-id>                   # deletes the template's snapshot (permanent); asks first in a terminal; -y/--yes skips the prompt

# TCP port mappings (expose a Cube port on the host)
krova tcp list <cube>
krova tcp add <cube> --port 5432 --whitelist 203.0.113.4/32
# --label <text> names the mapping (up to 100 characters); --idempotency-key <key> makes a retry safe.
krova tcp add <cube> --port 5432 --whitelist 203.0.113.4/32 --label postgres
# UDP is forwarded on the same host port by default. Add --no-udp for TCP only.
krova tcp add <cube> --port 5432 --whitelist 203.0.113.4/32 --no-udp
# With no --whitelist (or 0.0.0.0/0, ::/0) the port is open to the whole internet:
# the CLI warns on stderr and, in a terminal, asks to confirm (-y/--yes skips it).
krova tcp rm <cube> <mapping-id>
```

## Backups

A backup is a Cube's disk and configuration, kept after the Cube is gone. A backup is named or given by ID.

```sh
krova backups list
krova backups get nightly
krova backups download nightly     # prints a link valid for 15 minutes; anyone holding it can download the disk

# Offer another space its own copy. It has 48 hours to accept, and pays for its copy from then.
krova backups share nightly <destination-space-id>
krova backups shares               # pending shares into and out of this space
krova backups accept <share-id>    # in the destination space
krova backups decline <share-id>
krova backups cancel <share-id>    # withdraw one this space offered
```

These need the Backups permissions on the key's member: View Backups for `list`, `get` and `shares`, Manage Backups for the rest. Accepting or declining also works for the destination space's owner.

### Import a backup as a new Cube

A `.cube` file is the archive `krova backups download` links to: a plain tar with the Cube's configuration first, then its disk. `krova cubes import` reads the configuration from the file, uploads the file in parts straight to storage, and starts provisioning.

```sh
curl -L -o nightly.cube "<the link from krova backups download>"
krova cubes import nightly.cube --ssh-key "$(cat ~/.ssh/id_ed25519.pub)" --wait
krova cubes import nightly.cube --keep-ssh-keys --name restored --vcpu 4 --ram 8 --disk 40 --region <slug>
krova imports get <import-id>      # status: uploading, finalizing, provisioning, complete, failed or expired
krova imports cancel <import-id>   # only while it is still uploading
```

The name, vCPU, RAM, disk, image and user data default to the archive's; `--name`, `--vcpu`, `--ram`, `--disk`, `--image`, `--user-data` and `--region` override them, and the disk can only stay the same or grow. Omit `--region`, or pass `auto`, to let Krova choose any region with capacity. Give `--ssh-key` to write your key into the new Cube, or `--keep-ssh-keys` to leave the image's own keys alone, in which case you must already hold a key it accepts. The import needs the Create Cubes permission and counts against the Space's create limits. The Space's billing decides the kind of Cube as for a create with no `--billing`: a Sandbox needs a pool with room (`409` `no_plan`, `no_pool` or `pool_full`), and a Space that bills by the hour must be able to pay for an hour. Before uploading, the CLI refuses a vCPU count, RAM or disk outside the platform's ranges and names the flag to change, and warns about an image that is not in `krova images` (the API has the final say). A failed upload or Ctrl-C cancels the import. A refused or failed finish does not: the CLI shows the error and the import id, tries the finish again (three tries in all) on a 429 or 5xx, and does not cancel the import. The CLI has no command that runs the finish step again, so after a refusal start a new `krova cubes import`. The exception is a finish step that ends in a 409 ("Import is not in uploading state"), in 429 or 5xx on all three tries, or in a connection error: an edge timeout (502 or 524) can cut off the answer to a finish step that worked, and the retry then gets the 409. So in those cases the CLI looks the import up and acts on its real status. When it is provisioning or complete, the CLI goes on as if the finish had succeeded (`--wait` included); when it failed or expired, it shows the server's reason; for any other status, or when the lookup fails, it shows the status and import id and points you to `krova imports get <import-id>`, and it never tells you to start a new import for one that may still be running. The API marks the import failed when the refusal comes after it has claimed the import (a size or disk mismatch, the plan, the create rate, the credit or the storage), and leaves it uploading when it comes before (the request body, the size or the image, verification or an abuse notice, the mutation rate limit); the server clears imports that are never completed either way. Each part gets five minutes an attempt and three attempts. `--wait` waits for the import (up to `--wait-timeout` seconds, default 2400) and then for the Cube to run. The API has no list of imports, so there is no `krova imports list`.

## Catalog

```sh
krova regions          # regions with available capacity
krova images           # OS images
krova pricing           # the paid plans, the Sandbox Pool prices, the five monthly Cube sizes, and the hourly rates of legacy Cubes
```

## Webhooks

Manage a space's webhook endpoints, and check deliveries locally.

```sh
krova webhooks list
krova webhooks add --url https://example.com/hook --events cube.running,cube.stopped [--description "deploy notifier"]
# the signing secret is printed once: save it now
krova webhooks get <endpoint-id>
krova webhooks rm <endpoint-id>              # also drops its delivery history; asks first, -y/--yes skips it
krova webhooks deliveries <endpoint-id> [--limit 50]   # recent delivery attempts (1 to 100)

krova webhooks listen --secret "$KROVA_WEBHOOK_SECRET"
# verifies each delivery's HMAC signature and prints the event; listens on 127.0.0.1:4666, path /
# (--addr <host:port> and --path <path> change them; the secret can also come from KROVA_WEBHOOK_SECRET)
```

## Sandboxes from a krova.yaml spec

A `krova.yaml` describes one sandbox: its image, size, environment variables, secrets and start-up steps. The CLI brings it up, checks it and deletes it. Everything that can fail on your machine (the spec, the SSH key, a missing secret) fails before the API is called.

```yaml
# krova.yaml
version: 1
name: web-test
image: ubuntu-24.04
ttl: 4h
env:
  NODE_ENV: test
secrets:
  - API_TOKEN          # read from the environment variable API_TOKEN on this machine
create: npm ci
start: nohup npm start > ~/app.log 2>&1 &
ready: {port: 3000}
```

```sh
krova sandbox validate                       # check ./krova.yaml here, no API call (exit 1 and every problem listed when it is wrong)
API_TOKEN=... krova sandbox up -i ~/.ssh/id_ed25519   # create it, or find it by its label, and run the steps
krova sandbox status -i ~/.ssh/id_ed25519    # the Cube, and whether the ports listen (exit 1 if there is no such sandbox); --run-ready also runs the ready command
krova sandbox down -y -i ~/.ssh/id_ed25519   # delete it; --stop keeps it powered off; nothing found is not an error
krova sandbox up --json                      # one JSON result on stdout, no progress
krova sandbox up --fresh -i ~/.ssh/id_ed25519      # build a new setup template even if a good one exists
krova sandbox up --max-template-age 7d -i ~/.ssh/id_ed25519   # do not use a template older than 7 days
krova sandbox up --dockerfile Dockerfile -i ~/.ssh/id_ed25519 # take the image, baked files and setup from a Dockerfile subset
krova sandbox prune -i ~/.ssh/id_ed25519     # delete template builders you no longer need (and their templates); --dry-run shows the plan
```

A spec with a setup is built once on a builder Cube, whose stopped disk is kept as a template; the next `up` with the same setup forks it and skips setup. The builder rents its disk until `sandbox prune` deletes it (or its deadline passes), so prune is how the cache is cleaned: `--keep <n>` (default 1) keeps the newest finished builders per setup, `--max-template-age <duration>` also deletes older ones, and a builder with no template goes too. Only builders that your SSH key made are touched, and one still being built is left alone.

`up` needs a private key to log in: `--identity <file>`, or `KROVA_SSH_KEY_FILE` (a passphrase goes in `KROVA_SSH_KEY_PASSPHRASE`, never a flag). Its public key goes into a new Cube. Secrets are names in the spec; each value is read from the environment variable of that name (or `from: file:<path>`), sent over SSH on stdin to `~/.krova/secrets.env` on the Cube (mode 0600, owned by the login user), and never printed, sent to the API or put in `userData`. A secret shorter than 4 characters is refused, because it cannot be kept out of command output.

A spec can come from a cloned repository, so `up` lists where every secret would be read from (names only) before it sends anything, and asks first. A `file:` inside the spec's folder is allowed. Every environment variable, and any file outside the folder (a symbolic link that leads out counts as outside), needs your yes at the terminal, or on the command line `--allow-secret-env NAME` and `--allow-secret-file PATH` (repeat them for more). With no terminal and no flag it refuses and creates nothing. A `files[].from` path must stay inside the spec's folder too.

Running `up` again finds the Cube and makes no second one. A stopped Cube is started and a paused one is resumed with its memory, never cold started; a resume the API refuses (`host_full`, `pool_full` and the like) fails at once and leaves the Cube paused. The Cube carries two labels, `sandbox=<name>` and `sandbox-id=<id>`, where the id is worked out from your SSH key and from that Cube's own id, so a Cube that someone only labeled `sandbox=<name>` by hand, or onto which the two labels were copied from the real one, is not taken over (`up` refuses it before it logs in or sends a secret), and a Cube with termination protection is refused. Two `up` runs started together make one Cube, and only the run that made it reports it as created. If a step fails, or you press Ctrl-C (or send SIGTERM or SIGHUP, as a closed terminal does), the Cube this run created is deleted unless you pass `--keep-on-failure`; a second Ctrl-C stops at once. A Cube that `up` only found is never deleted.

`status` runs the spec's `ready` command or URL only with `--run-ready`: it would run with your secrets loaded and its output could not be masked, because `status` does not read them. Without the flag it checks the Cube, the ports and a `ready` of kind `port`.

`down` needs the SSH key that `up` used (`--identity` or `KROVA_SSH_KEY_FILE`) and leaves a Cube that this key did not make (except one that an unfinished `up` left behind with a `sandbox-run` label and no `sandbox-id`, once it is 15 minutes old). If you have no key and have checked which Cube carries the label, pass `--label-only` to act on the label alone. It never touches a Cube with termination protection (also not with `--stop`) and refuses when more than one Cube carries the label (`--all-matching` acts on every one that is not protected). `--lenient` turns an unknown key into a warning. A spec file is at most 256 KB and 5000 keys. `sync` in a spec is not run by this version.

## Version

```sh
krova version    # CLI version, Node.js version and platform (--json for a machine-readable form)
```

## Updating

```sh
krova update    # check npm for a newer CLI and print the install command
```

`krova update` asks the npm registry for the latest `@krovacloud/cli` and compares it with the version you have. It never installs anything: when a newer release exists it prints the exact `npm install -g @krovacloud/cli@latest` command to run. `--json` prints `{ "current", "latest", "updateAvailable", "command" }`, with `latest` in plain `MAJOR.MINOR.PATCH[-prerelease]` form (no leading `v`, no build metadata). The check gives up after 10s, or sooner with a smaller `--timeout`. If the registry cannot be read, it exits 1 and changes nothing.

To use an npm mirror, set `KROVA_NPM_REGISTRY` to its base URL (default `https://registry.npmjs.org`), for example `KROVA_NPM_REGISTRY=https://npm.example.com krova update`.

## Global flags

Available on every command (flag > env var > context), plus `-v, --version` on `krova` itself:

| Flag | Env | Purpose |
| --- | --- | --- |
| `--api-key <key>` | `KROVA_API_KEY` | API key |
| `--space <id>` | `KROVA_SPACE_ID` | Space ID (else auto-detected) |
| `--base-url <url>` | `KROVA_BASE_URL` | override the API base URL. It must be `https`, or `http` only to `localhost`, `127.0.0.1` or `::1`, because the API key is sent with every request |
| `--allow-insecure-base-url` | `KROVA_ALLOW_INSECURE_BASE_URL` | accept an `http://` base URL to any other host (a trusted private network or a test server); the key then travels unencrypted. The variable takes `1`, `true` or `yes`. Commands that make no API call (`auth logout`, `version`, `update`, `auth status --offline`, `context`) do not check the URL, so you can always log out of or delete a context saved with one |
| `--context <name>` | `KROVA_CONTEXT` | select a named context |
| `--json` | | machine-readable JSON output |
| `-o, --output <format>` | | `table` (default) or `json`; `-o json` is the same as `--json` |
| `--timeout <dur>` | | per-request timeout (e.g. `30s`); defaults to `30s` |

When a command fails, `krova` prints the error and, for a 401, 403, 404, 409, 429, 5xx or a connection failure, one line on what to try next. With `--json` (or `-o json`) errors stay exactly as they are, with no extra line.

## Shell completion

```sh
krova completion bash > ~/.local/share/bash-completion/completions/krova
krova completion zsh > "${fpath[1]}/_krova"      # needs compinit in ~/.zshrc
krova completion fish > ~/.config/fish/completions/krova.fish
```

Restart your shell afterward. The script lists the commands, subcommands, aliases and flags of the version you have installed, so run it again after you upgrade. In bash and zsh you can also add `source <(krova completion bash)` or `source <(krova completion zsh)` to your shell's startup file (zsh: after `compinit`).

## License

MIT
