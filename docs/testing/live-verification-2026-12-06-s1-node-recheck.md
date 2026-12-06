# Live re-verification: krova-node PR 115 (S1 sandbox CLI) after the defect-fix round

Date: 2026-12-06 (times UTC unless marked). Subject: [krova-node#115](https://github.com/krovacloud/krova-node/pull/115), branch `train/s1-sandbox-cli`, head `78d1020291882e0e59db139184c7d32f55a419fb` (78d1020, on top of 8ea2278 and 0410870). Built from a fresh clone of that branch with the repo's own `pnpm -r build` inside a `node:22-bookworm` container (pnpm 12.23.0 through corepack, `pnpm install --frozen-lockfile`); the built CLI (`@krovacloud/cli` 0.10.0) was run on the macOS host with host node 26.13.1 and the installed login. The installed `krova` 0.8.2 was used only for `cubes list`, `backups list` and `cubes get`. Nothing in the repo was changed; this file is the only addition.

## Verdict per check

| # | Check | Result |
| --- | --- | --- |
| D4 | `krova run --image ubuntu-24.04 -- <cmd>` on a fresh Cube, default wait | PASS, 3 of 3 runs (connect step 6 s, 7 s, 16 s) |
| D5a | Ctrl-C (SIGINT) in the connect step of `krova run` on a Cube it created | PASS: exit 130, Cube deleted, message true |
| D5b | Ctrl-C in the connect step of `krova run --cube <my Cube>` | PASS twice: exit 130 in under 1 s, message true, no leftover connection |
| D1 | `files cat <directory>` | PASS: clean error, exit 1, no stack trace |
| D2 | `files ls <file>` | PASS: `it is not a directory.` |
| D3 | push by tar from this Mac: no `._*` files on the Cube | PASS on the Cube, but the check cannot tell fix from no fix on this Mac (see below) |
| D3b | rsync push | NOT POSSIBLE here: the Mac has only openrsync, which rejects the flag; the CLI used tar |
| R1 | `krova exec` with `--cwd`, `-e`, exit code | PASS |
| R2 | `krova sync` push (4 files) and pull of two named files | PASS, pulled files are byte-identical (SHA-256 compared) |
| R3 | `krova docker-env --add-include`, then `docker run --rm hello-world` on the Cube's engine | PASS |
| R4 | `files ls <directory>` and `files cat <file>` | NOT VERIFIED (DNS trouble, see side findings) |

## Evidence

D4. Three runs of `krova run --image ubuntu-24.04 --delete-after 30m -- <cmd>` with no `--wait-timeout`, each on a new sandbox Cube (all three on `orange`, `216.152.153.96`). Run 1 (`v5mp43l2s6w5vrkzspq4qj64`): create 07:57:11, `(running)` 07:57:15, `connected` 07:57:22, command output 07:57:25 (`hello-from-cube`, stderr line, hostname `ip-198-18-1-33`, user `ubuntu`), `deleting Cube` 07:57:26, exit 0. Run 2 (`d30rjg1g9g55cuwnc675ihzt`): `(running)` 07:59:47, `connected` 07:59:53, output 07:59:55 (host `ip-198-18-1-29`), `deleting Cube` 07:59:56, exit 3 (the command's `exit 3`). Run 3 (`ammghea251zkyhy8hs88wpz7`): `(running)` 08:02:17, `connected` 08:02:33, output 08:02:36 (host `ip-198-18-1-26`), deleted, exit 0. `krova cubes list` after run 1 showed no run Cube. In the earlier report the same command failed twice out of two after 240 s and 300 s.

Was `dns.resolve4` needed? Yes, shown directly. While run 3 was in progress a probe polled `ip-198-18-1-26.b00.2sc.dev` with both `dns.resolve4` and `dns.lookup` (the OS resolver): `resolve4` returned `216.152.153.96` from 4.4 s after the probe started, `dns.lookup` answered `ENOTFOUND` for the whole 40 s, and the run still connected, so the connection went through the direct query. The A record also flapped (present, gone, present, several times in 30 s; the authoritative server `kiki.bunny.net` answered correctly each time I asked it), which is probably why run 3 needed 16 s to connect instead of 6 or 7 s. The first two runs had no probe running.

D5a. `krova run --image ubuntu-24.04 -- sleep 30`, SIGINT sent the moment `waiting for Cube ... (running)` was printed (08:02:03, the connect step). Output: `krova: interrupted: stopping and deleting the Cube (Ctrl-C again to leave now)`, `krova: deleting Cube`, `krova: Cube jijhf5whuwn7lc6k2obs43xf deleted`, exit 130, all within 1 s. The Cube was gone from `krova cubes list`.

D5b. `krova run --cube po0jqm9v3e3wzl54ji41jem0 -i <key> -- sleep 60` (my own Cube), SIGINT sent as soon as the first line `waiting for Cube ... (running)` appeared, before `connected`. Output: `krova: interrupted: stopping (Ctrl-C again to leave now)`, `krova: stopped; Cube po0jqm9v3e3wzl54ji41jem0 was left as it is`, exit 130, at once (twice: 08:03:15 and 08:03:24). After each, `pgrep` found no CLI process and `lsof` showed no established TCP connection from node. The message no longer says it deletes the Cube. The Cube was still running afterwards. A third case (SIGINT after the command started) was not repeated here.

D1. `files cat <cube> /home/ubuntu/lvtest/sub` (a directory): `Error: Cannot read /home/ubuntu/lvtest/sub: it is a directory.`, exit 1, no stack trace.

D2. `files ls <cube> /home/ubuntu/lvtest/a.txt` (a file): `Error: Cannot list /home/ubuntu/lvtest/a.txt: it is not a directory.`, exit 1.

D3. Push of a local folder (4 files, three with extended attributes `com.apple.lv`, `com.apple.provenance`, and in two cases `com.apple.TextEncoding`, `user.lvtest`, `com.apple.quarantine`) to a Cube with `krova sync <cube>:lvpush <dir> -i <key>` printed `Synced 4 files ... (0 unchanged)`. `find` on the Cube found exactly those four files and no `._*` entry (`find lvpush -name '._*' -o -type f` listed `lvpush/sub/b.txt`, `lvpush/README.md`, `lvpush/out/result2.txt`, `lvpush/out/result1.txt`; a count of `._*` over the whole home folder was 0). The limit: I could not make this Mac's `bsdtar 3.5.3 / libarchive 3.7.4` emit AppleDouble entries at all, with or without `COPYFILE_DISABLE=1` (same `tar -c -f - -C <dir> -T -` form the CLI uses, listed with `tar -tf -`, also with `--mac-metadata`, also on files in `/tmp`, the temp folder and the home folder). So the earlier defect did not reproduce here and this run does not prove the `COPYFILE_DISABLE` fix works; it shows the pushed Cube is clean. The line in the code (`env: { ...process.env, COPYFILE_DISABLE: "1" }`, `sync-transport.ts` line 236) was read, not exercised against a Mac that produces `._` files.

D3b. `rsync -az --protect-args ...` by hand: `rsync: unrecognized option '--protect-args'` (`openrsync: protocol version 29`, `/usr/bin/rsync`; no other rsync is installed). So the push used the tar fallback, as in the earlier run. GNU rsync as the sender was not tried.

R1. `krova exec <cube> -i <key> --cwd /var/tmp -e FOO=bar -- 'pwd; echo $FOO; id -un; exit 7'` printed `/var/tmp`, `bar`, `ubuntu` and exited 7.

R2. `krova sync <cube>:lvpush <new folder> -i <key> --pull out/result1.txt sub/b.txt`: `Copied 2 files back`, only those two (`out/result2.txt` not copied), no `._` file locally, SHA-256 of both equal to the sources (`5993c0da...`, `c150e5a8...`).

R3. `krova docker-env <cube> -i <key> --add-include` printed `export DOCKER_HOST=ssh://krova-<id>`; `docker run --rm hello-world` with that `DOCKER_HOST` pulled the image on the Cube's engine (amd64) and printed the hello text. `--add-include` put an `Include` line first in `~/.ssh/config` and made `~/.ssh/config.krova-backup`; I restored the original and removed the backup.

## Side findings (not asked, recorded, nothing fixed)

S1. My own DNS probe poisoned the Mac's OS resolver cache, and that blocked every command that uses the system `ssh` (`krova exec`, `krova sync`, `krova docker-env`/`docker`, plain `ssh`) for the rest of the run, longer than 20 minutes (checked at 08:18, 08:21 and with a second Cube). The probe called `dns.lookup` for `ip-198-18-1-1` to `-80` every 0.7 s before the Cubes' records existed; `dig` against `@8.8.8.8`, `@1.1.1.1` and the local resolver all returned the A record, `dscacheutil` returned only an AAAA, `ssh` said `Could not resolve hostname ...: nodename nor servname provided, or not known`, and `dns.lookup(..., {family: 4})` kept returning `ENOTFOUND`. The zone's SOA is `b00.2sc.dev. 900 IN SOA kiki.bunny.net. hostmaster.bunny.net. ... 7200 900 1209600 86400`: the record TTL is 900 and the last field (the minimum, which sets how long a miss is kept) is 86400, not 900 as the earlier report said. The SDK path (`runJob`, `files`, `exec` through ssh2) is not affected after the fix because it asks DNS directly. The system-ssh commands are exposed the same way if anything looks the name up before the record exists; I did not test that without my probe (the earlier run did `exec` right after `cubes create --wait` without trouble). To get past it I added a temporary `Match host <name>` block with `ProxyCommand /usr/bin/nc <host ip> %p` at the end of `~/.ssh/config` and restored the file from a copy afterwards (SHA-256 matches). One attempt first used the wrong host IP (a Cube on `103.56.210.210` while I pointed at `216.152.153.96`); `ssh` stopped at host key verification (`REMOTE HOST IDENTIFICATION HAS CHANGED`) before sending any credential, so nothing was authenticated on another Cube.

S2. While those resolvers returned a miss for the A record (flapping), the SDK's second query `dns.resolve6` returned the AAAA `2604:86c0:b001:3::2`, and a single-attempt `krova files ls/cat` then failed with `SSH connection failed: connect EHOSTUNREACH 2604:86c0:b001:3::2:10000` on this IPv4-only network; about ten of twelve single `files` calls failed that way and two connected (the D1 and D2 results above). `krova run` retries inside its wait and was not affected. Cause of the flapping misses is unverified (my probe is the likely trigger). Whether a transient A miss should fall back to IPv6 at all is a design question for the author.

S3. `krova run` still has no `--label` option, so its Cubes cannot carry `lead-verify=115b`; they were named `lead-verify-...-s1b-run1`, `-run2`, `-sigint1`, `-run3` and had `--delete-after 30m`.

S4. A normal `krova run` ended with `krova: deleting Cube` and then exit, with no `Cube ... deleted` line, while the SIGINT path printed `Cube ... deleted`; `krova cubes list` showed the Cube gone in both cases. Cosmetic.

## Cubes created (all mine, all deleted)

| Cube | Id | Use |
| --- | --- | --- |
| `lead-verify-202612061351-s1b-run1` | `v5mp43l2s6w5vrkzspq4qj64` | D4 run 1, deleted by `krova run` |
| `lead-verify-202612061355-s1b-run2` | `d30rjg1g9g55cuwnc675ihzt` | D4 run 2, deleted by `krova run` |
| `lead-verify-202612061400-s1b-sigint1` | `jijhf5whuwn7lc6k2obs43xf` | D5a, deleted by `krova run` on SIGINT |
| `lead-verify-202612061405-s1b-run3` | `ammghea251zkyhy8hs88wpz7` | D4 run 3 with the DNS probe, deleted by `krova run` |
| `lead-verify-202612061410-s1b-main` | `po0jqm9v3e3wzl54ji41jem0` | `ubuntu-24.04-docker` on `orange`, label `lead-verify=115b`, D5b, D1, D2, deleted by `krova cubes delete --yes` |
| `lead-verify-202612061425-s1b-in` | `rb5ui9o1ts0vxsyu16hcoom8` | `ubuntu-24.04-docker`, region `in` (`103.56.210.210`), label `lead-verify=115b`, D3, R1 to R3, deleted by `krova cubes delete --yes` |

All had `deleteAfter` 30 minutes (the run Cubes through `--delete-after 30m`; sandbox mode: automatic snapshots and the delete backup off). The three protected Cubes (`anthology-ci-runner`, `Debugly`, `Krova Logs`) and the other three were not touched.

## Side effects, before and after

| Item | Before | After | Difference |
| --- | --- | --- | --- |
| `krova cubes list` | 6 Cubes (debian, ubuntu, test3, anthology-ci-runner, Debugly, Krova Logs) | the same 6; `updatedAt` and `terminationProtection` of each identical to the first listing | none |
| `krova backups list` | 5 backups (test2, paperclip, two auto, test) | the same 5 | none |
| `~/.ssh/config` | SHA-256 `f6cbd7b2...` | the same | temporary `Match` block, `Include` line and `config.krova-backup` existed during the run and are gone |
| `~/.ssh/known_hosts` | SHA-256 `ab241ecb...` | the same | none |
| `~/.config/krova/known_hosts` (the CLI's pin file) | 12 lines, 3600 bytes | 15 lines, 4500 bytes | three lines added for `[ip-198-18-1-29.b00.2sc.dev]:10003` (my region `in` Cube); left in place, the CLI replaces a line for the same host and port on reuse |
| `~/.config/krova/docker/` | absent | absent | created by `docker-env` (two files), removed |
| Docker contexts | not changed | not changed | none created; `DOCKER_HOST` was set only for single commands |
| Images on the Cube | none | `hello-world` | gone with the Cube |
| Host temp files | none | none | the scratch folder (clone, build, throwaway key pair, scripts, fixtures, probe) was deleted; the three small test folders I made under the home and temp folders were removed |
| Docker container | none | none | `krova-node-test-agent-a63a6f3211eb6fb8e` removed |

## What was not verified

Check R4 (`files ls <directory>`, `files cat <file>` happy paths) and the `files rm` and MCP paths: not re-run. A passing rsync push, GNU rsync, Linux and Windows clients, a Mac whose bsdtar produces `._` files (so the `COPYFILE_DISABLE` fix is read, not proven), and a run of `krova exec` or `krova sync` straight after `cubes create --wait` without my probe interfering. D5 was tested only for SIGINT in the connect step; a SIGINT during sync or during the command was not repeated. PR 116 and the Python twins were not part of this run. The `krova-cloud` side (DNS record creation timing) was not touched.
