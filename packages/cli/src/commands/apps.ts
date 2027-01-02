import { spawn } from "node:child_process";

import { KrovaError } from "@krovacloud/sdk";
import { Command } from "commander";

import {
  appRefFrom,
  appUrl,
  deploymentErrorText,
  optionalProjectFilter,
  resolveApp,
  waitForDeployment,
} from "../lib/app-platform.js";
import { gitRemoteFromUrl, loadKrovaConfig } from "../lib/krova-config.js";
import { printJSON, printKeyValue, printTable, sanitizeForTerminal } from "../lib/output.js";
import { getRuntime, makeClient, resolveSpace } from "../lib/runtime.js";
import { confirm, printAborted, shouldConfirm } from "../lib/safety.js";
import { browserSpawnPlan, safeBrowserURL } from "./login.js";
import { parseLabels } from "./cubes.js";

const appConfig = () => loadKrovaConfig()?.config ?? {};

function collect(value: string, previous: string[] | undefined): string[] {
  return [...(previous ?? []), value];
}

function integerInRange(raw: unknown, flag: string, min: number, max: number): number {
  const text = String(raw ?? "").trim();
  const n = Number(text);
  if (!/^\d+$/.test(text) || !Number.isSafeInteger(n) || n < min || n > max) {
    throw new Error(`${flag} must be a whole number from ${min} to ${max} (got "${String(raw)}")`);
  }
  return n;
}

function positiveAmount(raw: unknown, flag: string): number {
  const text = String(raw ?? "").trim();
  const n = Number(text);
  if (!text || !Number.isFinite(n) || n <= 0) {
    throw new Error(`${flag} must be a positive number (got "${String(raw)}")`);
  }
  return n;
}

function parseOnOff(raw: unknown, flag: string): boolean {
  const text = String(raw ?? "").trim().toLowerCase();
  if (text === "on" || text === "true") return true;
  if (text === "off" || text === "false") return false;
  throw new Error(`${flag} must be "on" or "off" (got "${String(raw)}")`);
}

const SINCE_DURATIONS = new Set(["15m", "1h", "6h", "24h"]);

function validateSince(raw: unknown): string | undefined {
  if (raw === undefined || raw === null) return undefined;
  const value = String(raw).trim();
  if (!value) throw new Error("--since must be 15m, 1h, 6h, 24h or an ISO 8601 timestamp");
  const isoOk = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:\d{2})$/.test(value) && !Number.isNaN(Date.parse(value));
  if (!SINCE_DURATIONS.has(value) && !isoOk) {
    throw new Error("--since must be 15m, 1h, 6h, 24h or an ISO 8601 timestamp");
  }
  return value;
}

function validateUntil(raw: unknown): string | undefined {
  if (raw === undefined || raw === null) return undefined;
  const value = String(raw).trim();
  const isoOk = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:\d{2})$/.test(value) && !Number.isNaN(Date.parse(value));
  if (!isoOk) throw new Error("--until must be an ISO 8601 timestamp");
  return value;
}

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

async function resolveFromArgs(
  client: ReturnType<typeof makeClient>,
  space: string,
  refArg: string | undefined,
  opts: Record<string, unknown>,
) {
  const config = appConfig();
  const projectId = await optionalProjectFilter(client, space, opts.project, config);
  const ref = appRefFrom(refArg, opts.app, config);
  return resolveApp(client, space, ref, { ...(projectId ? { projectId } : {}) });
}

function secureOpen(url: string): void {
  const safe = safeBrowserURL(url);
  if (!safe) return;
  const plan = browserSpawnPlan(safe);
  const child = spawn(plan.command, plan.args, plan.options);
  child.on("error", () => {
    /* the URL was already printed */
  });
  child.unref();
}

