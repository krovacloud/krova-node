import type { App, AppSummary, Deployment, DeploymentQueued } from "@krovacloud/sdk";
import { Command } from "commander";

import {
  appRefFrom,
  appUrl,
  deploymentErrorText,
  ensureProject,
  optionalProjectFilter,
  resolveApp,
  waitForDeployment,
} from "../lib/app-platform.js";
import { loadKrovaConfig } from "../lib/krova-config.js";
import { printJSON, printKeyValue, printTable } from "../lib/output.js";
import { getRuntime, makeClient, resolveSpace } from "../lib/runtime.js";

const ENGINES = ["postgres", "redis", "mysql", "mariadb", "mongo"] as const;

function parseTimeoutSeconds(raw: unknown): number {
  if (raw === undefined) return 900;
  const text = String(raw).trim();
  const n = Number(text);
  if (!/^\d+$/.test(text) || !Number.isInteger(n) || n < 1) {
    throw new Error(`--wait-timeout must be a whole number of seconds (got "${raw}")`);
  }
  return n;
}

function engineOf(app: AppSummary | App): string {
  if (app.sourceSummary) return app.sourceSummary;
  if (app.source && app.source.type === "image") return app.source.image;
  return "";
}

export function dbCommand(): Command {
  const cmd = new Command("db").description("create and inspect managed databases (apps of kind database)");

  cmd
    .command("create")
    .argument("<name>", "database name (also its app name)")
    .option("--engine <engine>", `engine: ${ENGINES.join(", ")}`, "postgres")
    .option("--version <version>", "engine version (default: the platform's pinned image)")
    .option("--project <project>", "project to create it in (default: krova.toml project, else Default)")
    .option("--no-deploy", "create the database app without deploying it")
    .option("--no-wait", "return after queueing the deployment")
    .option("--wait-timeout <seconds>", "give up waiting after this many seconds (default 900)")
    .option("--idempotency-key <key>", "idempotency key (24h dedupe)")
    .description("create a managed database and deploy it")
    .action(async (name: string, opts, c: Command) => {
      const engine = String(opts.engine ?? "postgres").toLowerCase();
      if (!(ENGINES as readonly string[]).includes(engine)) {
        throw new Error(`--engine must be one of ${ENGINES.join(", ")} (got "${opts.engine}")`);
      }
      if (name.length < 2 || name.length > 40 || !/^[a-z0-9]([a-z0-9-]*[a-z0-9])?$/.test(name) || name.startsWith("krova-")) {
        throw new Error(`"${name}" is not a valid database/app name (2-40 lowercase letters, digits and hyphens)`);
      }
      const rt = getRuntime(c);
      const client = makeClient(rt.res);
      const space = await resolveSpace(rt);
      const config = loadKrovaConfig()?.config ?? {};
      const project = await ensureProject(
        client,
        space,
        (typeof opts.project === "string" && opts.project.trim()) || config.project,
      );
      const app = await client.apps.create(
        space,
        {
          name,
          kind: "database",
          projectId: project.id,
          engine,
          ...(typeof opts.version === "string" && opts.version ? { engineVersion: opts.version } : {}),
        },
        opts.idempotencyKey ? { idempotencyKey: String(opts.idempotencyKey) } : undefined,
      );

      let report: { app: App; deployment: Deployment | DeploymentQueued | null; waited: boolean; failed: boolean } = {
        app: await client.apps.get(space, app.id),
        deployment: null,
        waited: false,
        failed: false,
      };
      if (opts.deploy !== false) {
        const queued = await client.deployments.create(space, app.id, {}, undefined);
        let deployment: Deployment | DeploymentQueued = queued;
        let waited = false;
        let failed = false;
        if (opts.wait !== false) {
          waited = true;
          const waitedResult = await waitForDeployment(client, space, queued.deploymentId, {
            timeoutMs: parseTimeoutSeconds(opts.waitTimeout) * 1000,
            json: rt.json,
            ...(rt.json ? { logStream: process.stderr } : {}),
          });
          deployment = waitedResult.deployment;
          failed = deployment.status !== "succeeded";
        }
        report = {
          app: await client.apps.get(space, app.id),
          deployment,
          waited,
          failed,
        };
      }

      if (rt.json) {
        printJSON({ app: report.app, project, database: { engine, version: opts.version ?? null }, deployment: report.deployment });
        if (report.failed) process.exitCode = 1;
        return;
      }
      if (report.failed && report.deployment) {
        throw new Error(deploymentErrorText(report.deployment as Deployment));
      }
      process.stdout.write(
        `Database ${report.app.name} (${report.app.id}, ${engine}) in project ${project.name}\n`,
      );
      if (!report.deployment) {
        process.stdout.write("Not deployed (--no-deploy). Run `krova deploy " + report.app.name + "` to start it.\n");
      } else if (report.waited) {
        process.stdout.write(`Deployment ${(report.deployment as Deployment).id} ${report.deployment.status}\n`);
      } else {
        process.stdout.write(
          `Deployment ${(report.deployment as DeploymentQueued).deploymentId} queued — follow with \`krova logs -a ${report.app.name} -f\`\n`,
        );
      }
    });

  cmd
    .command("list")
    .aliases(["ls"])
    .description("list managed databases")
    .option("--project <project>", "only databases in this project")
    .action(async (opts, c: Command) => {
      const rt = getRuntime(c);
      const client = makeClient(rt.res);
      const space = await resolveSpace(rt);
      const config = loadKrovaConfig()?.config ?? {};
      const projectId = await optionalProjectFilter(client, space, opts.project, config);
      const dbs = await client.apps.list(space, {
        kind: "database",
        ...(projectId ? { projectId } : {}),
      });
      if (rt.json) return printJSON(dbs);
      if (dbs.length === 0) {
        process.stdout.write("No databases found. Create one with `krova db create <name> --engine postgres`.\n");
        return;
      }
      printTable(
        ["ID", "NAME", "IMAGE", "STATUS", "PROJECT", "URL"],
        dbs.map((d) => [d.id, d.name, engineOf(d), d.status, d.projectName ?? d.projectId, appUrl(d) ?? ""]),
      );
    });

  cmd
    .command("get")
    .argument("[name]", "database name or ID")
    .option("-a, --app <app>", "database name or ID")
    .option("--project <project>", "project the database belongs to")
    .description("show one database")
    .action(async (arg: string | undefined, opts, c: Command) => {
      const rt = getRuntime(c);
      const client = makeClient(rt.res);
      const space = await resolveSpace(rt);
      const config = loadKrovaConfig()?.config ?? {};
      const projectId = await optionalProjectFilter(client, space, opts.project, config);
      const ref = appRefFrom(arg, opts.app, config);
      const summary = await resolveApp(client, space, ref, { ...(projectId ? { projectId } : {}) });
      const app = await client.apps.get(space, summary.id);
      if (rt.json) return printJSON(app);
      printKeyValue([
        ["ID", app.id],
        ["Name", app.name],
        ["Kind", app.kind],
        ["Status", app.status],
        ["Image", engineOf(app)],
        ["Project", `${app.projectName ?? app.projectId} (${app.projectId})`],
        ["URL", appUrl(app) ?? "—"],
        ["Created", app.createdAt],
        ["Updated", app.updatedAt],
      ]);
    });

  cmd
    .command("links")
    .argument("[database]", "database name or ID")
    .option("-a, --app <database>", "database name or ID")
    .option("--project <project>", "project the database belongs to")
    .description("list apps linked to a database")
    .action(async (arg: string | undefined, opts, c: Command) => {
      const rt = getRuntime(c);
      const client = makeClient(rt.res);
      const space = await resolveSpace(rt);
      const config = loadKrovaConfig()?.config ?? {};
      const projectId = await optionalProjectFilter(client, space, opts.project, config);
      const ref = appRefFrom(arg, opts.app, config);
      const db = await resolveApp(client, space, ref, { ...(projectId ? { projectId } : {}) });
      const links = await client.appPlatform.databases.listLinks(space, db.id);
      if (rt.json) return printJSON(links);
      if (links.length === 0) {
        process.stdout.write(`No apps are linked to ${db.name}.\n`);
        return;
      }
      printTable(
        ["ID", "TARGET", "ENV KEY", "VERSION", "UPDATED"],
        links.map((l) => [
          l.id,
          `${l.targetAppName ?? l.targetAppId} (${l.targetAppId})`,
          l.envKey,
          String(l.credentialVersion),
          l.updatedAt,
        ]),
      );
    });

  cmd
    .command("link")
    .argument("<database>", "database name or ID")
    .argument("<target-app>", "app name or ID to link the database into")
    .option("--env-key <key>", "env variable to inject (default: DATABASE_URL or the engine's usual key)")
    .option("--redeploy", "also deploy the target app after linking")
    .option("--project <project>", "project the apps belong to")
    .option("--idempotency-key <key>", "idempotency key (24h dedupe)")
    .description("link a database into an app's environment on its next deploy")
    .action(async (dbRef: string, targetRef: string, opts, c: Command) => {
      const rt = getRuntime(c);
      const client = makeClient(rt.res);
      const space = await resolveSpace(rt);
      const config = loadKrovaConfig()?.config ?? {};
      const projectId = await optionalProjectFilter(client, space, opts.project, config);
      const db = await resolveApp(client, space, dbRef, { ...(projectId ? { projectId } : {}) });
      const target = await resolveApp(client, space, targetRef, { ...(projectId ? { projectId } : {}) });
      const result = await client.appPlatform.databases.link(
        space,
        db.id,
        {
          targetAppId: target.id,
          ...(typeof opts.envKey === "string" && opts.envKey ? { envKey: opts.envKey } : {}),
          ...(opts.redeploy ? { redeploy: true } : {}),
        },
        opts.idempotencyKey ? { idempotencyKey: String(opts.idempotencyKey) } : undefined,
      );
      if (rt.json) return printJSON(result);
      process.stdout.write(
        `Linked ${db.name} into ${target.name} as ${result.link.envKey} (link ${result.link.id}). It applies on the app's next deploy${result.redeployJobId ? ` (redeploy ${result.redeployJobId} queued)` : ""}.\n`,
      );
    });

  cmd
    .command("unlink")
    .argument("<database>", "database name or ID")
    .argument("<link-id>", "link ID (see `krova db links`)")
    .option("--project <project>", "project the database belongs to")
    .option("--idempotency-key <key>", "idempotency key (24h dedupe)")
    .description("remove a database link from an app")
    .action(async (dbRef: string, linkId: string, opts, c: Command) => {
      const rt = getRuntime(c);
      const client = makeClient(rt.res);
      const space = await resolveSpace(rt);
      const config = loadKrovaConfig()?.config ?? {};
      const projectId = await optionalProjectFilter(client, space, opts.project, config);
      const db = await resolveApp(client, space, dbRef, { ...(projectId ? { projectId } : {}) });
      const result = await client.appPlatform.databases.unlink(
        space,
        db.id,
        linkId,
        opts.idempotencyKey ? { idempotencyKey: String(opts.idempotencyKey) } : undefined,
      );
      if (rt.json) return printJSON(result);
      process.stdout.write(`Unlinked ${result.id} from ${db.name}. The env key is removed on the next deploy.\n`);
    });

  return cmd;
}
