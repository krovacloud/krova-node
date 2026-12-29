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
let backups: Array<Record<string, unknown>> = [];
let policies: Array<Record<string, unknown>> = [];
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
  backups = [];
  policies = [];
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

function envKeysOf(): Array<{ key: string; secret: boolean; updatedAt: string }> {
  return Object.keys(env).map((key) => ({ key, secret: /SECRET|TOKEN|PASSWORD|KEY/.test(key), updatedAt: now }));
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
      if (body?.source) app.source = body.source as Record<string, unknown>;
      if (body?.port !== undefined) app.port = body.port;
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
    return ok({ ...deployment, verify: null });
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
  const envMatch = /^\/apps\/([^/]+)\/env$/.exec(path);
  if (envMatch) {
    const app = apps.find((a) => a.id === envMatch[1]);
    if (!app) return ok({ error: "not found", code: "app_not_found" }, 404);
    if (method === "GET") return ok({ appId: app.id, revision: app.revision, keys: envKeysOf() });
    if (method === "PUT") {
      const set = (body?.set ?? {}) as Record<string, string>;
      const unset = Array.isArray(body?.unset) ? (body.unset as string[]) : [];
      for (const [key, value] of Object.entries(set)) env[key] = value;
      for (const key of unset) delete env[key];
      app.envKeys = envKeysOf();
      return ok({
        appId: app.id,
        applied: { set: Object.keys(set), unset },
        keys: envKeysOf(),
        redeployRequired: true,
      });
    }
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