export function appsCommand(): Command {
  const cmd = new Command("apps").description("manage apps on the app platform");

  cmd
    .command("list")
    .aliases(["ls"])
    .description("list apps in the space")
    .option("--project <project>", "only apps in this project")
    .option("--kind <kind>", "filter by kind: app, compose, database")
    .option("--status <status>", "filter by status: running, deploying, stopped, failed")
    .option("--name <name>", "filter by exact name")
    .action(async (opts, c: Command) => {
      const rt = getRuntime(c);
      const client = makeClient(rt.res);
      const space = await resolveSpace(rt);
      const config = appConfig();
      const projectId = await optionalProjectFilter(client, space, opts.project, config);
      const apps = await client.apps.list(space, {
        ...(projectId ? { projectId } : {}),
        ...(typeof opts.kind === "string" ? { kind: opts.kind } : {}),
        ...(typeof opts.status === "string" ? { status: opts.status } : {}),
        ...(typeof opts.name === "string" ? { name: opts.name } : {}),
      });
      if (rt.json) return printJSON(apps);
      if (apps.length === 0) {
        process.stdout.write("No apps found.\n");
        return;
      }
      printTable(
        ["ID", "NAME", "KIND", "STATUS", "PROJECT", "URL", "UPDATED"],
        apps.map((a) => [
          a.id,
          a.name,
          a.kind,
          a.status,
          a.projectName ?? a.projectId,
          appUrl(a) ?? "",
          a.updatedAt,
        ]),
      );
    });

  cmd
    .command("get")
    .argument("[app]", "app name or ID")
    .option("-a, --app <app>", "app name or ID")
    .option("--project <project>", "project the app belongs to")
    .description("show one app's spec, source, URLs and deployment state")
    .action(async (arg: string | undefined, opts, c: Command) => {
      const rt = getRuntime(c);
      const client = makeClient(rt.res);
      const space = await resolveSpace(rt);
      const app = await resolveFromArgs(client, space, arg, opts);
      const full = await client.apps.get(space, app.id);
      if (rt.json) return printJSON(full);
      printKeyValue([
        ["ID", full.id],
        ["Name", full.name],
        ["Kind", full.kind],
        ["Status", full.status],
        ["Project", `${full.projectName ?? full.projectId} (${full.projectId})`],
        ["Revision", String(full.revision)],
        ["URL", appUrl(full) ?? "—"],
        ["Hostnames", (full.hostnames ?? []).join(", ") || "—"],
        [
          "Source",
          full.source
            ? full.source.type === "git"
              ? `git ${full.source.provider}:${full.source.owner}/${full.source.repo}@${full.source.ref}`
              : full.source.type === "image"
                ? `image ${full.source.image}`
                : full.sourceSummary
            : full.sourceSummary,
        ],
        ["Env keys", String(full.envKeys?.length ?? 0)],
        ["Domains", String(full.domains?.length ?? 0)],
        ["Created", full.createdAt],
        ["Updated", full.updatedAt],
      ]);
    });

  cmd
    .command("status")
    .argument("[app]", "app name or ID")
    .option("-a, --app <app>", "app name or ID")
    .option("--project <project>", "project the app belongs to")
    .description("show an app's status and latest deployment")
    .action(async (arg: string | undefined, opts, c: Command) => {
      const rt = getRuntime(c);
      const client = makeClient(rt.res);
      const space = await resolveSpace(rt);
      const app = await resolveFromArgs(client, space, arg, opts);
      const full = await client.apps.get(space, app.id);
      const latest = await client.deployments.listForAppPage(space, app.id, { limit: 1 });
      const deployment = latest.items[0] ?? null;
      if (rt.json) return printJSON({ app: full, latestDeployment: deployment });
      printKeyValue([
        ["App", `${full.name} (${full.id})`],
        ["Status", full.status],
        ["Health", full.health ?? "—"],
        ["URL", appUrl(full) ?? "—"],
        [
          "In-flight deployment",
          full.inFlightDeployment
            ? `${full.inFlightDeployment.id} (${full.inFlightDeployment.status}${full.inFlightDeployment.phase ? `/${full.inFlightDeployment.phase}` : ""})`
            : "—",
        ],
        [
          "Latest deployment",
          deployment
            ? `${deployment.id} — ${deployment.status}${deployment.phase ? `/${deployment.phase}` : ""} (${deployment.createdAt})`
            : "—",
        ],
        ...(deployment?.error
          ? ([["Last error", `${deployment.error.code ?? ""} ${deployment.error.message ?? ""}`.trim()]] as [string, string][])
          : []),
        ["Revision", String(full.revision)],
        ["Updated", full.updatedAt],
      ]);
    });

  cmd
    .command("open")
    .argument("[app]", "app name or ID")
    .option("-a, --app <app>", "app name or ID")
    .option("--project <project>", "project the app belongs to")
    .option("--no-browser", "print the URL without opening a browser")
    .description("print and open an app's public URL")
    .action(async (arg: string | undefined, opts, c: Command) => {
      const rt = getRuntime(c);
      const client = makeClient(rt.res);
      const space = await resolveSpace(rt);
      const app = await resolveFromArgs(client, space, arg, opts);
      const full = await client.apps.get(space, app.id);
      const url = appUrl(full);
      if (!url) throw new Error(`app ${full.name} has no URL yet — deploy it with \`krova deploy ${full.name}\``);
      if (rt.json) return printJSON({ appId: full.id, name: full.name, url });
      process.stdout.write(`${url}\n`);
      if (opts.browser !== false && process.stdout.isTTY) secureOpen(url);
    });

  cmd
    .command("start")
    .argument("[app]", "app name or ID")
    .option("-a, --app <app>", "app name or ID")
    .option("--project <project>", "project the app belongs to")
    .option("--idempotency-key <key>", "idempotency key (24h dedupe)")
    .description("start an app's containers")
    .action(async (arg: string | undefined, opts, c: Command) => {
      const rt = getRuntime(c);
      const client = makeClient(rt.res);
      const space = await resolveSpace(rt);
      const app = await resolveFromArgs(client, space, arg, opts);
      const result = await client.apps.start(
        space,
        app.id,
        opts.idempotencyKey ? { idempotencyKey: String(opts.idempotencyKey) } : undefined,
      );
      if (rt.json) return printJSON(result);
      process.stdout.write(`App ${app.name} is ${result.state}\n`);
    });

  cmd
    .command("stop")
    .argument("[app]", "app name or ID")
    .option("-a, --app <app>", "app name or ID")
    .option("--project <project>", "project the app belongs to")
    .option("--idempotency-key <key>", "idempotency key (24h dedupe)")
    .option("-y, --yes", "skip the confirmation prompt")
    .description("stop an app's containers (they stop serving until started or deployed again)")
    .action(async (arg: string | undefined, opts, c: Command) => {
      const rt = getRuntime(c);
      const client = makeClient(rt.res);
      const space = await resolveSpace(rt);
      const app = await resolveFromArgs(client, space, arg, opts);
      if (shouldConfirm(opts)) {
        const ok = await confirm(`Stop app ${app.name} (${app.id})? It stops serving until started or deployed again. [y/N] `);
        if (!ok) return printAborted(rt.json);
      }
      const result = await client.apps.stop(space, app.id, {
        confirm: true,
        ...(opts.idempotencyKey ? { idempotencyKey: String(opts.idempotencyKey) } : {}),
      });
      if (rt.json) return printJSON(result);
      process.stdout.write(`App ${app.name} is ${result.state}\n`);
    });

  cmd
    .command("restart")
    .argument("[app]", "app name or ID")
    .option("-a, --app <app>", "app name or ID")
    .option("--project <project>", "project the app belongs to")
    .option("--idempotency-key <key>", "idempotency key (24h dedupe)")
    .description("restart an app's containers (brief outage)")
    .action(async (arg: string | undefined, opts, c: Command) => {
      const rt = getRuntime(c);
      const client = makeClient(rt.res);
      const space = await resolveSpace(rt);
      const app = await resolveFromArgs(client, space, arg, opts);
      const result = await client.apps.restart(
        space,
        app.id,
        opts.idempotencyKey ? { idempotencyKey: String(opts.idempotencyKey) } : undefined,
      );
      if (rt.json) return printJSON(result);
      process.stdout.write(`App ${app.name} is ${result.state}\n`);
    });

  cmd
    .command("rollback")
    .argument("[app]", "app name or ID")
    .argument("<deployment-id>", "a prior succeeded deployment to redeploy")
    .option("-a, --app <app>", "app name or ID")
    .option("--project <project>", "project the app belongs to")
    .option("--no-wait", "return after queueing the rollback deployment")
    .option("--wait-timeout <seconds>", "give up waiting after this many seconds (default 900)")
    .option("--idempotency-key <key>", "idempotency key (24h dedupe)")
    .option("-y, --yes", "skip the confirmation prompt")
    .description("roll back an app to a prior succeeded deployment (creates a new deployment)")
    .action(async (arg: string | undefined, deploymentId: string, opts, c: Command) => {
      const rt = getRuntime(c);
      const client = makeClient(rt.res);
      const space = await resolveSpace(rt);
      const app = await resolveFromArgs(client, space, arg, opts);
      if (shouldConfirm(opts)) {
        const ok = await confirm(
          `Roll back ${app.name} to deployment ${deploymentId}? The current release is replaced by a new deployment of that one. [y/N] `,
        );
        if (!ok) return printAborted(rt.json);
      }
      const result = await client.apps.rollback(space, app.id, deploymentId, {
        confirm: true,
        ...(opts.idempotencyKey ? { idempotencyKey: String(opts.idempotencyKey) } : {}),
      });
      if (opts.wait === false) {
        if (rt.json) return printJSON(result);
        process.stdout.write(`Rollback deployment ${result.deploymentId} queued for ${app.name}\n`);
        return;
      }
      const timeoutS = Number(opts.waitTimeout ?? 900);
      const { deployment } = await waitForDeployment(client, space, result.deploymentId, {
        timeoutMs: (Number.isInteger(timeoutS) && timeoutS > 0 ? timeoutS : 900) * 1000,
        json: rt.json,
        ...(rt.json ? { logStream: process.stderr } : {}),
      });
      const failed = deployment.status !== "succeeded";
      if (rt.json) {
        printJSON({ rollback: result, deployment });
        if (failed) process.exitCode = 1;
        return;
      }
      if (failed) throw new Error(deploymentErrorText(deployment));
      process.stdout.write(`Rolled back ${app.name} to deployment ${deploymentId} via ${deployment.id}\n`);
    });

  cmd
    .command("destroy")
    .aliases(["delete", "rm"])
    .argument("[app]", "app name or ID")
    .option("-a, --app <app>", "app name or ID")
    .option("--project <project>", "project the app belongs to")
    .option("--force", "delete even while the app is running (otherwise stop it first)")
    .option("--idempotency-key <key>", "idempotency key (24h dedupe)")
    .option("-y, --yes", "skip the confirmation prompt")
    .description("delete an app (destructive: requires confirmation; backups are kept)")
    .action(async (arg: string | undefined, opts, c: Command) => {
      const rt = getRuntime(c);
      const client = makeClient(rt.res);
      const space = await resolveSpace(rt);
      const app = await resolveFromArgs(client, space, arg, opts);
      if (shouldConfirm(opts)) {
        const ok = await confirm(
          `Delete app ${app.name} (${app.id})? This is permanent; its backups are kept. [y/N] `,
        );
        if (!ok) return printAborted(rt.json);
      }
      try {
        const result = await client.apps.delete(space, app.id, app.name, {
          ...(opts.force ? { force: true } : {}),
          ...(opts.idempotencyKey ? { idempotencyKey: String(opts.idempotencyKey) } : {}),
        });
        if (rt.json) return printJSON(result);
        process.stdout.write(
          `Deleted app ${app.name} (${result.id})${typeof result.backupsKept === "number" && result.backupsKept > 0 ? ` — ${result.backupsKept} backup(s) kept` : ""}\n`,
        );
      } catch (err) {
        if (err instanceof KrovaError && err.code === "app_not_stopped") {
          throw new Error(
            `app ${app.name} is still running: stop it first with \`krova apps stop ${app.name}\`, or pass --force to delete a running app`,
          );
        }
        throw err;
      }
    });

  cmd
    .command("update")
    .argument("[app]", "app name or ID")
    .option("-a, --app <app>", "app name or ID")
    .option("--project <project>", "project the app belongs to (for resolving the app)")
    .option("--name <name>", "new app name")
    .option("--move-to-project <project>", "move the app into another project")
    .option("--image <image>", "change the app's source to this container image")
    .option("--git <url>", "change the app's source to this Git remote")
    .option("--branch <ref>", "branch, tag or commit for --git (or the existing Git source)")
    .option("--port <n>", "container port the app listens on (1 to 65535)")
    .option("--vcpu <n>", "CPU limit in vCPUs")
    .option("--ram <mb>", "memory limit in MB")
    .option("--restart-policy <policy>", "no, on-failure, always or unless-stopped")
    .option("--command <cmd>", "start command (empty string clears it)")
    .option("--arg <arg>", "start argument; repeatable (replaces the list)", collect)
    .option("--clear-args", "remove all start arguments")
    .option("--pids-limit <n>", "process limit (1 to 1000000)")
    .option("--stop-grace-seconds <n>", "seconds between SIGTERM and SIGKILL (1 to 600)")
    .option("--log-max-size-mb <n>", "max Docker log file size in MB (1 to 1024)")
    .option("--log-max-files <n>", "max Docker log files to keep (1 to 50)")
    .option("--label <key=value>", "set a label; repeatable (replaces the label set)", collect)
    .option("--clear-labels", "remove all labels")
    .option("--auto-deploy <on|off>", "deploy automatically when the Git ref changes")
    .option("--previews <on|off>", "turn preview deployments on or off")
    .option("--preview-ttl <seconds>", "default preview lifetime, 300 to 604800 seconds (implies previews on)")
    .option("--idempotency-key <key>", "idempotency key (24h dedupe)")
    .description("change an app's spec; changes take effect on the next deployment (requires the current revision)")
    .action(async (arg: string | undefined, opts, c: Command) => {
      const rt = getRuntime(c);
      const client = makeClient(rt.res);
      const space = await resolveSpace(rt);
      const app = await resolveFromArgs(client, space, arg, opts);
      if (opts.image !== undefined && opts.git !== undefined) {
        throw new Error("--image and --git cannot be used together");
      }
      const current = await client.apps.get(space, app.id);
      const body: Record<string, unknown> = { revision: current.revision };
      if (typeof opts.name === "string" && opts.name.trim()) body.name = opts.name.trim();
      if (typeof opts.moveToProject === "string" && opts.moveToProject.trim()) {
        const config = appConfig();
        const projectId = await optionalProjectFilter(client, space, opts.moveToProject, config);
        if (!projectId) throw new Error("--move-to-project needs a project name, slug or ID");
        body.projectId = projectId;
      }
      let source: unknown;
      if (typeof opts.image === "string" && opts.image.trim()) {
        source = { type: "image", image: opts.image.trim() };
      } else if (typeof opts.git === "string" && opts.git.trim()) {
        source = gitRemoteFromUrl(opts.git.trim(), typeof opts.branch === "string" ? opts.branch.trim() : undefined);
        if (!source || (source as { type?: string }).type !== "git") {
          throw new Error(`--git must be a Git remote URL like https://github.com/owner/repo.git (got "${opts.git}")`);
        }
      } else if (typeof opts.branch === "string" && opts.branch.trim()) {
        if (current.source?.type !== "git") {
          throw new Error("--branch only applies to a Git source; pass --git with it");
        }
        source = { ...current.source, ref: opts.branch.trim() };
      }
      if (source) body.source = source;
      if (opts.port !== undefined) body.port = integerInRange(opts.port, "--port", 1, 65535);
      if (opts.vcpu !== undefined || opts.ram !== undefined) {
        body.limits = {
          ...(opts.vcpu !== undefined ? { vcpu: positiveAmount(opts.vcpu, "--vcpu") } : {}),
          ...(opts.ram !== undefined ? { ramMb: integerInRange(opts.ram, "--ram", 1, 1024 * 1024) } : {}),
        };
      }
      if (opts.restartPolicy !== undefined) {
        const policy = String(opts.restartPolicy).trim();
        if (!["no", "on-failure", "always", "unless-stopped"].includes(policy)) {
          throw new Error("--restart-policy must be no, on-failure, always or unless-stopped");
        }
        body.restartPolicy = policy;
      }
      if (opts.command !== undefined) body.command = String(opts.command).trim() || null;
      if (opts.arg !== undefined && opts.clearArgs) throw new Error("pass --arg or --clear-args, not both");
      if (opts.clearArgs) body.args = null;
      else if (opts.arg !== undefined) {
        const args = (opts.arg as string[]).map((a) => a.trim()).filter(Boolean);
        if (args.some((a) => a.length > 1000)) throw new Error("each --arg must be 1000 characters or fewer");
        body.args = args;
      }
      if (opts.pidsLimit !== undefined) {
        body.pidsLimit = integerInRange(opts.pidsLimit, "--pids-limit", 1, 1_000_000);
      }
      if (opts.stopGraceSeconds !== undefined) {
        body.stopGraceSeconds = integerInRange(opts.stopGraceSeconds, "--stop-grace-seconds", 1, 600);
      }
      if (opts.logMaxSizeMb !== undefined) {
        body.logMaxSizeMb = integerInRange(opts.logMaxSizeMb, "--log-max-size-mb", 1, 1024);
      }
      if (opts.logMaxFiles !== undefined) {
        body.logMaxFiles = integerInRange(opts.logMaxFiles, "--log-max-files", 1, 50);
      }
      if (opts.label !== undefined && opts.clearLabels) throw new Error("pass --label or --clear-labels, not both");
      if (opts.clearLabels) body.labels = {};
      else if (opts.label !== undefined) body.labels = parseLabels(opts.label as string[], "--label");
      if (opts.autoDeploy !== undefined) body.autoDeploy = parseOnOff(opts.autoDeploy, "--auto-deploy");
      if (opts.previews !== undefined && opts.previews !== "on" && opts.previews !== "off") {
        throw new Error('--previews must be "on" or "off"');
      }
      if (opts.previews === "off" && opts.previewTtl !== undefined) {
        throw new Error("--preview-ttl cannot be combined with --previews off");
      }
      const previewTtl =
        opts.previewTtl !== undefined
          ? integerInRange(opts.previewTtl, "--preview-ttl", 300, 604_800)
          : undefined;
      if (opts.previews === "off") body.preview = null;
      else if (opts.previews === "on" || previewTtl !== undefined) {
        body.preview = { enabled: true, ...(previewTtl !== undefined ? { defaultTtlSeconds: previewTtl } : {}) };
      }
      if (Object.keys(body).length === 1) {
        throw new Error("nothing to update: pass at least one field flag (see `krova apps update --help`)");
      }
      try {
        const updated = await client.apps.update(space, app.id, body as never, {
          ...(opts.idempotencyKey ? { idempotencyKey: String(opts.idempotencyKey) } : {}),
        });
        if (rt.json) return printJSON(updated);
        process.stdout.write(
          `Updated app ${updated.name} (revision ${updated.revision}). ${updated.note ?? "Changes take effect on the next deployment."}\n`,
        );
      } catch (err) {
        if (err instanceof KrovaError && err.code === "revision_conflict") {
          const latest = (err.body as { currentRevision?: number } | undefined)?.currentRevision;
          throw new Error(
            `the app changed while you were editing it (current revision${latest !== undefined ? ` ${latest}` : ""}); re-run the update`,
          );
        }
        throw err;
      }
    });

  cmd
    .command("logs")
    .argument("[app]", "app name or ID")
    .option("-a, --app <app>", "app name or ID")
    .option("--project <project>", "project the app belongs to")
    .option("--tail <n>", "number of recent lines to fetch, 1 to 500 (default 200)")
    .option("--after-line <n>", "return lines after this line number (poll cursor)")
    .option("--before-line <n>", "return lines before this line number (load older)")
    .option("--max-chars <n>", "character cap on the returned page, 1 to 100000 (default 100000)")
    .option("--since <time>", "15m, 1h, 6h, 24h or an ISO 8601 timestamp")
    .option("--until <time>", "ISO 8601 timestamp")
    .option("--service <name>", "only logs from this Compose service")
    .option("-f, --follow", "poll for new lines until interrupted (Ctrl+C)")
    .description("show an app's runtime logs (newest last). Use `krova logs` for deployment/build logs.")
    .action(async (arg: string | undefined, opts, c: Command) => {
      const rt = getRuntime(c);
      const client = makeClient(rt.res);
      const space = await resolveSpace(rt);
      const app = await resolveFromArgs(client, space, arg, opts);
      const tail = opts.tail !== undefined ? integerInRange(opts.tail, "--tail", 1, 500) : undefined;
      const afterLine =
        opts.afterLine !== undefined
          ? integerInRange(opts.afterLine, "--after-line", 0, Number.MAX_SAFE_INTEGER)
          : undefined;
      const beforeLine =
        opts.beforeLine !== undefined
          ? integerInRange(opts.beforeLine, "--before-line", 1, Number.MAX_SAFE_INTEGER)
          : undefined;
      if ((afterLine ?? 0) > 0 && beforeLine !== undefined) {
        throw new Error("--after-line and --before-line cannot be combined");
      }
      if (opts.follow && beforeLine !== undefined) {
        throw new Error("--follow cannot be combined with --before-line");
      }
      const maxChars =
        opts.maxChars !== undefined
          ? integerInRange(opts.maxChars, "--max-chars", 1, 100_000)
          : undefined;
      const since = validateSince(opts.since);
      const until = validateUntil(opts.until);
      const service =
        typeof opts.service === "string" && opts.service.trim() ? opts.service.trim() : undefined;
      const query = {
        ...(tail !== undefined ? { tail } : {}),
        ...(maxChars !== undefined ? { maxChars } : {}),
        ...(since !== undefined ? { since } : {}),
        ...(until !== undefined ? { until } : {}),
        ...(service !== undefined ? { service } : {}),
      };
      const first = await client.apps.logs(space, app.id, {
        ...query,
        ...(afterLine !== undefined ? { afterLine } : {}),
        ...(beforeLine !== undefined ? { beforeLine } : {}),
      });
      if (rt.json && !opts.follow) return printJSON(first);
      const printLines = (lines: Array<{ text: string }>) => {
        if (rt.json) return;
        for (const line of lines) process.stdout.write(`${sanitizeForTerminal(line.text)}\n`);
      };
      printLines(first.lines ?? []);
      if (first.truncated) {
        process.stderr.write("(log page truncated; lower --tail or raise --max-chars)\n");
      }
      if (!opts.follow) return;
      const accumulated = [...(first.lines ?? [])];
      let cursor = first.nextLine ?? (afterLine ?? 0);
      let stopped = false;
      const stop = () => {
        stopped = true;
      };
      process.once("SIGINT", stop);
      process.once("SIGTERM", stop);
      try {
        while (!stopped) {
          await sleep(1000);
          if (stopped) break;
          const page = await client.apps.logs(space, app.id, {
            ...(maxChars !== undefined ? { maxChars } : {}),
            ...(until !== undefined ? { until } : {}),
            ...(service !== undefined ? { service } : {}),
            afterLine: cursor,
          });
          const lines = page.lines ?? [];
          printLines(lines);
          if (rt.json) accumulated.push(...lines);
          if (typeof page.nextLine === "number") cursor = page.nextLine;
          else if (lines.length > 0) cursor = Math.max(...lines.map((l) => l.line)) + 1;
          if (page.reset && typeof page.nextLine === "number") cursor = page.nextLine;
        }
      } finally {
        process.removeListener("SIGINT", stop);
        process.removeListener("SIGTERM", stop);
      }
      if (rt.json) printJSON({ ...first, lines: accumulated });
    });

  const previews = cmd
    .command("previews")
    .description("manage an app's preview deployments (branch, tag, commit, pull request or image builds); for Cube preview links use `krova previews`");

  previews
    .command("list")
    .aliases(["ls"])
    .argument("[app]", "app name or ID")
    .option("-a, --app <app>", "app name or ID")
    .option("--project <project>", "project the app belongs to")
    .description("list an app's preview deployments, newest first")
    .action(async (arg: string | undefined, opts, c: Command) => {
      const rt = getRuntime(c);
      const client = makeClient(rt.res);
      const space = await resolveSpace(rt);
      const app = await resolveFromArgs(client, space, arg, opts);
      const list = await client.appPlatform.previews.list(space, app.id);
      if (rt.json) return printJSON(list);
      if (list.length === 0) {
        process.stdout.write(`No preview deployments for ${app.name}.\n`);
        return;
      }
      printTable(
        ["ID", "REF", "TYPE", "STATUS", "HOSTNAME", "EXPIRES"],
        list.map((p) => [p.id, p.ref, p.refType, p.status, p.hostname ?? "", p.expiresAt ?? ""]),
      );
    });

  previews
    .command("create")
    .argument("[app]", "app name or ID")
    .requiredOption("--ref <ref>", "branch, tag, commit SHA, pull request number or image tag to deploy as a preview")
    .option("-a, --app <app>", "app name or ID")
    .option("--project <project>", "project the app belongs to")
    .option("--ref-type <type>", "branch (default), tag, commit, pr or image")
    .option("--commit-sha <sha>", "40-hex head SHA for a pull request preview")
    .option("--port <n>", "container port the preview serves (default: the app's primary port)")
    .option("--ttl-seconds <n>", "preview lifetime, 300 to 604800 seconds (default: the app's preview setting)")
    .option("--no-deploy", "create the preview app without running its first deployment")
    .option("--idempotency-key <key>", "idempotency key (24h dedupe); a replay does not show the link again")
    .description("create a preview deployment and print its private link ONCE")
    .action(async (arg: string | undefined, opts, c: Command) => {
      const ref = String(opts.ref ?? "").trim();
      if (!ref) throw new Error("--ref must not be empty");
      if (
        opts.refType !== undefined &&
        !["branch", "tag", "commit", "pr", "image"].includes(String(opts.refType))
      ) {
        throw new Error("--ref-type must be branch, tag, commit, pr or image");
      }
      if (
        opts.commitSha !== undefined &&
        !/^[0-9a-f]{40}$/i.test(String(opts.commitSha).trim())
      ) {
        throw new Error("--commit-sha must be a 40-character hex commit SHA");
      }
      const port =
        opts.port !== undefined ? integerInRange(opts.port, "--port", 1, 65535) : undefined;
      const ttlSeconds =
        opts.ttlSeconds !== undefined
          ? integerInRange(opts.ttlSeconds, "--ttl-seconds", 300, 604_800)
          : undefined;
      const rt = getRuntime(c);
      const client = makeClient(rt.res);
      const space = await resolveSpace(rt);
      const app = await resolveFromArgs(client, space, arg, opts);
      const result = await client.appPlatform.previews.create(
        space,
        app.id,
        {
          ref,
          ...(opts.refType !== undefined
            ? { refType: opts.refType as "branch" | "tag" | "commit" | "pr" | "image" }
            : {}),
          ...(opts.commitSha !== undefined ? { commitSha: String(opts.commitSha).trim().toLowerCase() } : {}),
          ...(port !== undefined ? { port } : {}),
          ...(ttlSeconds !== undefined ? { ttlSeconds } : {}),
          ...(opts.deploy === false ? { deploy: false } : {}),
        },
        opts.idempotencyKey ? { idempotencyKey: String(opts.idempotencyKey) } : undefined,
      );
      if (rt.json) return printJSON(result);
      const { preview, link } = result;
      process.stdout.write(
        sanitizeForTerminal(
          `Preview ${preview.id} for ${app.name} (${preview.refType} ${preview.ref}): ${preview.status}` +
            `${preview.hostname ? ` at ${preview.hostname}` : ""}${preview.expiresAt ? `, expires ${preview.expiresAt}` : ""}\n`,
        ),
      );
      if (link) {
        process.stdout.write(
          `Link (shown once, never stored; anyone who holds it can open the preview):\n${sanitizeForTerminal(link)}\n`,
        );
      } else {
        process.stdout.write(
          "The link was shown by the first request with this idempotency key and is not shown again.\n",
        );
      }
    });

  previews
    .command("get")
    .argument("<preview-id>", "the preview ID (see `krova apps previews list`)")
    .description("show one preview deployment: ref, status, hostname and link state (never the link itself)")
    .action(async (previewId: string, _opts, c: Command) => {
      const rt = getRuntime(c);
      const client = makeClient(rt.res);
      const space = await resolveSpace(rt);
      const preview = await client.appPlatform.previews.get(space, previewId);
      if (rt.json) return printJSON(preview);
      printKeyValue([
        ["ID", preview.id],
        ["App", preview.baseAppId ?? "—"],
        ["Ref", `${preview.refType} ${preview.ref}`],
        ["Status", preview.status],
        ["Hostname", preview.hostname ?? "—"],
        ["Link", preview.link ? `${preview.link.state} (expires ${preview.link.expiresAt})` : "—"],
        ["Expires", preview.expiresAt ?? "—"],
        ["Created", preview.createdAt],
        ["Ready", preview.readyAt ?? "—"],
      ]);
    });

  previews
    .command("rm")
    .aliases(["delete"])
    .argument("<preview-id>", "the preview ID (see `krova apps previews list`)")
    .option("--idempotency-key <key>", "idempotency key (24h dedupe)")
    .option("-y, --yes", "skip the confirmation prompt")
    .description("delete a preview deployment and revoke its link (permanent)")
    .action(async (previewId: string, opts, c: Command) => {
      const rt = getRuntime(c);
      const client = makeClient(rt.res);
      const space = await resolveSpace(rt);
      if (shouldConfirm(opts)) {
        const ok = await confirm(`Delete preview ${previewId}? This cannot be undone. [y/N] `);
        if (!ok) return printAborted(rt.json);
      }
      const result = await client.appPlatform.previews.delete(space, previewId, {
        confirm: true,
        ...(opts.idempotencyKey ? { idempotencyKey: String(opts.idempotencyKey) } : {}),
      });
      if (rt.json) return printJSON(result);
      process.stdout.write(`Deleted preview ${result.id}\n`);
    });

  return cmd;
}
