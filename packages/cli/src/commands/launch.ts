import { existsSync } from "node:fs";
import { resolve } from "node:path";

import type { App, AppSource, Deployment, DeploymentQueued, KrovaClient } from "@krovacloud/sdk";
import { Command } from "commander";

import {
  appUrl,
  collectOption,
  deploymentErrorText,
  ensureProject,
  optionalProjectFilter,
  parseEnvFlags,
  type WaitDeploymentOptions,
  resolveApp,
  waitForDeployment,
} from "../lib/app-platform.js";
import {
  deriveAppName,
  detectGitSource,
  gitRemoteFromUrl,
  loadKrovaConfig,
  readEnvFile,
  type KrovaFileConfig,
} from "../lib/krova-config.js";
import { printJSON, printKeyValue } from "../lib/output.js";
import { getRuntime, makeClient, resolveSpace } from "../lib/runtime.js";
import { confirm, printAborted, shouldConfirm } from "../lib/safety.js";

const APP_NAME_RE = /^[a-z0-9]([a-z0-9-]*[a-z0-9])?$/;

export function assertAppName(name: string): string {
  if (
    name.length < 2 ||
    name.length > 40 ||
    !APP_NAME_RE.test(name) ||
    name.startsWith("krova-")
  ) {
    throw new Error(
      `"${name}" is not a valid app name: 2-40 lowercase letters, digits and hyphens, starting and ending with a letter or digit, and not starting with "krova-"`,
    );
  }
  return name;
}

function parseTimeoutSeconds(raw: unknown, fallback: number, flag: string): number {
  if (raw === undefined || raw === null) return fallback;
  const text = String(raw).trim();
  const n = Number(text);
  if (!/^\d+$/.test(text) || !Number.isInteger(n) || n < 1) {
    throw new Error(`${flag} must be a whole number of seconds, 1 or more (got "${raw}").`);
  }
  return n;
}

function withBuild(source: AppSource, config: KrovaFileConfig, dir: string): AppSource {
  if (source.type !== "git") return source;
  const build = source.build ?? config.build;
  if (!build || Object.keys(build).length === 0) return source;
  return { ...source, build: { ...build } };
}

/** Source for `launch`: --image, --git, krova.toml, then this checkout's origin remote + branch. */
export function resolveLaunchSource(
  opts: Record<string, unknown>,
  config: KrovaFileConfig,
  dir: string = process.cwd(),
): AppSource {
  const branch = typeof opts.branch === "string" && opts.branch.trim() ? opts.branch.trim() : undefined;
  if (typeof opts.image === "string" && opts.image.trim()) {
    return { type: "image", image: opts.image.trim() };
  }
  if (typeof opts.git === "string" && opts.git.trim()) {
    const parsed = gitRemoteFromUrl(opts.git, branch);
    if (!parsed || parsed.type !== "git") {
      throw new Error(`--git must be a Git remote URL like https://github.com/owner/repo.git (got "${opts.git}")`);
    }
    return withBuild(parsed, config, dir);
  }
  if (config.source) {
    return withBuild(
      branch && config.source.type === "git"
        ? { ...config.source, ref: branch }
        : config.source,
      config,
      dir,
    );
  }
  const detected = detectGitSource(dir, branch ? { branch } : {});
  if (detected) return withBuild(detected.source, config, dir);
  throw new Error(
    "could not detect a source to deploy: no Git remote was found in this directory. Push the project to GitHub/GitLab/Bitbucket, pass --image <ref>, or add a [source] block to krova.toml. Uploading a local directory or Dockerfile is not supported by the v1 API yet.",
  );
}

function sameSource(a: AppSource | undefined, b: AppSource): boolean {
  if (!a) return false;
  return JSON.stringify(normalizeSource(a)) === JSON.stringify(normalizeSource(b));
}

function normalizeSource(source: AppSource): Record<string, unknown> {
  if (source.type === "git") {
    return {
      type: "git",
      provider: source.provider,
      owner: source.owner,
      repo: source.repo,
      ref: source.ref,
      ...(source.build && Object.keys(source.build).length > 0 ? { build: source.build } : {}),
    };
  }
  if (source.type === "image") return { type: "image", image: source.image };
  return source as Record<string, unknown>;
}

