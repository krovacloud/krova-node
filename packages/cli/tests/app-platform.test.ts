import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";

import {
  deriveAppName,
  parseEnvFile,
  parseGitRemote,
  parseKrovaToml,
  serializeKrovaToml,
} from "../src/lib/krova-config.js";
import { json, type MockApi, runCli, startMockApi } from "./helpers/mock-api.js";

// ── Local config (.env / krova.toml / git remote) ───────────────────────────

test("parseKrovaToml reads app, project, source, build and env defaults", () => {
  const config = parseKrovaToml(`
# comment
app = "web" # trailing comment
project = "shop"

[source]
type = "git"
provider = "github"
owner = "acme"
repo = "site"
ref = "main"

[build]
type = "nixpacks"

[env]
NODE_ENV = "production"
PORT = 8080
DEBUG = false
`);
  assert.equal(config.app, "web");
  assert.equal(config.project, "shop");
  assert.deepEqual(config.source, {
    type: "git",
    provider: "github",
    owner: "acme",
    repo: "site",
    ref: "main",
  });
  assert.deepEqual(config.build, { type: "nixpacks" });
  assert.deepEqual(config.env, { NODE_ENV: "production", PORT: "8080", DEBUG: "false" });
  const roundTrip = parseKrovaToml(serializeKrovaToml(config));
  assert.deepEqual(roundTrip, config);
});

test("parseKrovaToml accepts an image source and refuses malformed input with the line", () => {
  assert.deepEqual(parseKrovaToml('app = "web"\n[source]\ntype = "image"\nimage = "nginx:1.27"').source, {
    type: "image",
    image: "nginx:1.27",
  });
  assert.throws(() => parseKrovaToml('app = "web"\nnot a line'), /line 2: expected key = value/);
  assert.throws(() => parseKrovaToml('[other]\nx = "y"'), /line 1: unsupported table \[other\]/);
  assert.throws(
    () => parseKrovaToml('[source]\ntype = "git"\nowner = "a"'),
    /needs provider/,
  );
});

test("parseEnvFile handles quotes, export, comments and rejects bad keys", () => {
  const env = parseEnvFile(
    [
      "# comment",
      "export A=hello",
      'B="line1\\nline2"',
      "C='single # kept'",
      "D=value # inline",
      "E=",
    ].join("\n"),
  );
  assert.deepEqual(env, { A: "hello", B: "line1\nline2", C: "single # kept", D: "value", E: "" });
  assert.throws(() => parseEnvFile("1BAD=x"), /invalid environment key/);
  assert.throws(() => parseEnvFile("A=\"unterminated"), /unterminated double-quoted/);
});

test("parseGitRemote handles HTTPS, SCP-like and ssh URLs; deriveAppName slugifies", () => {
  assert.deepEqual(parseGitRemote("https://github.com/acme/site.git"), {
    provider: "github",
    owner: "acme",
    repo: "site",
  });
  assert.deepEqual(parseGitRemote("git@gitlab.com:group/sub/repo.git"), {
    provider: "gitlab",
    owner: "group/sub",
    repo: "repo",
  });
  assert.deepEqual(parseGitRemote("ssh://git@code.example.com/acme/app"), {
    provider: "code.example.com",
    owner: "acme",
    repo: "app",
  });
  assert.equal(parseGitRemote("/local/repo"), null);
  assert.equal(deriveAppName("/tmp/My Cool_App!"), "my-cool-app");
  assert.equal(deriveAppName("/tmp/krova-demo"), "app-demo");
});

// ── End to end against a fake app-platform API ──────────────────────────────

interface FakeDomain {
  id: string;
  appId: string;
  hostname: string;
  kind: "default" | "custom";
  isPrimary: boolean;
  status: string;
  url: string;
  port: number | null;
  renameCount: number;
  renamedAt: string | null;
  createdAt: string;
}

interface FakeApp {
  id: string;
  name: string;
  kind: string;
  status: string;
  health: null;
  revision: number;
  projectId: string;
  projectName: string;
  projectSlug: string;
  defaultUrl: string;
  hostnames: string[];
  sourceSummary: string;
  updatedAt: string;
  createdAt: string;
  source?: Record<string, unknown>;
  envKeys?: Array<{ key: string; secret: boolean; updatedAt: string }>;
  domains?: FakeDomain[];
  [key: string]: unknown;
}

let api: MockApi;
let requests: Array<{ method: string; path: string; body: unknown }> = [];
let projects: Array<Record<string, unknown>> = [];
let apps: FakeApp[] = [];
let deployments: Array<Record<string, unknown>> = [];
let env: Record<string, string> = {};
let envMeta: Record<string, { secret: boolean; scope: string }> = {};
let sharedEnv: Record<string, { value: string; secret: boolean; scope: string; description: string | null }> = {};
let mounts: Array<Record<string, unknown>> = [];
let backups: Array<Record<string, unknown>> = [];
let policies: Array<Record<string, unknown>> = [];
let previews: Array<Record<string, unknown>> = [];
let spendCap = {
  usageBasedScalingEnabled: false,
  spendCapUsd: 25,
  usageUsedUsd: 1,
  state: "scaling_off",
  alertsPct: [],
  carryForwardUsd: 0.5,
};
let counters = new Map<string, number>();
const newId = (prefix: string) => {
  const next = (counters.get(prefix) ?? 0) + 1;
  counters.set(prefix, next);
  return `${prefix}_${next}`;
};
const now = "2026-12-29T00:00:00.000Z";

function reset(): void {
  requests = [];
  counters = new Map<string, number>();
  projects = [
    {
      id: "prj_default",
      name: "Default",
      slug: "default",
      description: null,
      isDefault: true,
      counts: { apps: 0, databases: 0, compose: 0, services: 0 },
      createdAt: now,
      updatedAt: now,
    },
  ];
  apps = [];
  deployments = [];
  env = {};
  envMeta = {};
  sharedEnv = {};
  mounts = [];
  backups = [];
  policies = [];
  previews = [];
  spendCap = {
    usageBasedScalingEnabled: false,
    spendCapUsd: 25,
    usageUsedUsd: 1,
    state: "scaling_off",
    alertsPct: [],
    carryForwardUsd: 0.5,
  };
}

function addApp(partial: Partial<FakeApp> & { name: string; projectId?: string }): FakeApp {
  const { name, ...rest } = partial;
  const project =
    projects.find((p) => p.id === partial.projectId) ??
    projects.find((p) => (p as { isDefault?: boolean }).isDefault) ??
    projects[0]!;
  const id = partial.id ?? newId("app");
  const app = {
    id,
    name,
    kind: "app",
    status: "stopped",
    health: null,
    revision: 1,
    projectId: project.id as string,
    projectName: project.name as string,
    projectSlug: project.slug as string,
    defaultUrl: `https://${name}.a00.2sc.dev`,
    hostnames: [`${name}.a00.2sc.dev`],
    sourceSummary: partial.source?.type === "git" ? "github:acme/site" : "nginx:1.27",
    updatedAt: now,
    createdAt: now,
    envKeys: [],
    domains: [],
    ...rest,
  } as FakeApp;
  apps.push(app);
  return app;
}

function envKeysOf(): Array<{ key: string; scope: string; secret: boolean; updatedAt: string }> {
  return Object.keys(env).map((key) => ({
    key,
    scope: envMeta[key]?.scope ?? "runtime",
    secret: envMeta[key]?.secret ?? /SECRET|TOKEN|PASSWORD|KEY/.test(key),
    updatedAt: now,
  }));
}

function sharedEnvKeys() {
  return Object.entries(sharedEnv)
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([key, v]) => ({
      key,
      scope: v.scope,
      secret: v.secret,
      description: v.description,
      updatedAt: now,
    }));
}

