/**
 * Shared helpers for the app-platform CLI commands: resolve app/project names
 * to ids the way the API expects (paths take ids; names resolve through the
 * list endpoints), read `krova.toml`, and wait for a deployment while printing
 * its logs.
 */
import type {
  AppSummary,
  Deployment,
  KrovaClient,
  Project,
  TemplateRun,
} from "@krovacloud/sdk";

import { loadKrovaConfig, type KrovaFileConfig } from "./krova-config.js";

export function loadLocalConfigSafe(dir: string = process.cwd()): KrovaFileConfig | null {
  try {
    return loadKrovaConfig(dir)?.config ?? null;
  } catch {
    return null;
  }
}

export interface AppResolveOptions {
  projectId?: string;
}

/**
 * Resolve an app id or name (case-insensitive) to the AppSummary. An exact id
 * wins; else exactly one name match (within `projectId` when given). Multiple
 * matches across projects are refused with the candidates named.
 */
export async function resolveApp(
  client: KrovaClient,
  spaceId: string,
  ref: string,
  opts: AppResolveOptions = {},
): Promise<AppSummary> {
  const wanted = (ref ?? "").trim();
  if (!wanted) {
    throw new Error(
      "no app specified: pass an app name or ID (or -a/--app), set `app` in krova.toml, or run `krova launch`",
    );
  }
  const apps = await client.apps.list(spaceId, {
    ...(opts.projectId ? { projectId: opts.projectId } : {}),
  });
  const byId = apps.find((a) => a.id === wanted);
  if (byId) return byId;
  const lower = wanted.toLowerCase();
  const byName = apps.filter((a) => a.name.toLowerCase() === lower);
  if (byName.length === 1) return byName[0]!;
  if (byName.length === 0) {
    throw new Error(
      `no app named or with ID "${wanted}" in this space (see \`krova apps list\`)`,
    );
  }
  const where = byName
    .map((a) => `${a.name} (${a.id}${a.projectName ? `, project ${a.projectName}` : ""})`)
    .join(", ");
  throw new Error(
    `app name "${wanted}" is ambiguous: it matches ${byName.length} apps (${where}) — pass --project or the app ID`,
  );
}

/** Resolve the app ref from a positional argument, `--app`, or krova.toml. */
export function appRefFrom(
  arg: string | undefined,
  flagApp: unknown,
  localConfig: KrovaFileConfig | null,
): string {
  const ref =
    (arg ?? "").trim() ||
    (typeof flagApp === "string" ? flagApp.trim() : "") ||
    (localConfig?.app ?? "").trim();
  if (!ref) {
    throw new Error(
      "no app specified: pass an app name or ID (or -a/--app), set `app` in krova.toml, or run `krova launch`",
    );
  }
  return ref;
}

/** Resolve a project id, name or slug (case-insensitive). */
export async function resolveProject(
  client: KrovaClient,
  spaceId: string,
  ref: string,
): Promise<Project> {
  const wanted = (ref ?? "").trim();
  if (!wanted) throw new Error("no project specified");
  const projects = await client.projects.list(spaceId);
  const byId = projects.find((p) => p.id === wanted);
  if (byId) return byId;
  const lower = wanted.toLowerCase();
  const byName = projects.filter(
    (p) => p.name.toLowerCase() === lower || p.slug.toLowerCase() === lower,
  );
  if (byName.length === 1) return byName[0]!;
  if (byName.length === 0) {
    throw new Error(
      `no project named "${wanted}" in this space (see \`krova projects list\`)`,
    );
  }
  throw new Error(
    `project name "${wanted}" is ambiguous (${byName.map((p) => p.id).join(", ")}) — use the project ID`,
  );
}

/** The project a command targets: `--project`, else krova.toml `project`, else the Default project. */
export async function resolveTargetProject(
  client: KrovaClient,
  spaceId: string,
  flagProject: unknown,
  localConfig: KrovaFileConfig | null,
): Promise<Project> {
  const ref =
    (typeof flagProject === "string" ? flagProject.trim() : "") ||
    (localConfig?.project ?? "").trim();
  if (ref) return resolveProject(client, spaceId, ref);
  const projects = await client.projects.list(spaceId);
  const fallback =
    projects.find((p) => p.isDefault) ??
    projects.find((p) => p.name.toLowerCase() === "default") ??
    projects[0];
  if (!fallback) throw new Error("this space has no projects yet — run `krova projects create <name>`");
  return fallback;
}

/** Find a project by ref, or create it when it does not exist (for `krova launch`). */
export async function ensureProject(
  client: KrovaClient,
  spaceId: string,
  ref: string | undefined,
): Promise<Project> {
  const wanted = (ref ?? "").trim();
  if (!wanted) {
    return resolveTargetProject(client, spaceId, undefined, null);
  }
  try {
    return await resolveProject(client, spaceId, wanted);
  } catch (err) {
    if (!(err instanceof Error) || !err.message.startsWith('no project named')) throw err;
  }
  try {
    return await client.projects.create(spaceId, { name: wanted });
  } catch (err) {
    // A concurrent launch may have created it between the list and the create.
    try {
      return await resolveProject(client, spaceId, wanted);
    } catch {
      throw err;
    }
  }
}

/** Optional project filter for list commands: `--project`, else krova.toml `project`. */
export async function optionalProjectFilter(
  client: KrovaClient,
  spaceId: string,
  flagProject: unknown,
  localConfig: KrovaFileConfig | null,
): Promise<string | undefined> {
  const ref =
    (typeof flagProject === "string" ? flagProject.trim() : "") ||
    (localConfig?.project ?? "").trim();
  if (!ref) return undefined;
  return (await resolveProject(client, spaceId, ref)).id;
}