/** Merge krova.toml [env], the env file (default `.env`), and repeatable --env flags. */
export function collectLaunchEnv(
  opts: Record<string, unknown>,
  config: KrovaFileConfig,
  dir: string = process.cwd(),
): Record<string, string> {
  const env: Record<string, string> = { ...(config.env ?? {}) };
  const explicitFile = typeof opts.envFile === "string" && opts.envFile.trim();
  if (explicitFile) {
    const path = resolve(dir, opts.envFile as string);
    if (!existsSync(path)) throw new Error(`--env-file ${path} does not exist`);
    Object.assign(env, readEnvFile(path));
  } else {
    const defaultPath = resolve(dir, ".env");
    if (existsSync(defaultPath)) Object.assign(env, readEnvFile(defaultPath));
  }
  Object.assign(env, parseEnvFlags(opts.env as string[] | undefined));
  return env;
}

async function findAppByName(
  client: KrovaClient,
  spaceId: string,
  name: string,
  projectId: string,
): Promise<App | null> {
  const apps = await client.apps.list(spaceId, { name, projectId });
  return apps.find((a) => a.name.toLowerCase() === name.toLowerCase()) ?? null;
}

interface DeployReport {
  app: App;
  deployment: Deployment | DeploymentQueued;
  waited: boolean;
  failed: boolean;
}

async function deployAndReport(
  rt: ReturnType<typeof getRuntime>,
  client: KrovaClient,
  spaceId: string,
  appId: string,
  appName: string,
  opts: {
    wait: boolean;
    timeoutMs: number;
    source?: { commit?: string; image?: string };
    message?: string;
    idempotencyKey?: string;
  },
): Promise<DeployReport> {
  const queued = await client.deployments.create(
    spaceId,
    appId,
    {
      ...(opts.source ? { source: opts.source } : {}),
      ...(opts.message ? { message: opts.message } : {}),
    },
    opts.idempotencyKey ? { idempotencyKey: opts.idempotencyKey } : undefined,
  );
  let deployment: Deployment | DeploymentQueued = queued;
  let waited = false;
  let failed = false;
  if (opts.wait) {
    waited = true;
    const waitedResult = await waitForDeployment(client, spaceId, queued.deploymentId, {
      timeoutMs: opts.timeoutMs,
      json: rt.json,
      ...(rt.json ? { logStream: process.stderr } : {}),
    } satisfies WaitDeploymentOptions);
    deployment = waitedResult.deployment;
    failed = deployment.status !== "succeeded";
  }
  const app = await client.apps.get(spaceId, appId);
  if (failed) {
    if (!rt.json) throw new Error(deploymentErrorText(deployment as Deployment));
  }
  return { app, deployment, waited, failed };
}

function deploymentIdOf(deployment: Deployment | DeploymentQueued): string {
  return "deploymentId" in deployment ? deployment.deploymentId : deployment.id;
}

function printDeploySuccess(
  rt: ReturnType<typeof getRuntime>,
  app: App,
  deployment: Deployment | DeploymentQueued,
  waited: boolean,
  json: Record<string, unknown>,
): void {
  if (rt.json) return printJSON(json);
  const url = appUrl(app);
  if (waited) {
    process.stdout.write(`\nDeployment ${deploymentIdOf(deployment)} finished: ${deployment.status}\n`);
  } else {
    process.stdout.write(
      `\nDeployment ${deploymentIdOf(deployment)} queued — follow with \`krova logs -a ${app.name} -f\`\n`,
    );
  }
  process.stdout.write(`App ${app.name} (${app.id})${app.projectName ? ` in ${app.projectName}` : ""}\n`);
  if (url) {
    process.stdout.write(`URL: ${url}\n`);
    for (const host of app.hostnames ?? []) {
      const full = host.includes("://") ? host : `https://${host}`;
      if (full !== url) process.stdout.write(`     ${full}\n`);
    }
    process.stdout.write(`Open it with: krova open ${app.name}\n`);
  } else {
    process.stdout.write("No URL reported yet; run `krova apps get " + app.name + "` in a moment.\n");
  }
}