function handle(req: Parameters<Parameters<MockApi["on"]>[0]>[0], res: Parameters<Parameters<MockApi["on"]>[0]>[1], bodyText: string) {
  const url = new URL(req.url ?? "", "http://x");
  const method = req.method ?? "GET";
  const body = bodyText ? (JSON.parse(bodyText) as Record<string, unknown>) : undefined;
  const path = url.pathname.replace(/^\/api\/v1\/spaces\/space_1/, "");
  requests.push({ method, path: path + url.search, body });

  const ok = (payload: unknown, status = 200) => json(res, status, payload);

  if (method === "GET" && path === "/projects") {
    return ok({ items: projects, nextCursor: null });
  }
  if (method === "POST" && path === "/projects") {
    const project = {
      id: newId("prj"),
      name: String(body?.name ?? ""),
      slug: String(body?.slug ?? String(body?.name ?? "").toLowerCase().replace(/\s+/g, "-")),
      description: body?.description ?? null,
      isDefault: false,
      counts: { apps: 0, databases: 0, compose: 0, services: 0 },
      createdAt: now,
      updatedAt: now,
    };
    projects.push(project);
    return ok({ project }, 201);
  }
  const projectMatch = /^\/projects\/([^/]+)$/.exec(path);
  if (projectMatch) {
    const project = projects.find((p) => p.id === projectMatch[1]);
    if (!project) return ok({ error: "not found", code: "project_not_found" }, 404);
    if (method === "GET") return ok(project);
    if (method === "PATCH") {
      Object.assign(project, body, { updatedAt: now });
      return ok(project);
    }
    if (method === "DELETE") {
      projects = projects.filter((p) => p !== project);
      return ok({ deleted: true, id: project.id });
    }
  }
  const projectDeploy = /^\/projects\/([^/]+)\/templates\/([^/]+)\/deploy$/.exec(path);
  if (method === "POST" && projectDeploy) {
    deployments.push({ id: "run_1" });
    return ok(
      { templateRunId: "run_1", projectId: projectDeploy[1], state: "queued", links: {} },
      202,
    );
  }
  const templateRunAction = /^\/template-runs\/([^/]+)\/(retry|cancel)$/.exec(path);
  if (method === "POST" && templateRunAction) {
    if (templateRunAction[2] === "cancel") {
      if (body?.confirm !== true) {
        return ok({ error: "confirm required", code: "confirmation_required" }, 409);
      }
      return ok({ templateRunId: templateRunAction[1], state: "cancelled" }, 202);
    }
    return ok({ templateRunId: templateRunAction[1], state: "deploying", attempt: 2 }, 202);
  }
  const templateRunMatch = /^\/template-runs\/([^/]+)$/.exec(path);
  if (method === "GET" && templateRunMatch) {
    return ok({
      id: templateRunMatch[1],
      projectId: "prj_default",
      templateSlug: "postgres",
      templateVersion: "1",
      state: "succeeded",
      attempt: 1,
      services: [{ serviceKey: "db", kind: "app", name: "db", appId: "app_db", status: "running" }],
      error: null,
      createdBy: null,
      startedAt: now,
      finishedAt: now,
      createdAt: now,
    });
  }
  if (method === "GET" && path === "/templates") {
    return ok({
      items: [
        {
          slug: "postgres",
          name: "Postgres",
          version: 1,
          category: "database",
          summary: "Postgres database",
          icon: null,
          tags: [],
          requires: { vcpu: 1, ramMb: 2048, diskGb: 10 },
          serviceCount: 1,
          services: [],
          fitsCurrentCube: true,
        },
      ],
      nextCursor: null,
    });
  }
  if (method === "GET" && /^\/templates\/[^/]+$/.test(path)) {
    return ok({
      slug: "postgres",
      name: "Postgres",
      version: 1,
      category: "database",
      summary: "Postgres database",
      description: "Postgres database",
      icon: null,
      tags: [],
      requires: { vcpu: 1, ramMb: 2048, diskGb: 10 },
      serviceCount: 1,
      services: [{ key: "db", kind: "database", engine: "postgres", port: 5432 }],
      inputs: { password: { required: true } },
      readyForCube: {},
    });
  }
  if (method === "GET" && path === "/apps/usage") {
    return ok({
      period: "2026-12",
      month: "2026-12",
      hoursSoFar: 12,
      sold: { vcpus: 2, ramMb: 4096, diskGb: 20 },
      base: {},
      included: { vcpuHours: 12, ramGbHours: 24, diskGbHours: 120 },
      realUsage: {},
      ratesVersion: "v2",
      ceilings: {},
      subtotalOverageUsd: 1.25,
      baseUsd: 5,
      estimatedTotalUsd: 6.25,
      cap: {
        usageBasedScalingEnabled: spendCap.usageBasedScalingEnabled,
        spendCapUsd: spendCap.spendCapUsd,
        usageUsedUsd: spendCap.usageUsedUsd,
        usedPct: 4,
        state: spendCap.state,
        alertsFiredPct: [],
        carryForwardUsd: 0.5,
      },
    });
  }
  if (path === "/cube/spend-cap") {
    if (method === "GET") return ok(spendCap);
    if (method === "PUT") {
      const capUsd = Number(body?.spendCapUsd ?? body?.capUsd ?? spendCap.spendCapUsd);
      spendCap = { ...spendCap, spendCapUsd: capUsd };
      return ok(spendCap);
    }
  }
  if (method === "PATCH" && path === "/cube/usage-scaling") {
    spendCap = {
      ...spendCap,
      usageBasedScalingEnabled: Boolean(body?.enabled),
      ...(typeof body?.spendCapUsd === "number" ? { spendCapUsd: body.spendCapUsd } : {}),
      state: body?.enabled ? "ok" : "scaling_off",
    };
    return ok(spendCap);
  }
  if (method === "GET" && path === "/cube/capacity") {
    return ok({
      current: { vcpus: 1, ramMb: 2048, diskGb: 10 },
      included: { vcpus: 1, ramMb: 2048, diskGb: 10 },
      autoScaled: { vcpus: 0, ramMb: 0, diskGb: 0 },
      autoScale: {
        enabled: spendCap.usageBasedScalingEnabled,
        state: spendCap.usageBasedScalingEnabled ? "observing" : "disabled",
        limitedByCap: false,
        lastChangeAt: null,
        pausedReason: null,
        restartScheduled: null,
      },
      usage: {},
      limits: {},
      estimate: { hourlyUsd: 0, monthUsd: 5 },
      historyHref: "/api/v1/spaces/space_1/cube/capacity/history",
    });
  }
  if (path === "/apps") {
    if (method === "GET") {
      let items = apps;
      const name = url.searchParams.get("name");
      const kind = url.searchParams.get("kind");
      const projectId = url.searchParams.get("projectId");
      if (name) items = items.filter((a) => a.name.toLowerCase() === name.toLowerCase());
      if (kind) items = items.filter((a) => a.kind === kind);
      if (projectId) items = items.filter((a) => a.projectId === projectId);
      return ok({ items, nextCursor: null });
    }
    if (method === "POST") {
      const name = String(body?.name ?? "");
      if (apps.some((a) => a.name.toLowerCase() === name.toLowerCase())) {
        return ok({ error: "exists", code: "app_exists" }, 409);
      }
      const app = addApp({
        name,
        kind: String(body?.kind ?? "app"),
        projectId: body?.projectId as string | undefined,
        source: (body?.source as Record<string, unknown>) ?? { type: "image", image: "nginx:1.27" },
        ...(body?.engine ? { sourceSummary: String(body.engine) } : {}),
      });
      if (Array.isArray(body?.envKeys)) {
        app.envKeys = (body.envKeys as Array<{ key: string }>).map((e) => ({
          key: e.key,
          secret: false,
          updatedAt: now,
        }));
      }
      // A created database app gets its own default URL; apps get the label URL.
      return ok(app, 201);
    }
  }
  const appMatch = /^\/apps\/([^/]+)$/.exec(path);
  if (appMatch) {
    const app = apps.find((a) => a.id === appMatch[1]);
    if (!app) return ok({ error: "not found", code: "app_not_found" }, 404);
    if (method === "GET") return ok(app);
    if (method === "PATCH") {
      if (body?.name === "conflict") {
        return ok(
          { error: "revision conflict", code: "revision_conflict", currentRevision: app.revision + 5 },
          409,
        );
      }
      if (body?.revision !== undefined && body.revision !== app.revision) {
        return ok(
          { error: "revision conflict", code: "revision_conflict", currentRevision: app.revision },
          409,
        );
      }
      if (body?.source) app.source = body.source as Record<string, unknown>;
      if (body?.name !== undefined) app.name = String(body.name);
      if (body?.projectId !== undefined) app.projectId = String(body.projectId);
      if (body?.port !== undefined) app.port = body.port;
      if (body?.limits !== undefined) app.limits = body.limits;
      if (body?.restartPolicy !== undefined) app.restartPolicy = body.restartPolicy;
      if (body?.labels !== undefined) app.labels = body.labels;
      if (body?.autoDeploy !== undefined) app.autoDeploy = body.autoDeploy;
      if (body?.preview !== undefined) app.preview = body.preview;
      app.revision += 1;
      app.updatedAt = now;
      return ok({ ...app, applied: false, note: "Changes take effect on the next deployment." });
    }
    if (method === "DELETE") {
      if (app.status === "running" && !url.searchParams.get("force")) {
        return ok({ error: "app not stopped", code: "app_not_stopped" }, 409);
      }
      apps = apps.filter((a) => a !== app);
      return ok({ deleted: true, id: app.id, backupsKept: backups.length });
    }
  }
  const appAction = /^\/apps\/([^/]+)\/(start|stop|restart)$/.exec(path);
  if (method === "POST" && appAction) {
    const app = apps.find((a) => a.id === appAction[1]);
    if (!app) return ok({ error: "not found", code: "app_not_found" }, 404);
    const action = appAction[2];
    app.status = action === "stop" ? "stopped" : "running";
    return ok(
      { appId: app.id, state: action === "stop" ? "stopping" : action === "restart" ? "restarting" : "starting" },
      202,
    );
  }
  const appDeployments = /^\/apps\/([^/]+)\/deployments$/.exec(path);
  if (appDeployments) {
    const app = apps.find((a) => a.id === appDeployments[1]);
    if (!app) return ok({ error: "not found", code: "app_not_found" }, 404);
    if (method === "GET") {
      return ok({ items: deployments.filter((d) => d.appId === app.id), nextCursor: null });
    }
    if (method === "POST") {
      const id = newId("dep");
      const deployment = {
        id,
        appId: app.id,
        appName: app.name,
        status: "queued",
        phase: "queued",
        source: body?.source ?? {},
        message: body?.message ?? null,
        timings: { queuedAt: now, startedAt: null, finishedAt: null },
        error: null,
        releaseId: null,
        createdAt: now,
      };
      deployments.push(deployment);
      app.status = "deploying";
      return ok(
        { deploymentId: id, appId: app.id, status: "queued", phase: "queued", createdAt: now },
        202,
      );
    }
  }
  if (method === "GET" && path === "/deployments") {
    let items = deployments;
    const appFilter = url.searchParams.get("app");
    const statusFilter = url.searchParams.get("status");
    if (appFilter) items = items.filter((d) => d.appId === appFilter);
    if (statusFilter) items = items.filter((d) => d.status === statusFilter);
    return ok({ items, nextCursor: null });
  }
  const deploymentCancel = /^\/deployments\/([^/]+)\/cancel$/.exec(path);
  if (method === "POST" && deploymentCancel) {
    const deployment = deployments.find((d) => d.id === deploymentCancel[1]);
    if (!deployment) return ok({ error: "not found", code: "deployment_not_found" }, 404);
    deployment.status = "cancelled";
    deployment.phase = "cancelled";
    return ok({ deploymentId: deployment.id, status: "cancelled" }, 202);
  }
  const deploymentMatch = /^\/deployments\/([^/]+)$/.exec(path);
  if (method === "GET" && deploymentMatch) {
    const deployment = deployments.find((d) => d.id === deploymentMatch[1]);
    if (!deployment) return ok({ error: "not found", code: "deployment_not_found" }, 404);
    if (deployment.status === "queued") {
      deployment.status = "succeeded";
      deployment.phase = "done";
      const app = apps.find((a) => a.id === deployment.appId);
      if (app) app.status = "running";
    }
    return ok({
      ...deployment,
      ...(deployment.steps ? {} : { steps: [{ key: "publish", label: "Publish", state: "done" }] }),
      verify: null,
    });
  }
  const buildLogsMatch = /^\/deployments\/([^/]+)\/build-logs$/.exec(path);
  if (method === "GET" && buildLogsMatch) {
    return ok({
      deploymentId: buildLogsMatch[1],
      buildId: "bld_1",
      stream: "build",
      lines: [{ line: 1, at: now, text: "Cloning repository..." }],
      truncated: false,
      nextAfterLine: 1,
      totalBytes: 22,
      complete: true,
      retentionHours: 720,
    });
  }
  const logsMatch = /^\/deployments\/([^/]+)\/logs$/.exec(path);
  if (method === "GET" && logsMatch) {
    return ok({
      deploymentId: logsMatch[1],
      lines: [
        { line: 1, at: now, stream: "deploy", text: "Building image..." },
        { line: 2, at: now, stream: "deploy", text: "Deployment succeeded" },
      ],
      truncated: false,
      nextAfterLine: 2,
    });
  }
  const appLogsMatch = /^\/apps\/([^/]+)\/logs$/.exec(path);
  if (method === "GET" && appLogsMatch) {
    const app = apps.find((a) => a.id === appLogsMatch[1]);
    if (!app) return ok({ error: "not found", code: "app_not_found" }, 404);
    const afterLine = Number(url.searchParams.get("afterLine") ?? 0);
    const lines = [
      { line: 1, at: now, stream: "stdout", service: "web", text: "app listening on :3000" },
      { line: 2, at: now, stream: "stderr", service: "web", text: "app warning" },
    ].filter((line) => line.line > afterLine);
    return ok({
      appId: app.id,
      lines,
      nextLine: 3,
      oldestLine: 1,
      newestLine: 2,
      maxLine: 2,
      reset: false,
      truncated: false,
      done: true,
      retentionHours: 24,
    });
  }
  const appPortsMatch = /^\/apps\/([^/]+)\/ports$/.exec(path);
  if (method === "GET" && appPortsMatch) {
    return ok({
      items: [
        { id: "port_1", containerPort: 3000, service: "web", primary: true, protocol: "tcp", expose: true },
      ],
      nextCursor: null,
    });
  }
  const appPreviews = /^\/apps\/([^/]+)\/previews$/.exec(path);
  if (appPreviews) {
    const app = apps.find((a) => a.id === appPreviews[1]);
    if (!app) return ok({ error: "not found", code: "app_not_found" }, 404);
    if (method === "GET") {
      return ok({ items: previews.filter((p) => p.baseAppId === app.id), nextCursor: null });
    }
    if (method === "POST") {
      const preview = {
        id: newId("prv"),
        baseAppId: app.id,
        ref: String(body?.ref ?? ""),
        refType: String(body?.refType ?? "branch"),
        status: "deploying",
        hostname: "prv.a00.2sc.dev",
        link: { id: "pl_1", state: "ready", expiresAt: now, updatedAt: now },
        expiresAt: now,
        createdAt: now,
        readyAt: null,
        deployment: null,
      };
      previews.push(preview);
      return ok({ preview, link: "https://prv.a00.2sc.dev/?krova_token=secret" }, 201);
    }
  }
  const previewOne = /^\/apps\/previews\/([^/]+)$/.exec(path);
  if (previewOne) {
    const preview = previews.find((p) => p.id === previewOne[1]);
    if (!preview) return ok({ error: "not found", code: "preview_not_found" }, 404);
    if (method === "GET") return ok({ preview });
    if (method === "DELETE") {
      previews = previews.filter((p) => p !== preview);
      return ok({ deleted: true, id: preview.id });
    }
  }
  const envExportMatch = /^\/apps\/([^/]+)\/env\/export$/.exec(path);
  if (envExportMatch) {
    const app = apps.find((a) => a.id === envExportMatch[1]);
    if (!app) return ok({ error: "not found", code: "app_not_found" }, 404);
    if (method === "GET") {
      const format = url.searchParams.get("format") ?? "dotenv";
      const keys = envKeysOf();
      return ok({
        appId: app.id,
        format,
        content:
          format === "json"
            ? JSON.stringify(Object.fromEntries(keys.map((k) => [k.key, ""])), null, 2)
            : keys.map((k) => `${k.key}=`).join("\n"),
        keys,
      });
    }
  }
  const envMatch = /^\/apps\/([^/]+)\/env$/.exec(path);
  if (envMatch) {
    const app = apps.find((a) => a.id === envMatch[1]);
    if (!app) return ok({ error: "not found", code: "app_not_found" }, 404);
    if (method === "GET") {
      return ok({
        appId: app.id,
        revision: app.revision,
        keys: envKeysOf(),
        redeployRequired: true,
      });
    }
    if (method === "PUT") {
      const set = (body?.set ?? {}) as Record<string, string>;
      const unset = Array.isArray(body?.unset) ? (body.unset as string[]) : [];
      for (const [key, value] of Object.entries(set)) env[key] = value;
      for (const key of unset) {
        delete env[key];
        delete envMeta[key];
      }
      if (typeof body?.secret === "boolean") {
        for (const key of Object.keys(set)) {
          envMeta[key] = {
            secret: body.secret,
            scope: envMeta[key]?.scope ?? "runtime",
          };
        }
      }
      if (typeof body?.scope === "string") {
        for (const key of Object.keys(set)) {
          envMeta[key] = {
            secret: envMeta[key]?.secret ?? /SECRET|TOKEN|PASSWORD|KEY/.test(key),
            scope: body.scope,
          };
        }
      }
      if (body?.secretFlags && typeof body.secretFlags === "object") {
        for (const [key, flag] of Object.entries(body.secretFlags as Record<string, boolean>)) {
          envMeta[key] = {
            secret: flag,
            scope: envMeta[key]?.scope ?? "runtime",
          };
        }
      }
      if (body?.scopeFlags && typeof body.scopeFlags === "object") {
        for (const [key, scope] of Object.entries(body.scopeFlags as Record<string, string>)) {
          envMeta[key] = {
            secret: envMeta[key]?.secret ?? /SECRET|TOKEN|PASSWORD|KEY/.test(key),
            scope,
          };
        }
      }
      app.envKeys = envKeysOf();
      return ok({
        appId: app.id,
        applied: { set: Object.keys(set), unset },
        keys: envKeysOf(),
        redeployRequired: true,
      });
    }
  }
  if (path === "/env") {
    if (method === "GET") {
      return ok({ spaceId: "space_1", keys: sharedEnvKeys(), redeployRequired: true });
    }
    if (method === "PUT") {
      const set = (body?.set ?? {}) as Record<string, string>;
      const unset = Array.isArray(body?.unset) ? (body.unset as string[]) : [];
      for (const [key, value] of Object.entries(set)) {
        const current = sharedEnv[key];
        sharedEnv[key] = {
          value,
          secret:
            (body?.secretFlags as Record<string, boolean> | undefined)?.[key] ??
            (typeof body?.secret === "boolean" ? body.secret : undefined) ??
            current?.secret ??
            /SECRET|TOKEN|PASSWORD|KEY/.test(key),
          scope:
            (body?.scopeFlags as Record<string, string> | undefined)?.[key] ??
            (typeof body?.scope === "string" ? body.scope : undefined) ??
            current?.scope ??
            "runtime",
          description: current?.description ?? null,
        };
      }
      for (const key of unset) delete sharedEnv[key];
      if (body?.descriptions && typeof body.descriptions === "object") {
        for (const [key, value] of Object.entries(body.descriptions as Record<string, string | null>)) {
          if (sharedEnv[key]) sharedEnv[key].description = value;
        }
      }
      return ok({
        spaceId: "space_1",
        applied: { set: Object.keys(set), unset },
        keys: sharedEnvKeys(),
        redeployRequired: true,
      });
    }
  }
  const mountsMatch = /^\/apps\/([^/]+)\/mounts$/.exec(path);
  if (mountsMatch) {
    const app = apps.find((a) => a.id === mountsMatch[1]);
    if (!app) return ok({ error: "not found", code: "app_not_found" }, 404);
    if (method === "GET") {
      return ok({ items: mounts.filter((m) => m.appId === app.id), nextCursor: null });
    }
    if (method === "POST") {
      const mount = {
        id: newId("mnt"),
        appId: app.id,
        kind: body?.kind,
        name: body?.name ?? null,
        mountPath: body?.mountPath,
        hostPath: body?.path ?? body?.hostPath ?? null,
        content: body?.content ?? null,
        readOnly: body?.readOnly ?? body?.kind === "file",
        sizeLimitMb: body?.sizeLimitMb ?? null,
        backup: body?.kind === "volume" ? { enabled: true, lastRunAt: null, policyId: "pol_1" } : null,
        createdAt: now,
        updatedAt: now,
      };
      mounts.push(mount);
      return ok({ mount }, 201);
    }
  }
  const mountOne = /^\/apps\/([^/]+)\/mounts\/([^/]+)$/.exec(path);
  if (mountOne) {
    const mount = mounts.find((m) => m.appId === mountOne[1] && m.id === mountOne[2]);
    if (!mount) return ok({ error: "not found", code: "mount_not_found" }, 404);
    if (method === "PATCH") {
      if (body?.mountPath !== undefined) mount.mountPath = body.mountPath;
      if (body?.name !== undefined) mount.name = body.name;
      if (body?.path !== undefined) {
        if (mount.kind === "file") mount.name = body.path;
        else mount.hostPath = body.path;
      }
      if (body?.content !== undefined) mount.content = body.content;
      if (body?.readOnly !== undefined) mount.readOnly = body.readOnly;
      if (body?.sizeLimitMb !== undefined) mount.sizeLimitMb = body.sizeLimitMb;
      mount.updatedAt = now;
      return ok({ mount });
    }
    if (method === "DELETE") {
      if (body?.confirm !== true) {
        return ok({ error: "confirm required", code: "confirmation_required" }, 400);
      }
      mounts = mounts.filter((m) => m !== mount);
      return ok({ deleted: true, id: mount.id as string });
    }
  }
  const volumesMatch = /^\/apps\/([^/]+)\/volumes$/.exec(path);
  if (method === "GET" && volumesMatch) {
    const app = apps.find((a) => a.id === volumesMatch[1]);
    if (!app) return ok({ error: "not found", code: "app_not_found" }, 404);
    return ok({
      items: mounts.filter((m) => m.appId === app.id && m.kind === "volume"),
      nextCursor: null,
    });
  }
  const buildEstimate = /^\/apps\/([^/]+)\/build-estimate$/.exec(path);
  if (method === "GET" && buildEstimate) {
    return ok({
      estimateMb: 7600,
      source: "table",
      version: 1,
      detected: { builder: "railpack", framework: "nextjs", lockfileMb: 3.2 },
      availableMb: 6144,
      buildLease: { vcpus: 4, ramMb: 8192, diskGb: 40 },
      capState: {
        appActive: 0,
        workspaceActive: 0,
        appLimit: 1,
        workspaceLimit: 3,
        cacheAvailable: true,
      },
      note: "Estimate from the repository type and lockfile size.",
    });
  }
  const buildCachePurge = /^\/apps\/([^/]+)\/build-cache\/purge$/.exec(path);
  if (method === "POST" && buildCachePurge) {
    return ok({ appId: buildCachePurge[1], state: "purging", jobId: "job_cache" }, 202);
  }
  const domainsMatch = /^\/apps\/([^/]+)\/domains$/.exec(path);
  if (domainsMatch) {
    const app = apps.find((a) => a.id === domainsMatch[1]);
    if (!app) return ok({ error: "not found", code: "app_not_found" }, 404);
    if (method === "GET") return ok({ items: app.domains ?? [], nextCursor: null });
    if (method === "POST") {
      const domain: FakeDomain = {
        id: newId("dom"),
        appId: app.id,
        hostname: String(body?.hostname ?? ""),
        kind: "custom",
        isPrimary: false,
        status: "pending_dns",
        url: `https://${String(body?.hostname ?? "")}`,
        port: (body?.port as number | undefined) ?? null,
        renameCount: 0,
        renamedAt: null,
        createdAt: now,
      };
      app.domains = [...(app.domains ?? []), domain];
      return ok(
        {
          domain,
          records: [{ type: "CNAME", name: domain.hostname, value: "cube.a00.2sc.dev" }],
        },
        201,
      );
    }
  }
  const domainVerify = /^\/apps\/([^/]+)\/domains\/([^/]+)\/verify$/.exec(path);
  if (method === "POST" && domainVerify) {
    const app = apps.find((a) => a.id === domainVerify[1]);
    if (!app) return ok({ error: "not found", code: "app_not_found" }, 404);
    const domain = (app.domains ?? []).find((d) => d.id === domainVerify[2]);
    if (!domain) return ok({ error: "not found", code: "domain_not_found" }, 404);
    return ok({ domainId: domain.id, status: "pending" }, 202);
  }
  const domainDelete = /^\/apps\/([^/]+)\/domains\/([^/]+)$/.exec(path);
  if (method === "DELETE" && domainDelete) {
    const app = apps.find((a) => a.id === domainDelete[1]);
    if (!app) return ok({ error: "not found", code: "app_not_found" }, 404);
    app.domains = (app.domains ?? []).filter((d) => d.id !== domainDelete[2]);
    return ok({ deleted: true, id: domainDelete[2] });
  }
  const backupsMatch = /^\/apps\/([^/]+)\/backups$/.exec(path);
  if (backupsMatch) {
    const app = apps.find((a) => a.id === backupsMatch[1]);
    if (!app) return ok({ error: "not found", code: "app_not_found" }, 404);
    if (method === "GET") return ok({ items: backups, nextCursor: null });
    if (method === "POST") {
      const backup = {
        id: newId("bkp"),
        appId: app.id,
        appName: app.name,
        status: "queued",
        targetKind: body?.targetKind ?? "volume_archive",
        policyId: null,
        destinationId: body?.destinationId ?? null,
        sizeBytes: null,
        createdAt: now,
        startedAt: null,
        finishedAt: null,
        expiresAt: null,
        error: null,
      };
      backups.push(backup);
      return ok({ backupId: backup.id, status: "queued" }, 202);
    }
  }
  const backupRestore = /^\/apps\/([^/]+)\/backups\/([^/]+)\/restore$/.exec(path);
  if (method === "POST" && backupRestore) {
    return ok({ restoreId: "rs_1", status: "queued" }, 202);
  }
  const backupDownload = /^\/apps\/([^/]+)\/backups\/([^/]+)\/download$/.exec(path);
  if (method === "GET" && backupDownload) {
    return ok({
      url: `https://storage.example/${backupDownload[2]}.age`,
      expiresAt: "2026-12-29T00:15:00.000Z",
      filename: `web-volume-20261229-${backupDownload[2]}.age`,
      sizeBytes: 2048,
    });
  }
  const backupLog = /^\/apps\/([^/]+)\/backups\/([^/]+)\/log$/.exec(path);
  if (method === "GET" && backupLog) {
    return ok({
      backupId: backupLog[2],
      lines: [
        { sequence: 1, level: "info", message: "backup started", createdAt: now },
        { sequence: 2, level: "info", message: "backup finished", createdAt: now },
      ],
    });
  }
  const policyRun = /^\/apps\/([^/]+)\/backup-policies\/([^/]+)\/run$/.exec(path);
  if (method === "POST" && policyRun) {
    const backup = {
      id: "bkp_2",
      appId: policyRun[1],
      appName: "web",
      status: "queued",
      targetKind: "volume_archive",
      policyId: policyRun[2],
      destinationId: "dst_1",
      sizeBytes: null,
      createdAt: now,
    };
    backups.push(backup);
    return ok({ backupId: "bkp_2", id: "bkp_2", status: "queued" }, 202);
  }
  const backupOne = /^\/apps\/([^/]+)\/backups\/([^/]+)$/.exec(path);
  if (backupOne) {
    const backup = backups.find((b) => b.id === backupOne[2]);
    if (!backup) return ok({ error: "not found", code: "backup_not_found" }, 404);
    if (method === "GET") return ok(backup);
    if (method === "DELETE") {
      backups = backups.filter((b) => b !== backup);
      return ok({ deleted: true, id: backupOne[2] });
    }
  }
  const policiesMatch = /^\/apps\/([^/]+)\/backup-policies$/.exec(path);
  if (policiesMatch) {
    if (method === "GET") return ok({ items: policies, nextCursor: null });
    if (method === "POST") {
      const policy = {
        id: newId("pol"),
        appId: policiesMatch[1],
        destinationId: body?.destinationId,
        targetKind: body?.targetKind,
        targetVolumeId: null,
        dbService: null,
        dbEngine: null,
        cron: body?.cron,
        timezone: body?.timezone ?? null,
        keepLatestCount: null,
        keepDaily: 7,
        keepWeekly: 4,
        keepMonthly: 0,
        enabled: true,
        nextRunAt: now,
        lastRunAt: null,
        createdAt: now,
        updatedAt: now,
      };
      policies.push(policy);
      return ok({ policy }, 201);
    }
  }
  const linksMatch = /^\/apps\/([^/]+)\/links$/.exec(path);
  if (linksMatch) {
    const app = apps.find((a) => a.id === linksMatch[1]);
    if (!app) return ok({ error: "not found", code: "app_not_found" }, 404);
    if (method === "GET") {
      return ok({
        items: [
          {
            id: "lnk_1",
            databaseAppId: app.id,
            targetAppId: "app_1",
            targetAppName: "web",
            envKey: "DATABASE_URL",
            credentialVersion: 1,
            createdAt: now,
            updatedAt: now,
          },
        ],
        nextCursor: null,
      });
    }
    if (method === "POST") {
      return ok(
        {
          link: {
            id: "lnk_2",
            databaseAppId: app.id,
            targetAppId: body?.targetAppId,
            targetAppName: "web",
            envKey: body?.envKey ?? "DATABASE_URL",
            credentialVersion: 1,
            createdAt: now,
            updatedAt: now,
          },
          appliesOn: "next_deploy",
          redeployJobId: null,
        },
        201,
      );
    }
  }
  const linkOne = /^\/apps\/([^/]+)\/links\/([^/]+)$/.exec(path);
  if (method === "DELETE" && linkOne) {
    return ok({ deleted: true, id: linkOne[2] });
  }
  if (method === "GET" && path === "/backup-destinations") {
    return ok({
      items: [
        {
          id: "dst_1",
          name: "s3",
          provider: "s3",
          bucket: "b",
          region: "fra",
          endpoint: null,
          pathPrefix: null,
          encryption: "none",
          status: "verified",
          lastCheckedAt: now,
          createdAt: now,
        },
      ],
      nextCursor: null,
    });
  }
  return ok({ error: "not found" }, 404);
}

