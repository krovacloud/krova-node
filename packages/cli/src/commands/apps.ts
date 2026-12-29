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
import { loadKrovaConfig } from "../lib/krova-config.js";
import { printJSON, printKeyValue, printTable } from "../lib/output.js";
import { getRuntime, makeClient, resolveSpace } from "../lib/runtime.js";
import { confirm, printAborted, shouldConfirm } from "../lib/safety.js";
import { browserSpawnPlan, safeBrowserURL } from "./login.js";

const appConfig = () => loadKrovaConfig()?.config ?? {};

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

  return cmd;
}