/** `krova launch` — one command to create/update the app and deploy this directory. */
export function launchCommand(): Command {
  return new Command("launch")
    .description(
      "deploy this directory: detect the Git remote (or take --image), create/reuse the app and project, set env from .env/--env, deploy, stream logs and print the live URL",
    )
    .option("--name <name>", "app name (default: krova.toml app, else the directory name)")
    .option("--org <space>", "Space ID to launch into (the global --space does the same)")
    .option("--project <project>", "project to create/reuse (default: krova.toml project, else Default)")
    .option("--image <image>", "deploy this container image instead of the Git source")
    .option("--git <url>", "Git remote URL for the source (default: this checkout's origin)")
    .option("--branch <ref>", "branch, tag or commit to deploy")
    .option("--port <n>", "container port the app listens on (passed on create)")
    .option("--env <key=value>", "set an env value for this launch; repeatable, overrides .env", collectOption)
    .option("--env-file <path>", "read env values from this file instead of ./.env")
    .option("--no-deploy", "create or update the app and env only; do not deploy")
    .option("--no-wait", "return after queueing the deployment; do not stream logs")
    .option("--wait-timeout <seconds>", "give up waiting for the deployment after this many seconds (default 900)")
    .option("--message <text>", "deployment message shown in deployment history")
    .option("--idempotency-key <key>", "idempotency key for the app create and deploy")
    .option("-y, --yes", "skip confirmation prompts (for example before creating a project)")
    .option("--dir <path>", "project directory (default: the current directory)")
    .action(async (opts, cmd: Command) => {
      const rt = getRuntime(cmd);
      if (typeof opts.org === "string" && opts.org.trim()) rt.res.spaceId = opts.org.trim();
      const dir = resolve(typeof opts.dir === "string" ? opts.dir : process.cwd());
      const loaded = loadKrovaConfig(dir);
      const config = loaded?.config ?? {};
      const client = makeClient(rt.res);
      const space = await resolveSpace(rt);

      const name = assertAppName(
        (typeof opts.name === "string" && opts.name.trim()) || config.app || deriveAppName(dir),
      );
      const source = resolveLaunchSource(opts, config, dir);
      const env = collectLaunchEnv(opts, config, dir);
      const port =
        opts.port !== undefined && opts.port !== null
          ? Number.parseInt(String(opts.port), 10)
          : undefined;
      if (port !== undefined && (!Number.isInteger(port) || port < 1 || port > 65535)) {
        throw new Error(`--port must be a valid port (got "${String(opts.port)}")`);
      }

      const projectRef =
        (typeof opts.project === "string" && opts.project.trim()) || config.project;
      const wantedProject = projectRef?.trim();
      const projectsBefore = await client.projects.list(space);
      const projectExists =
        !wantedProject ||
        projectsBefore.some(
          (p) =>
            p.id === wantedProject ||
            p.name.toLowerCase() === wantedProject.toLowerCase() ||
            p.slug.toLowerCase() === wantedProject.toLowerCase(),
        );
      if (!projectExists && shouldConfirm({ yes: opts.yes === true })) {
        const ok = await confirm(`Create project "${wantedProject}" in this space? [y/N] `);
        if (!ok) return printAborted(rt.json);
      }
      const project = await ensureProject(client, space, wantedProject);

      let app = await findAppByName(client, space, name, project.id);
      let created = false;
      if (!app) {
        const createdApp = await client.apps.create(
          space,
          {
            name,
            projectId: project.id,
            source,
            ...(port !== undefined ? { port } : {}),
          },
          opts.idempotencyKey ? { idempotencyKey: String(opts.idempotencyKey) } : undefined,
        );
        app = await client.apps.get(space, createdApp.id);
        created = true;
      } else {
        const patch: Record<string, unknown> = { revision: app.revision };
        if (!sameSource(app.source, source)) patch.source = source;
        if (port !== undefined) patch.port = port;
        if (Object.keys(patch).length > 1) {
          await client.apps.update(space, app.id, patch as never);
          app = await client.apps.get(space, app.id);
        }
      }

      const envKeys = Object.keys(env);
      let envSet: string[] = [];
      if (envKeys.length > 0) {
        const written = await client.appPlatform.env.write(space, app.id, { set: env });
        envSet = written.applied?.set ?? envKeys;
      }

      if (opts.deploy === false || !app) {
        const url = appUrl(app);
        if (rt.json) {
          return printJSON({
            app,
            project,
            created,
            urls: url ? [url] : [],
            envKeysSet: envSet,
            deployed: false,
          });
        }
        process.stdout.write(`App ${app.name} (${app.id}) is ${created ? "created" : "updated"} in project ${project.name}\n`);
        if (envSet.length) process.stdout.write(`Set ${envSet.length} env value(s): ${envSet.join(", ")}\n`);
        if (url) process.stdout.write(`URL: ${url}\n`);
        process.stdout.write("Not deployed (--no-deploy). Run `krova deploy` when ready.\n");
        return;
      }

      const timeoutS = parseTimeoutSeconds(opts.waitTimeout, 900, "--wait-timeout");
      const report = await deployAndReport(rt, client, space, app.id, app.name, {
        wait: opts.wait !== false,
        timeoutMs: timeoutS * 1000,
        ...(typeof opts.message === "string" && opts.message ? { message: opts.message } : {}),
      });
      const url = appUrl(report.app);
      printDeploySuccess(
        rt,
        report.app,
        report.deployment,
        report.waited,
        {
          app: report.app,
          project,
          created,
          deployment: report.deployment,
          deploymentId: deploymentIdOf(report.deployment),
          urls: url ? [url, ...(report.app.hostnames ?? []).map((h) => (h.includes("://") ? h : `https://${h}`)).filter((u) => u !== url)] : [],
          envKeysSet: envSet,
        },
      );
      if (report.failed) process.exitCode = 1;
    });
}