before(async () => {
  api = await startMockApi();
  api.on((req, res, bodyText) => {
    try {
      handle(req, res, bodyText);
    } catch (err) {
      json(res, 500, { error: err instanceof Error ? err.message : String(err) });
    }
  });
});

after(() => api.close());

function tmpDir(prefix = "krova-app-"): string {
  return mkdtempSync(join(tmpdir(), prefix));
}

test("krova init writes krova.toml and krova config reads it back", async () => {
  const dir = tmpDir();
  try {
    const init = await runCli(api.baseUrl, [
      "init",
      "--name",
      "demo",
      "--project",
      "shop",
      "--image",
      "nginx:1.27",
      "--dir",
      dir,
    ]);
    assert.equal(init.code, 0, init.stderr);
    const toml = readFileSync(join(dir, "krova.toml"), "utf8");
    assert.match(toml, /app = "demo"/);
    assert.match(toml, /project = "shop"/);
    assert.match(toml, /type = "image"/);
    assert.match(toml, /image = "nginx:1.27"/);

    const shown = await runCli(api.baseUrl, ["config", "--dir", dir, "--json"]);
    assert.equal(shown.code, 0, shown.stderr);
    const parsed = JSON.parse(shown.stdout);
    assert.equal(parsed.format, "toml");
    assert.equal(parsed.config.app, "demo");
    assert.equal(parsed.config.source.image, "nginx:1.27");

    const again = await runCli(api.baseUrl, ["init", "--name", "demo", "--dir", dir]);
    assert.equal(again.code, 1);
    assert.match(again.stderr, /already exists/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("krova launch creates the app, sets env, deploys, streams logs and prints the URL", async () => {
  reset();
  const dir = tmpDir();
  try {
    const run = await runCli(
      api.baseUrl,
      [
        "launch",
        "--name",
        "web",
        "--image",
        "nginx:1.27",
        "--env",
        "NODE_ENV=production",
        "--yes",
        "--dir",
        dir,
      ],
      { cwd: dir },
    );
    assert.equal(run.code, 0, run.stderr);
    assert.match(run.stdout, /Building image\.\.\./);
    assert.match(run.stdout, /Deployment dep_1 finished: succeeded/);
    assert.match(run.stdout, /URL: https:\/\/web\.a00\.2sc\.dev/);
    assert.match(run.stdout, /Open it with: krova open web/);
    assert.equal(apps.length, 1);
    assert.equal(apps[0]?.name, "web");
    assert.deepEqual(apps[0]?.source, { type: "image", image: "nginx:1.27" });
    assert.deepEqual(env, { NODE_ENV: "production" });
    const posted = requests.find((r) => r.method === "POST" && r.path === "/deployments/dep_1" || (r.method === "POST" && r.path.endsWith("/deployments")));
    assert.ok(posted);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("krova launch --no-deploy creates the app and env only; --json keeps stdout JSON", async () => {
  reset();
  const dir = tmpDir();
  try {
    writeFileSync(join(dir, ".env"), "API_SECRET=from-file\n");
    const run = await runCli(
      api.baseUrl,
      ["launch", "--name", "api", "--image", "node:22", "--no-deploy", "--json", "--dir", dir],
      { cwd: dir },
    );
    assert.equal(run.code, 0, run.stderr);
    const out = JSON.parse(run.stdout);
    assert.equal(out.app.name, "api");
    assert.equal(out.deployed, false);
    assert.deepEqual(env, { API_SECRET: "from-file" });
    assert.equal(deployments.length, 0);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("krova deploy redeploys an existing app with the requested commit", async () => {
  reset();
  addApp({ name: "web", status: "running" });
  const run = await runCli(api.baseUrl, ["deploy", "web", "--commit", "abc123", "--json"]);
  assert.equal(run.code, 0, run.stderr);
  const out = JSON.parse(run.stdout);
  assert.equal(out.deployment.status, "succeeded");
  const post = requests.find((r) => r.method === "POST" && r.path === "/apps/app_1/deployments");
  assert.deepEqual(post?.body, { source: { commit: "abc123" } });
});

test("krova apps list/get/status/open/stop/destroy work on the app platform", async () => {
  reset();
  addApp({ name: "web", status: "running" });
  const list = await runCli(api.baseUrl, ["apps", "list"]);
  assert.equal(list.code, 0, list.stderr);
  assert.match(list.stdout, /app_1\s+web\s+app\s+running/);

  const get = await runCli(api.baseUrl, ["apps", "get", "web", "--json"]);
  assert.equal(get.code, 0, get.stderr);
  assert.equal(JSON.parse(get.stdout).name, "web");

  const status = await runCli(api.baseUrl, ["apps", "status", "web"]);
  assert.equal(status.code, 0, status.stderr);
  assert.match(status.stdout, /App\s+web \(app_1\)/);
  assert.match(status.stdout, /Latest deployment/);

  const open = await runCli(api.baseUrl, ["apps", "open", "web", "--no-browser"]);
  assert.equal(open.code, 0, open.stderr);
  assert.equal(open.stdout.trim(), "https://web.a00.2sc.dev");

  const stop = await runCli(api.baseUrl, ["apps", "stop", "web", "--yes"]);
  assert.equal(stop.code, 0, stop.stderr);
  assert.match(stop.stdout, /App web is stopping/);

  const destroy = await runCli(api.baseUrl, ["apps", "destroy", "web", "--yes", "--force"]);
  assert.equal(destroy.code, 0, destroy.stderr);
  assert.match(destroy.stdout, /Deleted app web \(app_1\)/);
  assert.equal(apps.length, 0);
});

test("krova env set/list/unset/import", async () => {
  reset();
  addApp({ name: "web" });
  const set = await runCli(api.baseUrl, ["env", "set", "API_KEY", "secret-value", "-a", "web"]);
  assert.equal(set.code, 0, set.stderr);
  assert.equal(env.API_KEY, "secret-value");
  assert.doesNotMatch(set.stdout, /secret-value/);

  const list = await runCli(api.baseUrl, ["env", "list", "-a", "web"]);
  assert.equal(list.code, 0, list.stderr);
  assert.match(list.stdout, /API_KEY/);
  assert.doesNotMatch(list.stdout, /secret-value/);

  const dir = tmpDir();
  try {
    writeFileSync(join(dir, "prod.env"), "DB_PASSWORD=from-file\n");
    const imported = await runCli(api.baseUrl, ["env", "import", join(dir, "prod.env"), "-a", "web"], {
      cwd: dir,
    });
    assert.equal(imported.code, 0, imported.stderr);
    assert.equal(env.DB_PASSWORD, "from-file");
    assert.doesNotMatch(imported.stdout, /from-file/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }

  const unset = await runCli(api.baseUrl, ["env", "unset", "API_KEY", "-a", "web"]);
  assert.equal(unset.code, 0, unset.stderr);
  assert.equal("API_KEY" in env, false);
});

test("krova env export prints a names-only template without values", async () => {
  reset();
  addApp({ name: "web" });
  const set = await runCli(api.baseUrl, ["env", "set", "API_TOKEN", "super-secret", "-a", "web"]);
  assert.equal(set.code, 0, set.stderr);

  const dotenv = await runCli(api.baseUrl, ["env", "export", "-a", "web"]);
  assert.equal(dotenv.code, 0, dotenv.stderr);
  assert.match(dotenv.stdout, /^API_TOKEN=$/m);
  assert.doesNotMatch(dotenv.stdout, /super-secret/);

  const jsonOut = await runCli(api.baseUrl, [
    "env",
    "export",
    "-a",
    "web",
    "--format",
    "json",
  ]);
  assert.equal(jsonOut.code, 0, jsonOut.stderr);
  const parsed = JSON.parse(jsonOut.stdout) as Record<string, string>;
  assert.deepEqual(parsed, { API_TOKEN: "" });

  const bad = await runCli(api.baseUrl, ["env", "export", "-a", "web", "--format", "yaml"]);
  assert.notEqual(bad.code, 0);
  assert.match(bad.stderr, /--format must be dotenv or json/);
});

test("krova apps previews create sends a pull request ref and commit SHA", async () => {
  reset();
  addApp({ name: "web", status: "running" });
  const sha = "b".repeat(40);
  const created = await runCli(api.baseUrl, [
    "apps",
    "previews",
    "create",
    "web",
    "--ref",
    "42",
    "--ref-type",
    "pr",
    "--commit-sha",
    sha,
    "--json",
  ]);
  assert.equal(created.code, 0, created.stderr);
  const post = requests.find((r) => r.method === "POST" && r.path === "/apps/app_1/previews");
  assert.deepEqual(post?.body, { ref: "42", refType: "pr", commitSha: sha });

  const bad = await runCli(api.baseUrl, [
    "apps",
    "previews",
    "create",
    "web",
    "--ref",
    "42",
    "--ref-type",
    "pr",
    "--commit-sha",
    "not-a-sha",
  ]);
  assert.notEqual(bad.code, 0);
  assert.match(bad.stderr, /--commit-sha must be a 40-character hex commit SHA/);
});

test("krova domains add/list/remove for an app prints the CNAME record", async () => {
  reset();
  addApp({ name: "web" });
  const add = await runCli(api.baseUrl, ["domains", "add", "example.com", "--app", "web"]);
  assert.equal(add.code, 0, add.stderr);
  assert.match(add.stdout, /Attached example\.com/);
  assert.match(add.stdout, /CNAME\s+example\.com\s+->\s+cube\.a00\.2sc\.dev/);

  const list = await runCli(api.baseUrl, ["domains", "list", "--app", "web"]);
  assert.equal(list.code, 0, list.stderr);
  assert.match(list.stdout, /example\.com\s+custom\s+pending_dns/);

  const remove = await runCli(api.baseUrl, ["domains", "remove", "example.com", "--app", "web"]);
  assert.equal(remove.code, 0, remove.stderr);
  assert.match(remove.stdout, /Detached example\.com from web/);
  assert.equal(apps[0]?.domains?.length, 0);
});

test("krova projects list/create/get/update/delete", async () => {
  reset();
  const list = await runCli(api.baseUrl, ["projects", "list"]);
  assert.equal(list.code, 0, list.stderr);
  assert.match(list.stdout, /Default/);

  const create = await runCli(api.baseUrl, ["projects", "create", "Shop", "--slug", "shop"]);
  assert.equal(create.code, 0, create.stderr);
  assert.match(create.stdout, /Created project Shop/);

  const get = await runCli(api.baseUrl, ["projects", "get", "shop"]);
  assert.equal(get.code, 0, get.stderr);
  assert.match(get.stdout, /Shop/);

  const update = await runCli(api.baseUrl, ["projects", "update", "shop", "--description", "store"]);
  assert.equal(update.code, 0, update.stderr);
  assert.match(update.stdout, /Updated project Shop/);

  const refused = await runCli(api.baseUrl, ["projects", "delete", "shop", "--confirm", "Wrong"]);
  assert.equal(refused.code, 1);
  assert.match(refused.stderr, /exact name/);

  const del = await runCli(api.baseUrl, ["projects", "delete", "shop", "--confirm", "Shop"]);
  assert.equal(del.code, 0, del.stderr);
  assert.match(del.stdout, /Deleted project Shop/);
});

test("krova usage, cap, cap set, scaling and scaling on/off", async () => {
  reset();
  const usage = await runCli(api.baseUrl, ["usage"]);
  assert.equal(usage.code, 0, usage.stderr);
  assert.match(usage.stdout, /Estimated total\s+\$6\.25/);

  const cap = await runCli(api.baseUrl, ["cap"]);
  assert.equal(cap.code, 0, cap.stderr);
  assert.match(cap.stdout, /Spend cap\s+\$25\.00/);

  const set = await runCli(api.baseUrl, ["cap", "set", "50", "--yes"]);
  assert.equal(set.code, 0, set.stderr);
  assert.match(set.stdout, /Spend cap set to \$50\.00/);
  assert.equal(spendCap.spendCapUsd, 50);

  const scaling = await runCli(api.baseUrl, ["scaling"]);
  assert.equal(scaling.code, 0, scaling.stderr);
  assert.match(scaling.stdout, /Usage-based scaling\s+off/);

  const on = await runCli(api.baseUrl, ["scaling", "on", "--cap", "40", "--yes"]);
  assert.equal(on.code, 0, on.stderr);
  assert.match(on.stdout, /Usage-based scaling is on\. Spend cap: \$40\.00/);
  assert.equal(spendCap.usageBasedScalingEnabled, true);
  assert.equal(spendCap.spendCapUsd, 40);

  const off = await runCli(api.baseUrl, ["scaling", "off", "--yes"]);
  assert.equal(off.code, 0, off.stderr);
  assert.equal(spendCap.usageBasedScalingEnabled, false);
});

test("krova logs -a <app> prints the latest deployment logs; -f follows them", async () => {
  reset();
  addApp({ name: "web", status: "running" });
  deployments.push({
    id: "dep_1",
    appId: "app_1",
    appName: "web",
    status: "succeeded",
    phase: "done",
    source: {},
    message: null,
    timings: { queuedAt: now, startedAt: now, finishedAt: now },
    error: null,
    releaseId: "rel_1",
    createdAt: now,
  });
  const logs = await runCli(api.baseUrl, ["logs", "-a", "web"]);
  assert.equal(logs.code, 0, logs.stderr);
  assert.match(logs.stdout, /Building image\.\.\./);
  assert.match(logs.stdout, /Deployment succeeded/);

  const follow = await runCli(api.baseUrl, ["logs", "-a", "web", "-f", "--json"]);
  assert.equal(follow.code, 0, follow.stderr);
  const out = JSON.parse(follow.stdout);
  assert.equal(out.deployment.status, "succeeded");
  assert.equal(out.lines.length, 2);
});

test("krova db create/list/get/links/link/unlink", async () => {
  reset();
  addApp({ name: "web", status: "running" });
  const create = await runCli(api.baseUrl, [
    "db",
    "create",
    "cache",
    "--engine",
    "redis",
  ]);
  assert.equal(create.code, 0, create.stderr);
  assert.match(create.stdout, /Database cache/);
  assert.equal(apps.length, 2);
  const db = apps.find((a) => a.name === "cache");
  assert.equal(db?.kind, "database");

  const list = await runCli(api.baseUrl, ["db", "list"]);
  assert.equal(list.code, 0, list.stderr);
  assert.match(list.stdout, /cache/);

  const get = await runCli(api.baseUrl, ["db", "get", "cache"]);
  assert.equal(get.code, 0, get.stderr);
  assert.match(get.stdout, /Kind\s+database/);

  const links = await runCli(api.baseUrl, ["db", "links", "cache"]);
  assert.equal(links.code, 0, links.stderr);
  assert.match(links.stdout, /DATABASE_URL/);

  const link = await runCli(api.baseUrl, ["db", "link", "cache", "web", "--env-key", "REDIS_URL"]);
  assert.equal(link.code, 0, link.stderr);
  assert.match(link.stdout, /as REDIS_URL/);

  const unlink = await runCli(api.baseUrl, ["db", "unlink", "cache", "lnk_1"]);
  assert.equal(unlink.code, 0, unlink.stderr);
  assert.match(unlink.stdout, /Unlinked lnk_1/);
});

test("krova templates list/get/deploy on the app platform", async () => {
  reset();
  const list = await runCli(api.baseUrl, ["templates", "list", "--category", "database"]);
  assert.equal(list.code, 0, list.stderr);
  assert.match(list.stdout, /postgres\s+Postgres\s+1\s+database/);

  const get = await runCli(api.baseUrl, ["templates", "get", "postgres", "--json"]);
  assert.equal(get.code, 0, get.stderr);
  assert.equal(JSON.parse(get.stdout).slug, "postgres");

  const deploy = await runCli(api.baseUrl, [
    "templates",
    "deploy",
    "postgres",
    "--project",
    "Default",
    "--input",
    "password=secret",
    "--json",
  ]);
  assert.equal(deploy.code, 0, deploy.stderr);
  const out = JSON.parse(deploy.stdout);
  assert.equal(out.deploy.templateRunId, "run_1");
  assert.equal(out.run.state, "succeeded");
});

test("krova backups create/list/restore/policies/destinations", async () => {
  reset();
  addApp({ name: "web", status: "running" });
  const create = await runCli(api.baseUrl, ["backups", "create", "--app", "web"]);
  assert.equal(create.code, 0, create.stderr);
  assert.match(create.stdout, /Backup bkp_1 queued for web/);

  const list = await runCli(api.baseUrl, ["backups", "list", "--app", "web"]);
  assert.equal(list.code, 0, list.stderr);
  assert.match(list.stdout, /bkp_1\s+queued\s+volume_archive/);

  const restore = await runCli(api.baseUrl, [
    "backups",
    "restore",
    "bkp_1",
    "--app",
    "web",
    "--yes",
  ]);
  assert.equal(restore.code, 0, restore.stderr);
  assert.match(restore.stdout, /Restore rs_1 queued for web/);

  const policy = await runCli(api.baseUrl, [
    "backups",
    "policies",
    "create",
    "--app",
    "web",
    "--destination",
    "dst_1",
    "--cron",
    "0 3 * * *",
  ]);
  assert.equal(policy.code, 0, policy.stderr);
  assert.match(policy.stdout, /Created backup policy pol_1/);

  const policies = await runCli(api.baseUrl, ["backups", "policies", "list", "--app", "web"]);
  assert.equal(policies.code, 0, policies.stderr);
  assert.match(policies.stdout, /0 3 \* \* \*/);

  const dest = await runCli(api.baseUrl, ["backups", "destinations", "list"]);
  assert.equal(dest.code, 0, dest.stderr);
  assert.match(dest.stdout, /dst_1\s+s3/);
});

test("krova apps update changes the spec and reports revision conflicts", async () => {
  reset();
  addApp({ name: "web", status: "running" });
  const updated = await runCli(api.baseUrl, [
    "apps",
    "update",
    "web",
    "--name",
    "web-next",
    "--image",
    "nginx:1.28",
    "--port",
    "8080",
    "--restart-policy",
    "always",
    "--label",
    "env=prod",
    "--auto-deploy",
    "on",
    "--previews",
    "on",
    "--preview-ttl",
    "3600",
    "--json",
  ]);
  assert.equal(updated.code, 0, updated.stderr);
  const out = JSON.parse(updated.stdout);
  assert.equal(out.name, "web-next");
  assert.equal(out.revision, 2);
  const patch = requests.find((r) => r.method === "PATCH" && r.path === "/apps/app_1");
  assert.deepEqual(patch?.body, {
    revision: 1,
    name: "web-next",
    source: { type: "image", image: "nginx:1.28" },
    port: 8080,
    restartPolicy: "always",
    labels: { env: "prod" },
    autoDeploy: true,
    preview: { enabled: true, defaultTtlSeconds: 3600 },
  });
  assert.equal(apps[0]?.name, "web-next");

  const empty = await runCli(api.baseUrl, ["apps", "update", "web-next"]);
  assert.equal(empty.code, 1);
  assert.match(empty.stderr, /nothing to update/);

  const conflict = await runCli(api.baseUrl, ["apps", "update", "web-next", "--name", "conflict"]);
  assert.equal(conflict.code, 1);
  assert.match(conflict.stderr, /changed while you were editing it/);
  assert.match(conflict.stderr, /current revision/);
});

test("krova apps logs reads runtime logs with the API filters", async () => {
  reset();
  addApp({ name: "web", status: "running" });
  const json = await runCli(api.baseUrl, [
    "apps",
    "logs",
    "web",
    "--tail",
    "10",
    "--since",
    "1h",
    "--service",
    "web",
    "--json",
  ]);
  assert.equal(json.code, 0, json.stderr);
  const out = JSON.parse(json.stdout);
  assert.equal(out.appId, "app_1");
  assert.equal(out.lines[0].stream, "stdout");
  assert.match(out.lines[1].text, /app warning/);
  const req = requests.find((r) => r.method === "GET" && r.path.startsWith("/apps/app_1/logs"));
  assert.equal(req?.path, "/apps/app_1/logs?tail=10&since=1h&service=web");

  const text = await runCli(api.baseUrl, ["apps", "logs", "web"]);
  assert.equal(text.code, 0, text.stderr);
  assert.match(text.stdout, /app listening on :3000/);

  const bad = await runCli(api.baseUrl, ["apps", "logs", "web", "--after-line", "5", "--before-line", "10"]);
  assert.equal(bad.code, 1);
  assert.match(bad.stderr, /cannot be combined/);

  const tooMany = await runCli(api.baseUrl, ["apps", "logs", "web", "--tail", "501"]);
  assert.equal(tooMany.code, 1);
  assert.match(tooMany.stderr, /--tail/);
});

test("krova deployments list/get/cancel show truthful detail and cancel", async () => {
  reset();
  addApp({ name: "web", status: "running" });
  deployments.push(
    {
      id: "dep_ok",
      appId: "app_1",
      appName: "web",
      status: "succeeded",
      phase: null,
      source: { type: "git", owner: "acme", repo: "site" },
      message: null,
      timings: { queuedAt: now, startedAt: now, finishedAt: now },
      error: null,
      releaseId: "rel_1",
      createdAt: now,
      sourceDetail: { kind: "git", provider: "github", repository: "acme/site", branch: "main", commit: "abcdef0123", shortCommit: "abcdef0" },
      steps: [
        { key: "build", label: "Build", state: "done" },
        { key: "publish", label: "Publish", state: "done" },
      ],
    },
    {
      id: "dep_queued",
      appId: "app_1",
      appName: "web",
      status: "queued",
      phase: "queued",
      source: {},
      message: null,
      timings: { queuedAt: now, startedAt: null, finishedAt: null },
      error: null,
      releaseId: null,
      createdAt: now,
    },
  );
  const list = await runCli(api.baseUrl, ["deployments", "list", "--app", "web"]);
  assert.equal(list.code, 0, list.stderr);
  assert.match(list.stdout, /dep_ok\s+web\s+succeeded/);
  assert.match(list.stdout, /dep_queued/);

  const get = await runCli(api.baseUrl, ["deployments", "get", "dep_ok"]);
  assert.equal(get.code, 0, get.stderr);
  assert.match(get.stdout, /git acme\/site abcdef0/);
  assert.match(get.stdout, /done\s+Build/);

  const getJson = await runCli(api.baseUrl, ["deployments", "get", "dep_ok", "--json"]);
  assert.equal(getJson.code, 0, getJson.stderr);
  assert.equal(JSON.parse(getJson.stdout).steps.length, 2);

  const cancel = await runCli(api.baseUrl, ["deployments", "cancel", "dep_queued", "--yes"]);
  assert.equal(cancel.code, 0, cancel.stderr);
  assert.match(cancel.stdout, /dep_queued cancelled/);
  assert.equal(deployments.find((d) => d.id === "dep_queued")?.status, "cancelled");
});

test("krova apps previews list/create/get/rm", async () => {
  reset();
  addApp({ name: "web", status: "running" });
  const create = await runCli(api.baseUrl, [
    "apps",
    "previews",
    "create",
    "web",
    "--ref",
    "feature-x",
    "--ttl-seconds",
    "600",
    "--json",
  ]);
  assert.equal(create.code, 0, create.stderr);
  const created = JSON.parse(create.stdout);
  assert.equal(created.preview.ref, "feature-x");
  assert.equal(created.link, "https://prv.a00.2sc.dev/?krova_token=secret");
  const post = requests.find((r) => r.method === "POST" && r.path === "/apps/app_1/previews");
  assert.deepEqual(post?.body, { ref: "feature-x", ttlSeconds: 600 });

  const list = await runCli(api.baseUrl, ["apps", "previews", "list", "web"]);
  assert.equal(list.code, 0, list.stderr);
  assert.match(list.stdout, /prv_1\s+feature-x\s+branch\s+deploying/);

  const get = await runCli(api.baseUrl, ["apps", "previews", "get", "prv_1"]);
  assert.equal(get.code, 0, get.stderr);
  assert.match(get.stdout, /feature-x/);

  const rm = await runCli(api.baseUrl, ["apps", "previews", "rm", "prv_1", "--yes"]);
  assert.equal(rm.code, 0, rm.stderr);
  assert.match(rm.stdout, /Deleted preview prv_1/);
  assert.equal(previews.length, 0);
});

test("krova domains records and verify work for an app domain", async () => {
  reset();
  addApp({ name: "web" });
  const add = await runCli(api.baseUrl, ["domains", "add", "example.com", "--app", "web"]);
  assert.equal(add.code, 0, add.stderr);

  const records = await runCli(api.baseUrl, ["domains", "records", "example.com", "--app", "web", "--json"]);
  assert.equal(records.code, 0, records.stderr);
  const out = JSON.parse(records.stdout);
  assert.equal(out.hostname, "example.com");
  assert.equal(out.records[0].type, "CNAME");
  assert.equal(out.records[0].value, "cube.krova.cloud");
  assert.equal(out.verified, false);
  assert.equal(out.tls.state, "pending");

  const verify = await runCli(api.baseUrl, ["domains", "verify", "example.com", "--app", "web", "--json"]);
  assert.equal(verify.code, 0, verify.stderr);
  assert.equal(JSON.parse(verify.stdout).status, "pending");
  assert.ok(requests.some((r) => r.method === "POST" && r.path === "/apps/app_1/domains/dom_1/verify"));
});

test("krova templates deploy flags and template run commands", async () => {
  reset();
  const deploy = await runCli(api.baseUrl, [
    "templates",
    "deploy",
    "postgres",
    "--project",
    "Default",
    "--database-only",
    "--confirm-requires",
    "--no-wait",
    "--json",
  ]);
  assert.equal(deploy.code, 0, deploy.stderr);
  const posted = requests.find(
    (r) => r.method === "POST" && /\/projects\/prj_default\/templates\/postgres\/deploy$/.test(r.path),
  );
  assert.deepEqual(posted?.body, { confirmRequires: true, databaseOnly: true });

  const run = await runCli(api.baseUrl, ["templates", "run", "run_1"]);
  assert.equal(run.code, 0, run.stderr);
  assert.match(run.stdout, /State\s+succeeded/);

  const retry = await runCli(api.baseUrl, ["templates", "retry", "run_1"]);
  assert.equal(retry.code, 0, retry.stderr);
  assert.match(retry.stdout, /retry queued \(attempt 2/);

  const cancel = await runCli(api.baseUrl, ["templates", "cancel", "run_1", "--yes"]);
  assert.equal(cancel.code, 0, cancel.stderr);
  assert.match(cancel.stdout, /run_1 cancelled/);
  const cancelReq = requests.find((r) => r.method === "POST" && r.path === "/template-runs/run_1/cancel");
  assert.deepEqual(cancelReq?.body, { confirm: true });
});

test("krova env set sends secret and scope flags; env shared manages workspace variables", async () => {
  reset();
  addApp({ name: "web" });
  const set = await runCli(api.baseUrl, [
    "env",
    "set",
    "API_TOKEN",
    "secret-value",
    "-a",
    "web",
    "--secret",
    "--scope",
    "build",
  ]);
  assert.equal(set.code, 0, set.stderr);
  assert.doesNotMatch(set.stdout, /secret-value/);
  const put = requests.find((r) => r.method === "PUT" && r.path === "/apps/app_1/env");
  assert.deepEqual(put?.body, {
    set: { API_TOKEN: "secret-value" },
    secret: true,
    scope: "build",
  });

  const flagSet = await runCli(api.baseUrl, [
    "env",
    "set",
    "OTHER",
    "v",
    "-a",
    "web",
    "--secret-flag",
    "LEGACY_KEY=false",
    "--scope-flag",
    "LEGACY_KEY=both",
    "--json",
  ]);
  assert.equal(flagSet.code, 0, flagSet.stderr);
  const flagPut = requests.find(
    (r) => r.method === "PUT" && r.path === "/apps/app_1/env" && JSON.stringify(r.body).includes("secretFlags"),
  );
  assert.deepEqual(flagPut?.body, {
    set: { OTHER: "v" },
    secretFlags: { LEGACY_KEY: false },
    scopeFlags: { LEGACY_KEY: "both" },
  });

  const list = await runCli(api.baseUrl, ["env", "list", "-a", "web"]);
  assert.equal(list.code, 0, list.stderr);
  assert.match(list.stdout, /KEY\s+SCOPE\s+SECRET\s+UPDATED/);
  assert.match(list.stdout, /API_TOKEN\s+build\s+yes/);

  const sharedSet = await runCli(api.baseUrl, [
    "env",
    "shared",
    "set",
    "SHARED_KEY",
    "shared-value",
    "--secret",
    "--scope",
    "both",
    "--description",
    "shared desc",
  ]);
  assert.equal(sharedSet.code, 0, sharedSet.stderr);
  assert.doesNotMatch(sharedSet.stdout, /shared-value/);
  const sharedPut = requests.find((r) => r.method === "PUT" && r.path === "/env");
  assert.deepEqual(sharedPut?.body, {
    set: { SHARED_KEY: "shared-value" },
    secret: true,
    scope: "both",
    descriptions: { SHARED_KEY: "shared desc" },
  });

  const sharedList = await runCli(api.baseUrl, ["env", "shared", "list"]);
  assert.equal(sharedList.code, 0, sharedList.stderr);
  assert.match(sharedList.stdout, /SHARED_KEY\s+both\s+yes\s+shared desc/);

  const sharedUnset = await runCli(api.baseUrl, ["env", "shared", "unset", "SHARED_KEY"]);
  assert.equal(sharedUnset.code, 0, sharedUnset.stderr);
  assert.equal("SHARED_KEY" in sharedEnv, false);
  assert.ok(
    requests.some(
      (r) =>
        r.method === "PUT" &&
        r.path === "/env" &&
        JSON.stringify(r.body) === JSON.stringify({ unset: ["SHARED_KEY"] }),
    ),
  );
});

test("krova mounts, volumes and build estimate/purge", async () => {
  reset();
  addApp({ name: "web" });
  const add = await runCli(api.baseUrl, [
    "mounts",
    "add",
    "web",
    "--kind",
    "volume",
    "--name",
    "data",
    "--mount-path",
    "/data",
    "--size-limit-mb",
    "512",
  ]);
  assert.equal(add.code, 0, add.stderr);
  assert.match(add.stdout, /Added volume mount \/data to web \(mnt_1\)/);
  const created = requests.find((r) => r.method === "POST" && r.path === "/apps/app_1/mounts");
  assert.deepEqual(created?.body, {
    kind: "volume",
    mountPath: "/data",
    name: "data",
    sizeLimitMb: 512,
  });

  const list = await runCli(api.baseUrl, ["mounts", "list", "web"]);
  assert.equal(list.code, 0, list.stderr);
  assert.match(list.stdout, /mnt_1\s+volume\s+\/data\s+data/);

  const volumes = await runCli(api.baseUrl, ["volumes", "list", "web"]);
  assert.equal(volumes.code, 0, volumes.stderr);
  assert.match(volumes.stdout, /mnt_1\s+volume\s+\/data\s+data/);
  assert.ok(requests.some((r) => r.method === "GET" && r.path === "/apps/app_1/volumes"));

  const update = await runCli(api.baseUrl, [
    "mounts",
    "update",
    "web",
    "mnt_1",
    "--mount-path",
    "/data2",
    "--read-only",
    "on",
  ]);
  assert.equal(update.code, 0, update.stderr);
  const patched = requests.find((r) => r.method === "PATCH" && r.path === "/apps/app_1/mounts/mnt_1");
  assert.deepEqual(patched?.body, { mountPath: "/data2", readOnly: true });

  const estimate = await runCli(api.baseUrl, ["build", "estimate", "web"]);
  assert.equal(estimate.code, 0, estimate.stderr);
  assert.match(estimate.stdout, /Estimate\s+7600 MB/);
  assert.match(estimate.stdout, /Framework\s+nextjs/);
  assert.match(estimate.stdout, /Cache\s+available/);

  const estimateJson = await runCli(api.baseUrl, ["build", "estimate", "web", "--json"]);
  assert.equal(estimateJson.code, 0, estimateJson.stderr);
  assert.equal(JSON.parse(estimateJson.stdout).estimateMb, 7600);

  const purge = await runCli(api.baseUrl, ["build", "purge-cache", "web"]);
  assert.equal(purge.code, 0, purge.stderr);
  assert.match(purge.stdout, /Build cache purge queued for web \(job job_cache\)/);
  assert.ok(requests.some((r) => r.method === "POST" && r.path === "/apps/app_1/build-cache/purge"));

  const rm = await runCli(api.baseUrl, ["mounts", "rm", "web", "mnt_1", "--yes"]);
  assert.equal(rm.code, 0, rm.stderr);
  assert.match(rm.stdout, /Removed mount mnt_1 from web/);
  assert.equal(mounts.length, 0);
  const deleted = requests.find((r) => r.method === "DELETE" && r.path === "/apps/app_1/mounts/mnt_1");
  assert.deepEqual(deleted?.body, { confirm: true });
});

test("krova deployments build-logs and app backup download/log/policy run", async () => {
  reset();
  addApp({ name: "web", status: "running" });
  deployments.push({
    id: "dep_1",
    appId: "app_1",
    appName: "web",
    status: "succeeded",
    phase: "done",
    source: {},
    message: null,
    timings: { queuedAt: now, startedAt: now, finishedAt: now },
    error: null,
    releaseId: null,
    createdAt: now,
  });
  backups.push({
    id: "bkp_1",
    appId: "app_1",
    appName: "web",
    status: "succeeded",
    targetKind: "volume_archive",
    policyId: null,
    destinationId: "dst_1",
    sizeBytes: 2048,
    createdAt: now,
    startedAt: now,
    finishedAt: now,
    expiresAt: null,
    error: null,
  });
  policies.push({
    id: "pol_1",
    appId: "app_1",
    destinationId: "dst_1",
    targetKind: "volume_archive",
    cron: "0 3 * * *",
    timezone: null,
    keepDaily: 7,
    keepWeekly: 4,
    keepMonthly: 0,
    enabled: true,
    lastRunAt: null,
    createdAt: now,
    updatedAt: now,
  });

  const buildLogs = await runCli(api.baseUrl, [
    "deployments",
    "build-logs",
    "dep_1",
    "--tail",
    "50",
    "--after-line",
    "0",
  ]);
  assert.equal(buildLogs.code, 0, buildLogs.stderr);
  assert.match(buildLogs.stdout, /Cloning repository\.\.\./);
  assert.ok(
    requests.some((r) => r.method === "GET" && r.path === "/deployments/dep_1/build-logs?tail=50&afterLine=0"),
  );

  const download = await runCli(api.baseUrl, ["backups", "download", "bkp_1", "--app", "web"]);
  assert.equal(download.code, 0, download.stderr);
  assert.match(download.stdout, /https:\/\/storage\.example\/bkp_1\.age/);
  assert.match(download.stdout, /web-volume-20261229-bkp_1\.age/);

  const log = await runCli(api.baseUrl, ["backups", "log", "bkp_1", "--app", "web"]);
  assert.equal(log.code, 0, log.stderr);
  assert.match(log.stdout, /backup started/);
  assert.match(log.stdout, /backup finished/);

  const run = await runCli(api.baseUrl, ["backups", "policies", "run", "pol_1", "--app", "web"]);
  assert.equal(run.code, 0, run.stderr);
  assert.match(run.stdout, /Backup bkp_2 queued from policy pol_1 for web \(queued\)/);
  assert.ok(requests.some((r) => r.method === "POST" && r.path === "/apps/app_1/backup-policies/pol_1/run"));
});