/** Resolve an app from a positional arg, `--app`, or krova.toml, narrowed by `--project`. */
export async function resolveAppFromCommand(
  client: KrovaClient,
  spaceId: string,
  arg: string | undefined,
  opts: { app?: unknown; project?: unknown },
): Promise<AppSummary> {
  const config = loadLocalConfigSafe() ?? {};
  const projectId = await optionalProjectFilter(client, spaceId, opts.project, config);
  const ref = appRefFrom(arg, opts.app, config);
  return resolveApp(client, spaceId, ref, { ...(projectId ? { projectId } : {}) });
}

export function appUrl(app: Pick<AppSummary, "defaultUrl" | "hostnames">): string | null {
  if (app.defaultUrl) return app.defaultUrl;
  const host = app.hostnames?.[0];
  return host ? (host.includes("://") ? host : `https://${host}`) : null;
}

const TERMINAL_STATUSES = new Set(["succeeded", "failed", "cancelled"]);

export interface WaitDeploymentOptions {
  timeoutMs: number;
  pollMs?: number;
  json?: boolean;
  /** Where log lines go: stdout for people, stderr under --json. */
  logStream?: NodeJS.WriteStream;
  onLog?: (text: string) => void;
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
}

export interface DeploymentWaitResult {
  deployment: Deployment;
  lines: string[];
}

/**
 * Poll a deployment while streaming its log lines until it reaches a terminal
 * status. Throws on timeout; a failed deployment is returned, not thrown, so
 * the caller can print the final JSON first.
 */
export async function waitForDeployment(
  client: KrovaClient,
  spaceId: string,
  deploymentId: string,
  opts: WaitDeploymentOptions,
): Promise<DeploymentWaitResult> {
  const sleep = opts.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const now = opts.now ?? Date.now;
  const pollMs = opts.pollMs ?? 1000;
  const stream = opts.logStream ?? (opts.json ? process.stderr : process.stdout);
  const deadline = now() + opts.timeoutMs;
  const lines: string[] = [];
  let lastLine = 0;

  for (;;) {
    const deployment = await client.deployments.get(spaceId, deploymentId);
    try {
      const logs = await client.deployments.logs(spaceId, deploymentId, { limit: 500 });
      for (const line of logs.lines ?? []) {
        if (line.line <= lastLine) continue;
        lastLine = line.line;
        lines.push(line.text);
        if (opts.onLog) opts.onLog(line.text);
        else stream.write(`${line.text}\n`);
      }
    } catch {
      // Logs can be briefly unavailable while the worker starts; status still updates.
    }
    if (TERMINAL_STATUSES.has(deployment.status)) {
      return { deployment, lines };
    }
    if (now() >= deadline) {
      throw new Error(
        `deployment ${deploymentId} did not finish within ${Math.round(opts.timeoutMs / 1000)}s (still ${deployment.status})`,
      );
    }
    await sleep(pollMs);
  }
}

export function deploymentErrorText(deployment: Deployment): string {
  const err = deployment.error;
  if (!err) return `deployment ${deployment.id} ${deployment.status}`;
  const code = err.code ? ` ${err.code}` : "";
  const message = err.message ? `: ${err.message}` : "";
  return `deployment ${deployment.id} ${deployment.status}${code}${message}`;
}

const TEMPLATE_RUN_TERMINAL = new Set(["succeeded", "partial", "failed", "cancelled"]);

export async function waitForTemplateRun(
  client: KrovaClient,
  spaceId: string,
  runId: string,
  opts: { timeoutMs: number; pollMs?: number; sleep?: (ms: number) => Promise<void> },
): Promise<TemplateRun> {
  const sleep = opts.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const deadline = Date.now() + opts.timeoutMs;
  const pollMs = opts.pollMs ?? 1000;
  for (;;) {
    const run = await client.appPlatform.templates.run(spaceId, runId);
    if (TEMPLATE_RUN_TERMINAL.has(run.state)) return run;
    if (Date.now() >= deadline) {
      throw new Error(`template run ${runId} did not finish within ${Math.round(opts.timeoutMs / 1000)}s (still ${run.state})`);
    }
    await sleep(pollMs);
  }
}

/** Parse `--env KEY=VALUE` values (repeatable), refusing malformed ones early. */
export function parseEnvFlags(values: string[] | undefined, flag = "--env"): Record<string, string> {
  const out: Record<string, string> = {};
  for (const raw of values ?? []) {
    const eq = raw.indexOf("=");
    if (eq <= 0) throw new Error(`${flag} must look like KEY=VALUE (got "${raw}")`);
    const key = raw.slice(0, eq);
    if (!/^[A-Za-z_][A-Za-z0-9_]{0,255}$/.test(key)) {
      throw new Error(`${flag}: "${key}" is not a valid environment variable name`);
    }
    out[key] = raw.slice(eq + 1);
  }
  return out;
}

/** Parse a positive integer flag (port, timeout, etc.). */
export function parsePositiveInt(raw: unknown, flag: string): number {
  const value = typeof raw === "number" ? raw : Number(String(raw ?? "").trim());
  if (!Number.isInteger(value) || value <= 0) {
    throw new Error(`${flag} must be a positive integer (got "${String(raw)}")`);
  }
  return value;
}

export function collectOption(value: string, previous: string[] | undefined): string[] {
  return [...(previous ?? []), value];
}