/** `krova deploy [app]` — redeploy an existing app. */
export function deployCommand(): Command {
  return new Command("deploy")
    .argument("[app]", "app name or ID (default: --app, krova.toml app)")
    .description("redeploy an existing app (optionally with a new image or commit), stream logs and print the URL")
    .option("-a, --app <app>", "app name or ID")
    .option("--project <project>", "project the app belongs to (default: krova.toml project)")
    .option("--image <image>", "deploy this image instead of the app's configured source")
    .option("--commit <sha>", "deploy this Git commit instead of the branch tip")
    .option("--message <text>", "deployment message shown in deployment history")
    .option("--idempotency-key <key>", "idempotency key for the deployment")
    .option("--no-wait", "return after queueing the deployment; do not stream logs")
    .option("--wait-timeout <seconds>", "give up waiting for the deployment after this many seconds (default 900)")
    .action(async (appArg: string | undefined, opts, cmd: Command) => {
      const rt = getRuntime(cmd);
      const loaded = loadKrovaConfig();
      const config = loaded?.config ?? {};
      const client = makeClient(rt.res);
      const space = await resolveSpace(rt);
      const projectId = await optionalProjectFilter(client, space, opts.project, config);
      const ref = appArg || (typeof opts.app === "string" ? opts.app : undefined) || config.app;
      const app = await resolveApp(client, space, ref ?? "", {
        ...(projectId ? { projectId } : {}),
      });
      if (opts.image && opts.commit) {
        throw new Error("--image and --commit cannot be used together");
      }
      const source =
        typeof opts.image === "string" && opts.image.trim()
          ? { image: opts.image.trim() }
          : typeof opts.commit === "string" && opts.commit.trim()
            ? { commit: opts.commit.trim() }
            : undefined;
      const timeoutS = parseTimeoutSeconds(opts.waitTimeout, 900, "--wait-timeout");
      const report = await deployAndReport(rt, client, space, app.id, app.name, {
        wait: opts.wait !== false,
        timeoutMs: timeoutS * 1000,
        ...(source ? { source } : {}),
        ...(typeof opts.message === "string" && opts.message ? { message: opts.message } : {}),
        ...(typeof opts.idempotencyKey === "string" && opts.idempotencyKey
          ? { idempotencyKey: opts.idempotencyKey }
          : {}),
      });
      const url = appUrl(report.app);
      printDeploySuccess(
        rt,
        report.app,
        report.deployment,
        report.waited,
        {
          app: report.app,
          deployment: report.deployment,
          deploymentId: deploymentIdOf(report.deployment),
          urls: url ? [url, ...(report.app.hostnames ?? []).map((h) => (h.includes("://") ? h : `https://${h}`)).filter((u) => u !== url)] : [],
        },
      );
      if (report.failed) process.exitCode = 1;
    });
}
