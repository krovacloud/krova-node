# Live check: krova-node PR 116 (S2 `sandbox up`, `down`, `status`) at 53f83ad on a real Cube

Date: 2026-12-08 (times UTC unless marked). Subject: [krova-node#116](https://github.com/krovacloud/krova-node/pull/116), branch `train/s2-sandbox-up`, head `53f83ad08640f2ab7e267100608ca7cfc7758fab` (53f83ad, a merge of main `1494cee` into the branch). Built in the worktree `/Users/rbonweb/Desktop/krovacloud/krova-workspace/krova-node/.claude/worktrees/agent-a639d8434367b7311` with the repo's own `pnpm build` (pnpm 12.23.0, host node v26.13.1); the built CLI (`@krovacloud/cli` 0.10.0) and SDK (`@krovacloud/sdk` 0.8.0) were used for every sandbox check. The installed `krova` 0.8.2 was used only for `auth status`, `cubes get/list` and `backups list`.

Auth context: `krova-cloud's-space`, Space `b5jfyn2h978efpx4mb44pb2a`, base URL `https://krova.cloud/api/v1`.

Cube under test: `lead-verify-20261208121041-s2`, id `zc0oglqyff5hp4gav1gyc5tj`, `ubuntu-24.04`, 1 vCPU, 1 GB RAM, 10 GB disk, SSH `ubuntu@ip-198-18-1-16.b00.2sc.dev -p 10000`, on `orange.krova.cloud`, labels `lead-verify=s2`, `sandbox=lead-verify-20261208121041-s2`, `sandbox-id=566b835f39f85eae06ba9e38c70510b4`, `ttl` 1h (`deleteAfter` 60, deletes at 13:11:06.739Z), automatic snapshots and the delete backup off. Created 12:11:06 UTC, deleted at the end of the run.

The spec (`krova.yaml`, in a scratch folder under the approved temp directory):

```yaml
version: 1
name: lead-verify-20261208121041-s2
image: ubuntu-24.04
resources: {vcpu: 1, ramGb: 1, diskGb: 10}
ttl: 1h
labels:
  lead-verify: s2
setup: echo setup-ok > "$HOME/s2-setup.txt"
start: echo start-ok > "$HOME/s2-start.txt"
ready: test -f "$HOME/s2-setup.txt" && test -f "$HOME/s2-start.txt"
```

## Verdict per check

| # | Check | Result |
| --- | --- | --- |
| 1 | Build the PR head (`pnpm build`) | PASS: CLI 0.10.0, SDK 0.8.0 built |
| 2 | `sandbox validate` on the spec | PASS: "is a valid spec (sandbox \"lead-verify-20261208121041-s2\")" |
| 3 | First `sandbox up` creates the Cube | PASS: Cube `zc0oglqyff5hp4gav1gyc5tj` (created), running, 38.985 s |
| 4 | Cube labels after create: the spec's, `sandbox=<name>`, no `sandbox-run` | PASS |
| 5 | Post-create PATCH wrote `sandbox-id=<id>` | PASS: `566b835f39f85eae06ba9e38c70510b4` equals the id worked out from this Cube and key |
| 6 | Second `sandbox up` adopts the Cube and creates no second one | PASS: "(found)", 21.443 s, exactly one Cube under the label |
| 7 | `sandbox status` | PASS: exit 0, ready not checked without the flag |
| 8 | `sandbox status --run-ready` with the harmless ready command | PASS: `Ready  yes`, exit 0 |
| 9 | `sandbox down -y` | PASS: `Deleting zc0oglqyff5hp4gav1gyc5tj`, exit 0 |
| 10 | The Cube is gone | PASS: `cubes get` exit 1, label list empty, full list back to the original 6 |
| 11 | Template path (Cube from a template, labels by template) | SKIPPED: krova-cloud #925 is not deployed |

## Evidence

1. `pnpm build` built all 7 workspace packages. `node packages/cli/dist/index.js --version` prints `0.10.0`; the built SDK is 0.8.0.

2. `sandbox validate` printed `/private/.../s2-live-20261208121041/krova.yaml is a valid spec (sandbox "lead-verify-20261208121041-s2").` (exit 0).

3. First `sandbox up ... -i ~/.ssh/krova_devtest` printed the phases `validate, find, create-cube, boot, ssh, setup (no template cache yet: setup runs on this Cube), env, create, start, ready`, then `Sandbox lead-verify-20261208121041-s2`, `Cube zc0oglqyff5hp4gav1gyc5tj (created)`, `State running`, `SSH ubuntu@ip-198-18-1-16.b00.2sc.dev -p 10000`, `Secrets none`, `Setup hash h1-e2a8dce8a39c64702b434eb0ab32c289`, exit 0, 38.985 s.

4. `krova cubes get zc0oglqyff5hp4gav1gyc5tj --json` right after: `name` `lead-verify-20261208121041-s2`, `state` `running`, `resources` `{vcpu: 1, ramGb: 1, diskGb: 10}`, `image` `ubuntu-24.04`, `deleteAfter` 60, `sandbox` true, `autoSnapshots` false, `backupOnDelete` false, and `labels` exactly `{"sandbox": "lead-verify-20261208121041-s2", "sandbox-id": "566b835f39f85eae06ba9e38c70510b4", "lead-verify": "s2"}`. There is no `sandbox-run` label.

5. A script against the built `packages/sdk/dist/sandbox.cjs` read the key file and called `sandboxOwnerId("b5jfyn2h978efpx4mb44pb2a", "lead-verify-20261208121041-s2", key, "zc0oglqyff5hp4gav1gyc5tj")`; it printed `566b835f39f85eae06ba9e38c70510b4`, the value on the Cube. The key itself was never printed.

6. Second `sandbox up` with the same spec and key printed `find...`, then `Cube zc0oglqyff5hp4gav1gyc5tj (found)`, `setup: skipped (already done on this Cube)`, `create: skipped (already done on this Cube)`, `start...`, `ready...`, exit 0, 21.443 s. `krova cubes list --label sandbox=lead-verify-20261208121041-s2` showed exactly one row, the same id.

7. `sandbox status ... -i ~/.ssh/krova_devtest` printed the Cube, `State running`, `Image ubuntu-24.04`, `Size 1 vCPU, 1 GB RAM, 10 GB disk`, `Deleted at 2026-12-08T13:11:06.739Z`, `note: ready was not checked: this caller does not run the command or URL of a ready check.`, exit 0.

8. `sandbox status ... --run-ready` printed the same block with `Ready  yes` instead of the note, exit 0. The ready command (`test -f ~/s2-setup.txt && test -f ~/s2-start.txt`) passed, so the setup and start steps had both written their files.

9. `sandbox down ... -y` printed `Deleting zc0oglqyff5hp4gav1gyc5tj`, exit 0, 1.113 s.

10. Right after `down`, `krova cubes get` showed the Cube `stopping`, and the full `cubes list` already left it out. Ten seconds later `krova cubes get zc0oglqyff5hp4gav1gyc5tj` answered `Error: no cube named or with ID "zc0oglqyff5hp4gav1gyc5tj" in this space (see `krova cubes list`)` (exit 1), `krova cubes list --label sandbox=lead-verify-20261208121041-s2` showed only its header, and `krova cubes list` was the original 6 Cubes.

## Findings and observations

O1, not a defect: `sandbox down` returns once the delete is accepted, not when the Cube is gone. Immediately after it, the Cube read `stopping`; it was gone from the listing at once and the `get` answered "no cube" within about 10 s.

## Cube created

| Cube | Id | Use | Shape | End |
| --- | --- | --- | --- | --- |
| `lead-verify-20261208121041-s2` | `zc0oglqyff5hp4gav1gyc5tj` | every check | `ubuntu-24.04`, 1 vCPU, 1 GB, 10 GB, label `lead-verify=s2`, ttl 1h | deleted by `sandbox down -y` |

No other Cube was touched. `anthology-ci-runner`, Debugly and Krova Logs were only read in the listings and kept their termination protection.

## Side effects, before and after

| Item | Before | After | Difference |
| --- | --- | --- | --- |
| `krova cubes list` | 6 Cubes (debian, ubuntu, test3, anthology-ci-runner, Debugly, Krova Logs) | the same 6, same ids, states and protection | none |
| `krova backups list` | not captured before | 5 backups (test2, paperclip, two auto, test) | none expected: the Cube had `autoSnapshots` false and `backupOnDelete` false |
| `~/.ssh/config` | unchanged | unchanged | the key was passed with `-i`, no config entry was made |

## Cleanup proof

`sandbox down ... -y` printed `Deleting zc0oglqyff5hp4gav1gyc5tj` and exited 0. After about 10 s, `krova cubes get zc0oglqyff5hp4gav1gyc5tj` exited 1 with `no cube named or with ID ... in this space`, `krova cubes list --label sandbox=lead-verify-20261208121041-s2` returned no rows, and the final `krova cubes list` is the original six Cubes. The scratch folder with the spec under the approved temp directory was removed.

## What was not verified

The template path (a Cube made from a snapshot, setup skipped, labels by template) was skipped because krova-cloud #925 is not deployed. The second `up` took the found-by-label adoption path; the 422 `idempotency_key_reused` replay path (two runs started together in one 10-minute window) was not produced. Secrets, env, files and services were not in this minimal spec, so their live path was not exercised, nor were `down --stop`, `--label-only`, `--all-matching`, `--keep-on-failure`, an interrupt (SIGINT) cleanup, the MCP `sandbox_up/down/status` tools, or the Python twin.
