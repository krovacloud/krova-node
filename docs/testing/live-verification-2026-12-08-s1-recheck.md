# Live re-check: krova-node PR 115 (S1 sandbox CLI) at 2080c664 on a real Cube

Date: 2026-12-08 (times UTC unless marked). Subject: [krova-node#115](https://github.com/krovacloud/krova-node/pull/115), branch `train/s1-sandbox-cli`, head `2080c664ee7a4fbfeb7b7dd55c694d92bb7e71f1` (2080c66, a merge of main `b8c5594` on top of `6b4c182`, `ab2b6ba`, `0749fce`, `bb9d3da`, `f30465a` and `78d1020`). This run covers what the S1 blast radius row listed as still missing for the connection changes after 78d1020 (keepalive, close timeout, lost-connection handling, DNS last resort) and the final review fix (the `--delete` refusal when the remote root is a symlink, 2080c664). Built in the worktree `/Users/rbonweb/Desktop/krovacloud/krova-workspace/krova-node/.claude/worktrees/agent-a388743694da6e40f` with the repo's own `pnpm build` (pnpm 12.23.0, host node v26.13.1); the built CLI (`@krovacloud/cli` 0.10.0), MCP server (`@krovacloud/mcp` 0.6.0) and SDK (`@krovacloud/sdk` 0.8.0) were used for every check. The installed `krova` 0.8.2 was used only for `auth status`, `images`, `regions`, `cubes create/get/list/delete` and `backups list`.

Cube under test: `lead-verify-20261208102846-s1`, id `us1ke3ra9e6ccktyphyi1rhv`, `ubuntu-24.04-docker`, 1 vCPU, 1 GB RAM, 10 GB disk, region `us`, on `orange.krova.cloud` (`216.152.153.96`), SSH host `ip-198-18-1-33.b00.2sc.dev`, label `lead-verify=115c`, `--delete-after 90m`, automatic snapshots and the delete backup off. Created 10:29:34, deleted at the end of the run.

## Verdict per check

| # | Check | Result |
| --- | --- | --- |
| 1 | Build the PR head (`pnpm build`) | PASS: CLI 0.10.0, MCP 0.6.0, SDK 0.8.0 built |
| 2 | Create the throwaway Cube and reach it | PASS: running at 10:29:43, first SSH 10:30 |
| 3 | `krova exec` sanity (user, groups, path) | PASS |
| 4 | `files ls` directory and a file (D2), `cat` file, symlink and directory (D1), `rm` file, symlink, directory and missing path | PASS |
| 5 | SDK `shell.run()`, `files.stat`, `files.list`, `files.remove` | PASS |
| 6 | `krova sync` push, unchanged push, pull | PASS, with O1 |
| 7 | `krova sync --delete`: stale file removed, `.git` and `node_modules` kept, empty local folder refused | PASS |
| 8 | `krova sync --delete` through a remote symlink to the login directory (2080c664) | PASS: refused, target files survived |
| 9 | `krova run --cube`: exit code, working directory, pull | PASS |
| 10 | `krova run --cube` quiet for 40 s (keepalive) | PASS |
| 11 | `krova run` on a fresh Cube, default wait, create/connect/delete | PASS |
| 12 | Docker helper (`docker-env`) and `docker run hello-world` | PASS |
| 13 | Docker Compose with `postgres:16` | PASS |
| 14 | MCP server over stdio: tool count and `cube_exec` | PASS |
| 15 | Keepalive on a frozen connection, and close not hanging | PASS: lost after 50 s in all, not 120 s |
| 16 | Lost-connection handling on a hard drop | PASS: exit 255, message, Cube left alone |
| 17 | DNS last resort (direct DNS cannot be asked) | PASS with O2: OS resolver used, connected in 4811 ms with `ipv4first` |

## Evidence

1. `pnpm build` in the worktree built every package (n8n-node, webhook, sdk, ai-sdk, cli, mcp). `node packages/cli/dist/index.js --version` prints `0.10.0`.

2. `krova cubes create ... --wait` returned `state: running` at 10:29:43 with `serverDomain: orange.krova.cloud`. `krova exec` printed `ip-198-18-1-33`, `ubuntu`, `ubuntu adm sudo docker` and the non-interactive PATH `/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin:/usr/games:/usr/local/games:/snap/bin`.

3. `krova exec <cube> -i <key> -- 'hostname; id -un; id -nG; pwd'` gave the values above and `/home/ubuntu`.

4. `files ls /home/ubuntu/lv` printed name, kind, size, modified (UTC) and octal mode: `a.txt file 11 0664`, `b.txt file 7 4755` (setuid survived), `bin.dat file 6 0664`, `dir directory 4096 0775`, `sub directory 4096 0775`, `link symlink 13 0777`. `files ls` on the file `a.txt`: `Error: Cannot list /home/ubuntu/lv/a.txt: it is not a directory.` (exit 1, D2). `files cat a.txt` printed `hello-file`; `files cat link` printed the target `/etc/hostname` content `ip-198-18-1-33`; `files cat sub` (a directory): `Error: Cannot read /home/ubuntu/lv/sub: it is a directory.` (exit 1, no stack trace, D1). `files rm link` printed `Removed /home/ubuntu/lv/link`, and `/etc/hostname` still existed while the link was gone. `files rm b.txt` removed it; `files rm dir` gave `Error: Cannot remove /home/ubuntu/lv/dir: it is a directory.`; `files rm nope` gave `Error: Cannot remove /home/ubuntu/lv/nope: no such file or directory.` (both exit 1).

5. SDK script against the built `dist`: `shell.run(["sh","-c","echo sdk-run; id -un; exit 3"])` returned stdout `sdk-run\nubuntu`, exit 3, `connectionLost: false`. `files.stat("/home/ubuntu/lv/a.txt")` returned `file`, 11 bytes, `0664`; `files.list` returned the four remaining entries; `files.remove` deleted `bin.dat` and refused `dir` with `Cannot remove /home/ubuntu/lv/dir: it is a directory.`

6. Push of a git project (README.md, src/one.txt, out/result1.txt, out/result2.txt, .gitignore, plus ignored `.env`, `ignored.log` and `node_modules`) sent 5 files (`Synced 5 files ... (0 unchanged)`); a `find` on the Cube showed exactly those five, no `.git`, `node_modules`, `.env` or `ignored.log`. The second push: `Synced 0 files ... (5 unchanged)`. One push after a README edit reported `Synced 0 files ... (5 unchanged)` although the Cube had the new bytes (SHA-256 both sides `d8d552f8...`), and three later edits each reported `Synced 1 file ... (4 unchanged)`; see O1. Pull: `krova sync <cube>:lvpush <fresh folder> -i <key> --pull out/result1.txt` printed `Copied 1 file back` and the pulled file's SHA-256 (`5993c0da...`) equals the source's.

7. With `stale.txt`, `.git/config` and `node_modules/x/i.js` planted on the Cube, `sync --delete` printed `Synced 0 files ... (5 unchanged, 1 deleted)` and `rm stale.txt`; `stale.txt` was gone and `.git/config` and `node_modules/x/i.js` were still there. An empty local folder with `--delete` was refused: `Error: Refusing to delete: the local folder has nothing to send (no files, or all of them excluded or ignored), so every file on the Cube folder would be removed. Check the folder, or leave out delete.` (exit 1).

8. On the Cube, `/home/ubuntu/home-link` is a symlink to `/home/ubuntu`, and `/home/ubuntu/victim` holds `a.txt` (same content as the local one, so nothing would be sent) and `important.txt` (`keep me`). `krova sync <cube>:home-link <local folder> -i <key> --delete` was refused with `Error: Refusing to delete files in "/home/ubuntu": delete needs a project folder, not the root, a home directory or a system folder.` (exit 1). `victim/a.txt` and `victim/important.txt` (`keep me`) both survived, so the delete never ran through the link.

9. `krova run --cube <cube> -i <key> --dir lvrun -- sh -c 'echo run-out; pwd; exit 3'` printed `run-out`, `/home/ubuntu/lvrun` and exited 3. With `--pull out.txt`, the command wrote `pulled-content` and the file came back with that content (exit 0).

10. `krova run --cube <cube> -i <key> --dir lvrun -- sh -c 'sleep 40; echo quiet-done'` printed `quiet-done` and exited 0: a 40 s quiet command spans four 10 s keepalives without a drop.

11. `krova run --image ubuntu-24.04 --delete-after 30m -- sh -c 'hostname; echo fresh-run-ok; exit 0'` with the default wait created Cube `bmr3ixid2m0qe15hjfola6vp`, waited `(booting)` then `(running)`, connected to `ip-198-18-1-28`, printed `fresh-run-ok`, printed `deleting Cube` and `Cube bmr3ixid2m0qe15hjfola6vp deleted`, exit 0. The Cube is not in `krova cubes list` afterwards.

12. `eval "$(krova docker-env <cube> -i <key> --add-include)"` set `DOCKER_HOST=ssh://krova-us1ke3ra9e6ccktyphyi1rhv`. `docker run --rm hello-world` printed the hello text; `docker run --rm postgres:16 postgres --version` printed `postgres (PostgreSQL) 16.16 (Debian 16.16-1.pgdg13+1)`.

13. `docker compose -f compose.yaml up -d` with a `postgres:16` service started on the Cube's engine; `docker compose exec -T db psql -U postgres -c 'select version();'` answered `PostgreSQL 16.16 (Debian 16.16-1.pgdg13+1) on x86_64-pc-linux-gnu, compiled by gcc (Debian 14.2.0-19) 14.2.0, 64-bit`; `docker compose down` removed the container and network.

14. The built MCP server over stdio, with `KROVA_SSH_KEY_FILE` and `KROVA_SYNC_ROOT` set, answered `initialize` (protocol 2025-06-18) and listed 46 tools including `cube_sync`. `cube_exec` with `{ cubeId, command: "echo mcp-ok; hostname" }` returned `exitCode: 0` and stdout `mcp-ok\nip-198-18-1-33\n`, `isError` false.

15. Frozen connection: the run command `sh -c 'sudo pkill -STOP -f "[s]shd: ubuntu"; sleep 120; echo after'` stopped the session sshd, so keepalives went unanswered. `krova run --cube` printed `lost the connection ... while the command was running` and the error line with `The command may still be running on the Cube.`, exit 255, 50 s after start (the 120 s sleep was cut off). The stopped sshd processes were resumed afterwards with `pkill -CONT`. Close did not hang: the process exited instead of waiting for the stopped server; the 3 s cap itself is not separately timed here.

16. Hard drop: `sh -c 'sudo pkill -9 -f "[s]shd: ubuntu"; sleep 30; echo after'` killed the session sshd. The same two lines were printed, exit 255. `krova cubes get` still showed the Cube `running`, and a later `krova exec` reconnected and printed `reconnect-ok`. The Cube was left alone, as `--cube` promises.

## Findings and observations

O1, low, one-off: one push after an edit reported `Synced 0 files ... (5 unchanged)` while the file on the Cube had already been updated (SHA-256 equal on both sides). Three later edit-and-push rounds each reported `1 file ... 4 unchanged` correctly, so it was not reproduced and its cause is not known. It is a summary count, not data loss.

O2, low: the DNS last-resort path asks the OS resolver once, and on this Mac `dns.lookup` returns the AAAA first (`[{ address: "2604:86c0:b001:3::2", family: 6 }, { address: "216.152.153.96", family: 4 }]`). With every direct DNS query forced to fail in-process (`dns.setServers(["127.0.0.1"])`), the default order tried the unreachable IPv6 address and the SSH handshake timed out after the 8 s `readyTimeout` (`SSH connection failed: Timed out while waiting for handshake`). With `dns.setDefaultResultOrder("ipv4first")` the same last-resort path connected in 4811 ms and `echo dns-last-resort-ok` returned exit 0. So the last resort itself works, but on an IPv4-only network it can pick the unreachable AAAA, the same IPv6-preference problem the re-check at 78d1020 recorded (S2), now on the `dns.lookup` path.

## Cube created

| Cube | Id | Use | Shape | End |
| --- | --- | --- | --- | --- |
| `lead-verify-20261208102846-s1` | `us1ke3ra9e6ccktyphyi1rhv` | every check except 11, plus MCP | `ubuntu-24.04-docker`, 1 vCPU, 1 GB, 10 GB, region `us`, label `lead-verify=115c`, `--delete-after 90m` | deleted by `krova cubes delete --yes` |
| `job-<random>` (default name) | `bmr3ixid2m0qe15hjfola6vp` | check 11, created by `krova run` | `ubuntu-24.04`, 1 vCPU, 1 GB, 10 GB, `--delete-after 30m` | deleted by `krova run` itself |

No other Cube was touched. `anthology-ci-runner`, Debugly and Krova Logs were only read in the listings and kept their termination protection.

## Side effects, before and after

| Item | Before | After | Difference |
| --- | --- | --- | --- |
| `krova cubes list` | 6 Cubes (debian, ubuntu, test3, anthology-ci-runner, Debugly, Krova Logs) | the same 6, same ids, states and protection | none |
| `krova backups list` | 5 backups (test2, paperclip, two auto, test) | the same 5 | none |
| `~/.ssh/config` | SHA-256 `f6cbd7b2...` | the same | the temporary `Include` line and `config.krova-backup` existed during check 12 and were removed |
| `~/.config/krova/known_hosts` | 5400 bytes | 5400 bytes | none in size; the file was rewritten (mtime) |
| `~/.config/krova/docker/` | absent | absent | created by `docker-env` (two files), removed |
| Docker contexts | unchanged | unchanged | only `DOCKER_HOST` was set per command |
| Images on the Cube | none | `hello-world`, `postgres:16` | gone with the Cube |

## Cleanup proof

`krova cubes delete us1ke3ra9e6ccktyphyi1rhv --yes` printed `Deleting cube us1ke3ra9e6ccktyphyi1rhv` and exited 0. `krova cubes get` for it (and for the run Cube `bmr3ixid2m0qe15hjfola6vp`) answered `Error: no cube named or with ID ... in this space` at once; `krova cubes list` showed it `stopping` right after the call and it was gone from the list within about 10 s. The final listing is the original six Cubes. The throwaway SSH key pair, scripts, compose file and logs were in the scratch folder under the approved temp directory and have been removed.

## What was not verified

The 3 s close cap was not timed on its own; only that a connection to a stopped sshd did not hang the process. A real network partition or kernel TCP timeout was not produced: the freeze stopped the session sshd and the drop killed it. The DNS last resort was tested with an in-process dead DNS server, not a real hosts file, split DNS or DNS64 network. Only `cube_exec` was exercised in MCP, not the other 45 tools. The rsync fast path (macOS has only openrsync) and a hostile rsync sender were not part of this run, nor were large or binary `files cat`, `maxBytes`, a passphrase-protected key, Linux and Windows clients, the hosted `krova.cloud/mcp` or the Python twins. The one-off sync count in O1 was not reproduced.
