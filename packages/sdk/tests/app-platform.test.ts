import assert from "node:assert/strict";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { after, before, test } from "node:test";

import { type App, KrovaClient, KrovaError } from "../src/index.js";

/**
 * App-platform helpers against a local mock server: the path, method, query,
 * body and headers each call sends, plus cursor pagination and error mapping.
 * Same pattern as backups.test.ts; no real network is touched.
 */
interface Seen {
  method: string;
  path: string;
  query: string;
  body: unknown;
  headers: IncomingMessage["headers"];
}
type Handler = (req: IncomingMessage, res: ServerResponse, body: string, seen: Seen) => void;

let server: Server;
let baseUrl: string;
let handler: Handler;
const seen: Seen[] = [];

before(async () => {
  server = createServer((req, res) => {
    let body = "";
    req.on("data", (chunk) => {
      body += chunk;
    });
    req.on("end", () => {
      const url = new URL(req.url ?? "", "http://x");
      const entry: Seen = {
        method: req.method ?? "",
        path: url.pathname,
        query: url.search,
        body: body ? JSON.parse(body) : undefined,
        headers: req.headers,
      };
      seen.push(entry);
      handler(req, res, body, entry);
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  baseUrl = `http://127.0.0.1:${port}/api/v1`;
});

after(async () => {
  await new Promise<void>((resolve, reject) =>
    server.close((err) => (err ? reject(err) : resolve())),
  );
});

function json(res: ServerResponse, status: number, payload: unknown): void {
  res.writeHead(status, { "content-type": "application/json" });
  res.end(JSON.stringify(payload));
}

const client = () => new KrovaClient({ apiKey: "kro_test", baseUrl, maxRetries: 0 });

const app = (id = "app_1", name = "web"): App => ({
  id,
  name,
  kind: "app",
  status: "running",
  health: null,
  revision: 2,
  projectId: "prj_default",
  projectName: "Default",
  projectSlug: "default",
  defaultUrl: `https://${name}.a00.2sc.dev`,
  hostnames: [`${name}.a00.2sc.dev`],
  sourceSummary: "github:me/repo",
  updatedAt: "2026-12-29T00:00:00.000Z",
  createdAt: "2026-12-29T00:00:00.000Z",
});

test("apps.create posts the body and idempotency key, and maps refusal codes", async () => {
  seen.length = 0;
  let fail = false;
  handler = (_req, res) => {
    if (fail) return json(res, 409, { error: "An app named web exists.", code: "app_exists" });
    json(res, 201, app());
  };
  const krova = client();
  const created = await krova.apps.create(
    "space_1",
    { name: "web", source: { type: "image", image: "nginx:1.27" }, projectId: "prj_default" },
    { idempotencyKey: "create-web" },
  );
  assert.equal(created.id, "app_1");
  assert.equal(seen[0]?.method, "POST");
  assert.equal(seen[0]?.path, "/api/v1/spaces/space_1/apps");
  assert.deepEqual(seen[0]?.body, {
    name: "web",
    source: { type: "image", image: "nginx:1.27" },
    projectId: "prj_default",
  });
  assert.equal(seen[0]?.headers["idempotency-key"], "create-web");
  assert.equal(seen[0]?.headers["x-api-key"], "kro_test");

  fail = true;
  await assert.rejects(
    () => krova.apps.create("space_1", { name: "web" }),
    (err: unknown) => err instanceof KrovaError && err.status === 409 && err.code === "app_exists",
  );
});

test("apps.list walks nextCursor and passes filters; listPage reads one page", async () => {
  seen.length = 0;
  handler = (_req, res, _body, req) => {
    const cursor = new URL(`http://x${req.query}`).searchParams.get("cursor");
    if (!cursor) {
      return json(res, 200, { items: [app("app_1", "alpha")], nextCursor: "page2" });
    }
    json(res, 200, { items: [app("app_2", "beta")], nextCursor: null });
  };
  const krova = client();
  const all = await krova.apps.list("space_1", { kind: "app", projectId: "prj_1", limit: 1 });
  assert.deepEqual(all.map((a) => a.id), ["app_1", "app_2"]);
  assert.equal(seen.length, 2);
  const firstQuery = new URLSearchParams(seen[0]?.query);
  assert.equal(firstQuery.get("limit"), "1");
  assert.equal(firstQuery.get("kind"), "app");
  assert.equal(firstQuery.get("projectId"), "prj_1");
  assert.equal(firstQuery.get("cursor"), null);
  const secondQuery = new URLSearchParams(seen[1]?.query);
  assert.equal(secondQuery.get("cursor"), "page2");
  assert.equal(secondQuery.get("projectId"), "prj_1");

  seen.length = 0;
  const page = await krova.apps.listPage("space_1", { name: "alpha" });
  assert.deepEqual(page, { items: [app("app_1", "alpha")], nextCursor: "page2" });
  assert.equal(seen[0]?.query, "?name=alpha");
});

test("apps update, power, rollback and delete carry the required confirmations", async () => {
  seen.length = 0;
  handler = (req, res) => {
    const path = new URL(req.url ?? "", "http://x").pathname;
    const last = path.split("/").at(-1);
    if ((req.method ?? "") === "DELETE") {
      return json(res, 200, { deleted: true, id: "app_1", backupsKept: 1 });
    }
    if (last === "rollback") {
      return json(res, 202, {
        deploymentId: "dep_2",
        appId: "app_1",
        status: "queued",
        phase: "queued",
        rollbackOf: { deploymentId: "dep_1", releaseId: "rel_1" },
        createdAt: "2026-12-29T00:00:00.000Z",
      });
    }
    if (last === "stop" || last === "start" || last === "restart") {
      return json(res, 202, { appId: "app_1", state: "starting" });
    }
    json(res, 200, { ...app(), revision: 3, applied: false, note: "next deploy" });
  };
  const krova = client();
  const updated = await krova.apps.update("space_1", "app_1", {
    revision: 2,
    restartPolicy: "always",
  });
  assert.equal(updated.revision, 3);
  assert.equal(seen[0]?.method, "PATCH");

  await krova.apps.start("space_1", "app_1");
  await krova.apps.stop("space_1", "app_1", { confirm: true });
  await krova.apps.restart("space_1", "app_1");
  const rollback = await krova.apps.rollback("space_1", "app_1", "dep_1", { confirm: true });
  assert.equal(rollback.deploymentId, "dep_2");
  await krova.apps.delete("space_1", "app_1", "web", { force: true });
  assert.deepEqual(
    seen.slice(1).map((s) => `${s.method} ${s.path}`),
    [
      "POST /api/v1/spaces/space_1/apps/app_1/start",
      "POST /api/v1/spaces/space_1/apps/app_1/stop",
      "POST /api/v1/spaces/space_1/apps/app_1/restart",
      "POST /api/v1/spaces/space_1/apps/app_1/rollback",
      "DELETE /api/v1/spaces/space_1/apps/app_1",
    ],
  );
  assert.deepEqual(seen[2]?.body, { confirm: true });
  assert.deepEqual(seen[4]?.body, { deploymentId: "dep_1", confirm: true });
  assert.deepEqual(seen[5]?.body, { confirm: "web" });
  assert.equal(seen[5]?.query, "?force=true");
});

test("deployments create, listForApp, logs and cancel hit the app-platform routes", async () => {
  seen.length = 0;
  handler = (req, res, _body, entry) => {
    if (entry.path.endsWith("/deployments") && req.method === "POST") {
      return json(res, 202, {
        deploymentId: "dep_1",
        appId: "app_1",
        status: "queued",
        phase: "queued",
        createdAt: "2026-12-29T00:00:00.000Z",
      });
    }
    if (entry.path.endsWith("/logs")) {
      return json(res, 200, {
        deploymentId: "dep_1",
        lines: [{ line: 1, at: "2026-12-29T00:00:00.000Z", stream: "deploy", text: "building" }],
        truncated: false,
        nextAfterLine: 1,
      });
    }
    if (entry.path.endsWith("/cancel")) {
      return json(res, 202, { deploymentId: "dep_1", status: "cancelling" });
    }
    if (entry.path.endsWith("/deployments")) {
      return json(res, 200, { items: [], nextCursor: null });
    }
    json(res, 200, {
      id: "dep_1",
      appId: "app_1",
      status: "succeeded",
      phase: "done",
      source: {},
      message: null,
      timings: { queuedAt: "2026-12-29T00:00:00.000Z", startedAt: null, finishedAt: null },
      error: null,
      releaseId: "rel_1",
      createdAt: "2026-12-29T00:00:00.000Z",
    });
  };
  const krova = client();
  const queued = await krova.deployments.create(
    "space_1",
    "app_1",
    { source: { commit: "abc123" }, message: "fix" },
    { idempotencyKey: "dep-once" },
  );
  assert.equal(queued.deploymentId, "dep_1");
  assert.deepEqual(seen[0]?.body, { source: { commit: "abc123" }, message: "fix" });
  assert.equal(seen[0]?.headers["idempotency-key"], "dep-once");

  await krova.deployments.listForApp("space_1", "app_1", { limit: 5 });
  assert.equal(seen[1]?.path, "/api/v1/spaces/space_1/apps/app_1/deployments");
  assert.equal(seen[1]?.query, "?limit=5");

  const logs = await krova.deployments.logs("space_1", "dep_1", { limit: 50, afterLine: 0 });
  assert.equal(logs.lines[0]?.text, "building");
  assert.equal(seen[2]?.path, "/api/v1/spaces/space_1/deployments/dep_1/logs");
  assert.equal(seen[2]?.query, "?limit=50&afterLine=0");

  const deployment = await krova.deployments.get("space_1", "dep_1");
  assert.equal(deployment.status, "succeeded");
  const cancelled = await krova.deployments.cancel("space_1", "dep_1");
  assert.equal(cancelled.status, "cancelling");
  assert.equal(seen[4]?.path, "/api/v1/spaces/space_1/deployments/dep_1/cancel");
});

test("env set, unset and list use the merge-only PUT", async () => {
  seen.length = 0;
  handler = (req, res) => {
    if (req.method === "GET") {
      return json(res, 200, {
        appId: "app_1",
        revision: 1,
        keys: [
          { key: "NODE_ENV", scope: "runtime", secret: false, updatedAt: "2026-12-29T00:00:00.000Z" },
        ],
        redeployRequired: true,
      });
    }
    json(res, 200, {
      appId: "app_1",
      applied: { set: ["API_KEY"], unset: [] },
      keys: [],
      redeployRequired: true,
    });
  };
  const krova = client();
  const listed = await krova.appPlatform.env.list("space_1", "app_1");
  assert.equal(listed.keys[0]?.key, "NODE_ENV");
  assert.equal(listed.keys[0]?.scope, "runtime");
  assert.equal(listed.redeployRequired, true);
  await krova.appPlatform.env.set("space_1", "app_1", "API_KEY", "secret");
  await krova.appPlatform.env.unset("space_1", "app_1", "OLD_KEY");
  assert.deepEqual(seen[1]?.body, { set: { API_KEY: "secret" } });
  assert.deepEqual(seen[2]?.body, { unset: ["OLD_KEY"] });
  assert.equal(seen[2]?.method, "PUT");
});

test("env write carries secret, scope and per-key flag maps", async () => {
  seen.length = 0;
  handler = (_req, res) => {
    json(res, 200, {
      appId: "app_1",
      applied: { set: ["API_TOKEN"], unset: [] },
      keys: [
        { key: "API_TOKEN", scope: "build", secret: true, updatedAt: "2026-12-29T00:00:00.000Z" },
      ],
      redeployRequired: true,
    });
  };
  const krova = client();
  const result = await krova.appPlatform.env.set(
    "space_1",
    "app_1",
    "API_TOKEN",
    "t",
    { secret: true, scope: "build", idempotencyKey: "env-1" },
  );
  assert.deepEqual(seen[0]?.body, {
    set: { API_TOKEN: "t" },
    secret: true,
    scope: "build",
  });
  assert.equal(seen[0]?.headers["idempotency-key"], "env-1");
  assert.equal(result.redeployRequired, true);
  assert.equal(result.keys[0]?.scope, "build");

  await krova.appPlatform.env.write("space_1", "app_1", {
    set: { API_TOKEN: "t2" },
    secret: false,
    scope: "both",
    secretFlags: { LEGACY_KEY: true },
    scopeFlags: { LEGACY_KEY: "runtime" },
  });
  assert.deepEqual(seen[1]?.body, {
    set: { API_TOKEN: "t2" },
    secret: false,
    scope: "both",
    secretFlags: { LEGACY_KEY: true },
    scopeFlags: { LEGACY_KEY: "runtime" },
  });
});

test("env export returns the names-only template and sends the format query", async () => {
  seen.length = 0;
  handler = (_req, res) => {
    json(res, 200, {
      appId: "app_1",
      format: "json",
      content: '{\n  "API_KEY": ""\n}\n',
      keys: [
        { key: "API_KEY", scope: "runtime", secret: true, updatedAt: "2026-12-29T00:00:00.000Z" },
      ],
    });
  };
  const krova = client();
  const exported = await krova.appPlatform.env.export("space_1", "app_1", "json");
  assert.equal(seen[0]?.method, "GET");
  assert.equal(seen[0]?.path, "/api/v1/spaces/space_1/apps/app_1/env/export");
  assert.equal(seen[0]?.query, "?format=json");
  assert.equal(exported.format, "json");
  assert.equal(exported.keys[0]?.key, "API_KEY");
  assert.match(exported.content, /"API_KEY": ""/);
});

test("preview create carries commitSha and env overrides, and list reads PR fields", async () => {
  seen.length = 0;
  const preview = {
    id: "prv_1",
    baseAppId: "app_1",
    ref: "42",
    refType: "pr",
    status: "ready",
    hostname: "pr-42.example",
    link: null,
    expiresAt: null,
    createdAt: "2027-01-01T00:00:00.000Z",
    readyAt: null,
    commitSha: "b".repeat(40),
    pullRequestNumber: 42,
    pullRequestUrl: "https://github.com/acme/app/pull/42",
    title: "Add checkout",
    deployment: { id: "dep_1", status: "succeeded", commitSha: "b".repeat(40) },
  };
  handler = (req, res) => {
    if (req.method === "POST") {
      return json(res, 201, { preview, link: null, updated: true, deploymentId: "dep_2" });
    }
    json(res, 200, { items: [preview], nextCursor: null, limits: { perApp: 3, perSpace: 5 } });
  };
  const krova = client();
  const created = await krova.appPlatform.previews.create("space_1", "app_1", {
    ref: "42",
    refType: "pr",
    commitSha: "b".repeat(40),
    env: { set: { FEATURE: "on" }, secretFlags: { FEATURE: false } },
  });
  assert.equal(created.updated, true);
  assert.equal(created.deploymentId, "dep_2");
  assert.deepEqual(seen[0]?.body, {
    ref: "42",
    refType: "pr",
    commitSha: "b".repeat(40),
    env: { set: { FEATURE: "on" }, secretFlags: { FEATURE: false } },
  });
  const listed = await krova.appPlatform.previews.list("space_1", "app_1");
  assert.equal(listed[0]?.refType, "pr");
  assert.equal(listed[0]?.pullRequestNumber, 42);
  assert.equal(listed[0]?.title, "Add checkout");
});

test("mounts, volumes and build estimate/purge hit the app-platform routes", async () => {
  seen.length = 0;
  const mount = {
    id: "mnt_1",
    appId: "app_1",
    kind: "volume",
    name: "data",
    mountPath: "/data",
    hostPath: null,
    content: null,
    readOnly: false,
    sizeLimitMb: 1024,
    backup: { enabled: true, lastRunAt: null, policyId: "pol_1" },
    createdAt: "2026-12-29T00:00:00.000Z",
    updatedAt: "2026-12-29T00:00:00.000Z",
  };
  handler = (req, res, _body, entry) => {
    if (entry.method === "GET" && entry.path.endsWith("/mounts")) {
      return json(res, 200, { items: [mount], nextCursor: null });
    }
    if (entry.method === "GET" && entry.path.endsWith("/volumes")) {
      return json(res, 200, { items: [mount], nextCursor: null });
    }
    if (entry.method === "GET" && entry.path.endsWith("/build-estimate")) {
      return json(res, 200, {
        estimateMb: 7600,
        source: "table",
        version: 1,
        detected: { builder: "railpack", framework: "nextjs", lockfileMb: 3.2 },
        availableMb: 6144,
        buildLease: { vcpus: 4, ramMb: 8192, diskGb: 40 },
        capState: {
          appActive: 0,
          workspaceActive: 1,
          appLimit: 1,
          workspaceLimit: 3,
          cacheAvailable: true,
        },
        note: "Estimate from the repository type and lockfile size.",
      });
    }
    if (entry.method === "POST" && entry.path.endsWith("/mounts")) {
      return json(res, 201, { mount });
    }
    if (entry.method === "PATCH" && entry.path.endsWith("/mounts/mnt_1")) {
      return json(res, 200, { mount: { ...mount, mountPath: "/data2" } });
    }
    if (entry.method === "DELETE" && entry.path.endsWith("/mounts/mnt_1")) {
      return json(res, 200, { deleted: true, id: "mnt_1" });
    }
    if (entry.method === "POST" && entry.path.endsWith("/build-cache/purge")) {
      return json(res, 202, { appId: "app_1", state: "purging", jobId: "job_cache" });
    }
    json(res, 404, { error: "not found", code: "not_found" });
  };
  const krova = client();

  const mounts = await krova.appPlatform.mounts.list("space_1", "app_1");
  assert.equal(mounts[0]?.backup?.policyId, "pol_1");
  const created = await krova.appPlatform.mounts.create(
    "space_1",
    "app_1",
    { kind: "volume", name: "data", mountPath: "/data", sizeLimitMb: 1024 },
    { idempotencyKey: "mount-1" },
  );
  assert.equal(created.mount.id, "mnt_1");
  assert.deepEqual(seen.at(-1)?.body, {
    kind: "volume",
    name: "data",
    mountPath: "/data",
    sizeLimitMb: 1024,
  });
  assert.equal(seen.at(-1)?.headers["idempotency-key"], "mount-1");
  const updated = await krova.appPlatform.mounts.update("space_1", "app_1", "mnt_1", {
    mountPath: "/data2",
    readOnly: true,
  });
  assert.equal(updated.mount.mountPath, "/data2");
  assert.deepEqual(seen.at(-1)?.body, { mountPath: "/data2", readOnly: true });
  assert.equal(seen.at(-1)?.method, "PATCH");
  const removed = await krova.appPlatform.mounts.delete("space_1", "app_1", "mnt_1", {
    confirm: true,
    revision: 3,
    idempotencyKey: "mount-del",
  });
  assert.deepEqual(removed, { deleted: true, id: "mnt_1" });
  assert.deepEqual(seen.at(-1)?.body, { confirm: true, revision: 3 });
  assert.equal(seen.at(-1)?.method, "DELETE");

  const volumes = await krova.appPlatform.volumes.list("space_1", "app_1");
  assert.equal(volumes[0]?.kind, "volume");
  assert.equal(seen.at(-1)?.path, "/api/v1/spaces/space_1/apps/app_1/volumes");

  const estimate = await krova.appPlatform.build.estimate("space_1", "app_1");
  assert.equal(estimate.estimateMb, 7600);
  assert.equal(estimate.capState?.cacheAvailable, true);
  const purged = await krova.appPlatform.build.purgeCache("space_1", "app_1", {
    idempotencyKey: "purge-1",
  });
  assert.ok("jobId" in purged && purged.state === "purging");
  assert.equal(seen.at(-1)?.headers["idempotency-key"], "purge-1");
});

test("deployment build logs, space env, app backup download/log and policy run hit the routes", async () => {
  seen.length = 0;
  handler = (req, res, _body, entry) => {
    if (entry.method === "GET" && entry.path.endsWith("/build-logs")) {
      return json(res, 200, {
        deploymentId: "dep_1",
        buildId: "bld_1",
        stream: "build",
        lines: [{ line: 1, at: "2026-12-29T00:00:00.000Z", text: "Building..." }],
        truncated: false,
        nextAfterLine: 1,
        totalBytes: 12,
        complete: false,
        retentionHours: 720,
      });
    }
    if (entry.method === "GET" && entry.path === "/api/v1/spaces/space_1/env") {
      return json(res, 200, {
        spaceId: "space_1",
        keys: [
          {
            key: "SHARED_KEY",
            scope: "build",
            secret: false,
            description: "shared value",
            updatedAt: "2026-12-29T00:00:00.000Z",
          },
        ],
        redeployRequired: true,
      });
    }
    if (entry.method === "PUT" && entry.path === "/api/v1/spaces/space_1/env") {
      return json(res, 200, {
        spaceId: "space_1",
        applied: { set: ["SHARED_KEY"], unset: [] },
        keys: [],
        redeployRequired: true,
      });
    }
    if (entry.method === "GET" && entry.path.endsWith("/backups/bkp_1/download")) {
      return json(res, 200, {
        url: "https://storage.example/bkp_1.age",
        expiresAt: "2026-12-29T00:15:00.000Z",
        filename: "web-volume-20261229-bkp_1.age",
        sizeBytes: 2048,
      });
    }
    if (entry.method === "GET" && entry.path.endsWith("/backups/bkp_1/log")) {
      return json(res, 200, {
        backupId: "bkp_1",
        lines: [
          {
            sequence: 1,
            level: "info",
            message: "backup started",
            createdAt: "2026-12-29T00:00:00.000Z",
          },
        ],
      });
    }
    if (entry.method === "POST" && entry.path.endsWith("/backup-policies/pol_1/run")) {
      return json(res, 202, { backupId: "bkp_2", id: "bkp_2", status: "queued" });
    }
    json(res, 404, { error: "not found", code: "not_found" });
  };
  const krova = client();

  const buildLogs = await krova.deployments.buildLogs("space_1", "dep_1", {
    tail: 50,
    afterLine: 10,
  });
  assert.equal(buildLogs.deploymentId, "dep_1");
  assert.equal(buildLogs.lines[0]?.text, "Building...");
  const buildLogQuery = new URLSearchParams(seen.at(-1)?.query);
  assert.equal(buildLogQuery.get("tail"), "50");
  assert.equal(buildLogQuery.get("afterLine"), "10");

  const spaceEnv = await krova.appPlatform.spaceEnv.list("space_1");
  assert.equal(spaceEnv.keys[0]?.scope, "build");
  assert.equal(spaceEnv.keys[0]?.description, "shared value");
  assert.equal(spaceEnv.redeployRequired, true);
  await krova.appPlatform.spaceEnv.set("space_1", "SHARED_KEY", "v", {
    secret: true,
    scope: "build",
    description: "shared value",
    idempotencyKey: "shared-1",
  });
  assert.deepEqual(seen.at(-1)?.body, {
    set: { SHARED_KEY: "v" },
    secret: true,
    scope: "build",
    descriptions: { SHARED_KEY: "shared value" },
  });
  assert.equal(seen.at(-1)?.headers["idempotency-key"], "shared-1");
  await krova.appPlatform.spaceEnv.write("space_1", {
    unset: ["OLD_SHARED"],
    secretFlags: { SHARED_KEY: false },
    scopeFlags: { SHARED_KEY: "both" },
  });
  assert.deepEqual(seen.at(-1)?.body, {
    unset: ["OLD_SHARED"],
    secretFlags: { SHARED_KEY: false },
    scopeFlags: { SHARED_KEY: "both" },
  });
  await krova.appPlatform.spaceEnv.unset("space_1", "SHARED_KEY");
  assert.deepEqual(seen.at(-1)?.body, { unset: ["SHARED_KEY"] });

  const download = await krova.appPlatform.backups.download("space_1", "app_1", "bkp_1");
  assert.equal(download.filename, "web-volume-20261229-bkp_1.age");
  assert.equal(download.sizeBytes, 2048);
  const log = await krova.appPlatform.backups.log("space_1", "app_1", "bkp_1");
  assert.equal(log.lines[0]?.message, "backup started");
  const run = await krova.appPlatform.backupPolicies.run("space_1", "app_1", "pol_1", {
    idempotencyKey: "policy-run-1",
  });
  assert.equal(run.backupId, "bkp_2");
  assert.equal(run.status, "queued");
  assert.equal(seen.at(-1)?.method, "POST");
  assert.equal(seen.at(-1)?.headers["idempotency-key"], "policy-run-1");
});

test("domains add, list, verify and delete", async () => {
  seen.length = 0;
  handler = (req, res) => {
    const path = new URL(req.url ?? "", "http://x").pathname;
    if (req.method === "GET") return json(res, 200, { items: [], nextCursor: null });
    if (req.method === "DELETE") return json(res, 200, { deleted: true, id: "dom_1" });
    if (path.endsWith("/verify")) return json(res, 202, { domainId: "dom_1", status: "pending" });
    json(res, 201, {
      domain: {
        id: "dom_1",
        appId: "app_1",
        hostname: "example.com",
        kind: "custom",
        isPrimary: false,
        status: "pending",
        url: "https://example.com",
        port: null,
        renameCount: 0,
        renamedAt: null,
        createdAt: "2026-12-29T00:00:00.000Z",
      },
      records: [{ type: "CNAME", name: "example.com", value: "cube.a00.2sc.dev" }],
    });
  };
  const krova = client();
  const added = await krova.appPlatform.domains.add("space_1", "app_1", { hostname: "example.com" });
  assert.equal(added.records?.[0]?.type, "CNAME");
  await krova.appPlatform.domains.list("space_1", "app_1");
  await krova.appPlatform.domains.verify("space_1", "app_1", "dom_1");
  await krova.appPlatform.domains.delete("space_1", "app_1", "dom_1");
  assert.equal(seen[0]?.path, "/api/v1/spaces/space_1/apps/app_1/domains");
  assert.equal(seen[2]?.path, "/api/v1/spaces/space_1/apps/app_1/domains/dom_1/verify");
  assert.equal(seen[3]?.method, "DELETE");
});

test("projects list, create, update, delete and child lists", async () => {
  seen.length = 0;
  const project = {
    id: "prj_1",
    name: "Shop",
    slug: "shop",
    description: null,
    isDefault: false,
    counts: { apps: 1, databases: 0, compose: 0, services: 1 },
    createdAt: "2026-12-29T00:00:00.000Z",
    updatedAt: "2026-12-29T00:00:00.000Z",
  };
  handler = (req, res) => {
    if (req.method === "GET" && new URL(req.url ?? "", "http://x").pathname.endsWith("/databases")) {
      return json(res, 200, {
        items: [{ ...app(), kind: "database", database: { engine: "postgres", engineVersion: "17", internalHost: "krova-db-db", port: 5432, externalEnabled: false } }],
        nextCursor: null,
      });
    }
    if (req.method === "GET") return json(res, 200, { items: [project], nextCursor: null });
    if (req.method === "POST") return json(res, 201, { project });
    if (req.method === "DELETE") return json(res, 200, { deleted: true, id: "prj_1" });
    json(res, 200, project);
  };
  const krova = client();
  const projects = await krova.projects.list("space_1", { q: "sh" });
  assert.equal(projects[0]?.slug, "shop");
  const created = await krova.projects.create("space_1", { name: "Shop", slug: "shop" });
  assert.equal(created.id, "prj_1");
  await krova.projects.update("space_1", "prj_1", { description: "store" });
  await krova.projects.delete("space_1", "prj_1", "Shop");
  const dbs = await krova.projects.databases("space_1", "prj_1");
  assert.equal(dbs[0]?.database.engine, "postgres");
  assert.equal(seen[2]?.method, "PATCH");
  assert.deepEqual(seen[3]?.body, { confirm: "Shop" });
});

test("usage, capacity, spend cap and usage scaling", async () => {
  seen.length = 0;
  handler = (_req, res, _body, entry) => {
    if (entry.path.endsWith("/apps/usage")) {
      return json(res, 200, {
        period: "2026-12",
        month: "2026-12",
        hoursSoFar: 10,
        sold: { vcpus: 2, ramMb: 4096, diskGb: 20 },
        base: {},
        included: { vcpuHours: 10, ramGbHours: 20, diskGbHours: 100 },
        realUsage: {},
        ratesVersion: "v2",
        ceilings: {},
        estimatedTotalUsd: 5.5,
        cap: {
          usageBasedScalingEnabled: false,
          spendCapUsd: 25,
          usageUsedUsd: 0.5,
          usedPct: 2,
          state: "scaling_off",
          alertsFiredPct: [],
          carryForwardUsd: 0.5,
        },
      });
    }
    if (entry.path.endsWith("/capacity/history")) return json(res, 200, { items: [], nextCursor: null });
    if (entry.path.endsWith("/capacity")) return json(res, 200, { current: { vcpus: 1, ramMb: 2048, diskGb: 10 } });
    if (entry.path.endsWith("/usage-scaling")) {
      return json(res, 200, {
        usageBasedScalingEnabled: true,
        spendCapUsd: 40,
        usageUsedUsd: 0,
        state: "ok",
        alertsPct: [],
        carryForwardUsd: 0.5,
      });
    }
    if (entry.path.endsWith("/spend-cap") && entry.method === "GET") {
      return json(res, 200, {
        usageBasedScalingEnabled: false,
        spendCapUsd: 25,
        usageUsedUsd: 0,
        state: "scaling_off",
        alertsPct: [],
        carryForwardUsd: 0.5,
      });
    }
    json(res, 200, {
      usageBasedScalingEnabled: true,
      spendCapUsd: 50,
      usageUsedUsd: 0,
      state: "ok",
      alertsPct: [],
      carryForwardUsd: 0.5,
    });
  };
  const krova = client();
  const usage = await krova.appPlatform.usage.get("space_1", { month: "2026-12" });
  assert.equal(usage.estimatedTotalUsd, 5.5);
  assert.equal(seen[0]?.query, "?month=2026-12");
  const cap = await krova.appPlatform.spendCap.get("space_1");
  assert.equal(cap.spendCapUsd, 25);
  const next = await krova.appPlatform.spendCap.set("space_1", { spendCapUsd: 50 });
  assert.equal(next.spendCapUsd, 50);
  const scaling = await krova.appPlatform.usageScaling.set("space_1", { enabled: true, spendCapUsd: 40 });
  assert.equal(scaling.usageBasedScalingEnabled, true);
  assert.deepEqual(seen[3]?.body, { enabled: true, spendCapUsd: 40 });
  assert.equal(seen[3]?.method, "PATCH");
  await krova.appPlatform.capacity.get("space_1");
  await krova.appPlatform.capacity.history("space_1");
});

test("databases credentials, links and external access", async () => {
  seen.length = 0;
  handler = (req, res, _body, entry) => {
    if (entry.path.endsWith("/credentials")) {
      return json(res, 200, {
        engine: "postgres",
        engineVersion: "17",
        credentialVersion: 1,
        password: "pw",
        url: "postgresql://u:pw@krova-db-db:5432/db",
        connectionString: "postgresql://u:pw@krova-db-db:5432/db",
        internal: { host: "krova-db-db", port: 5432, database: "db", user: "u" },
        external: { enabled: false, allowlist: [] },
      });
    }
    if (entry.path.endsWith("/links") && req.method === "GET") {
      return json(res, 200, { items: [], nextCursor: null });
    }
    if (entry.path.endsWith("/links") && req.method === "POST") {
      return json(res, 201, {
        link: {
          id: "lnk_1",
          databaseAppId: "db_1",
          targetAppId: "app_1",
          targetAppName: "web",
          envKey: "DATABASE_URL",
          credentialVersion: 1,
          createdAt: "2026-12-29T00:00:00.000Z",
          updatedAt: "2026-12-29T00:00:00.000Z",
        },
        appliesOn: "next_deploy",
        redeployJobId: null,
      });
    }
    if (entry.path.endsWith("/links/lnk_1")) return json(res, 200, { deleted: true, id: "lnk_1" });
    if (entry.path.endsWith("/external-access")) return json(res, 202, { enabled: true, allowlist: ["1.2.3.4/32"] });
    json(res, 202, { jobId: "dep_9", credentialVersion: 2, linkedAppsUpdated: 1 });
  };
  const krova = client();
  const creds = await krova.appPlatform.databases.credentials("space_1", "db_1");
  assert.equal(creds.engine, "postgres");
  await krova.appPlatform.databases.listLinks("space_1", "db_1");
  const linked = await krova.appPlatform.databases.link("space_1", "db_1", { targetAppId: "app_1" });
  assert.equal(linked.link.envKey, "DATABASE_URL");
  await krova.appPlatform.databases.unlink("space_1", "db_1", "lnk_1");
  await krova.appPlatform.databases.enableExternalAccess("space_1", "db_1", {
    allowlist: ["1.2.3.4/32"],
    confirm: "db",
  });
  assert.deepEqual(seen[4]?.body, { enabled: true, allowlist: ["1.2.3.4/32"], confirm: "db" });
  await krova.appPlatform.databases.rotatePassword("space_1", "db_1", { confirm: true });
  assert.equal(seen[5]?.path, "/api/v1/spaces/space_1/apps/db_1/rotate-password");
});

test("backups, policies, destinations, templates, previews, schedules, access token and files", async () => {
  seen.length = 0;
  handler = (req, res, _body, entry) => {
    const path = entry.path;
    if (path.endsWith("/restore")) return json(res, 202, { restoreId: "rs_1", status: "queued" });
    if (path.includes("/backups") && req.method === "POST") return json(res, 202, { backupId: "bkp_1", status: "queued" });
    if (path.includes("/backups/") && req.method === "DELETE") return json(res, 200, { deleted: true, id: "bkp_1" });
    if (path.includes("/backups")) {
      if (req.method === "GET" && path.endsWith("/backups")) return json(res, 200, { items: [], nextCursor: null });
      return json(res, 200, { id: "bkp_1", appId: "app_1", appName: "web", status: "succeeded" });
    }
    if (path.includes("/backup-policies") && req.method === "POST") {
      return json(res, 201, { policy: { id: "pol_1", cron: "0 3 * * *" } });
    }
    if (path.includes("/backup-policies")) return json(res, 200, { items: [], nextCursor: null });
    if (path.endsWith("/backup-destinations")) {
      return req.method === "GET"
        ? json(res, 200, { items: [], nextCursor: null })
        : json(res, 201, { destination: { id: "dst_1" } });
    }
    if (path.includes("/backup-destinations/") && path.endsWith("/test")) return json(res, 200, { ok: true });
    if (path.includes("/templates") && path.endsWith("/deploy")) {
      return json(res, 202, { templateRunId: "run_1", projectId: "prj_1", state: "queued", links: {} });
    }
    if (path.includes("/templates")) {
      return json(res, 200, { items: [], nextCursor: null });
    }
    if (path.includes("/template-runs/")) return json(res, 200, { id: "run_1", state: "succeeded" });
    if (path.includes("/previews/prev_1/link")) return json(res, 200, { link: "https://x/?krova_token=t", hostname: "x" });
    if (path.includes("/previews/prev_1") && req.method === "DELETE") return json(res, 200, { deleted: true, id: "prev_1" });
    if (path.includes("/previews/prev_1")) return json(res, 200, { preview: { id: "prev_1", status: "ready" } });
    if (path.endsWith("/previews")) {
      return req.method === "POST"
        ? json(res, 201, { preview: { id: "prev_1" }, link: "https://x/?krova_token=t" })
        : json(res, 200, { items: [], nextCursor: null });
    }
    if (path.endsWith("/schedules") && req.method === "POST") {
      return json(res, 201, { schedule: { id: "sch_1", name: "nightly" } });
    }
    if (path.endsWith("/schedules")) return json(res, 200, { items: [], nextCursor: null });
    if (path.endsWith("/schedules/sch_1/run")) return json(res, 202, { runId: "srun_1" });
    if (path.endsWith("/schedules/sch_1/runs")) return json(res, 200, { items: [], nextCursor: null });
    if (path.endsWith("/schedules/sch_1")) return json(res, 200, { deleted: true, id: "sch_1" });
    if (path.endsWith("/access-token")) {
      return json(res, 201, { token: "tok", expiresAt: "2026-12-29T00:05:00.000Z", url: "https://files" });
    }
    if (path.endsWith("/files/roots")) return json(res, 200, { roots: [{ id: "data", kind: "volume", name: "data", containerPath: "/data", readOnly: false, ready: true }] });
    if (path.endsWith("/files/content") && req.method === "GET") return json(res, 200, { content: "hello", size: 5 });
    if (path.endsWith("/files/content")) return json(res, 200, { sha256: "a".repeat(64), size: 5 });
    if (path.endsWith("/files/mkdir")) return json(res, 201, { path: "/data/new" });
    if (path.endsWith("/files/rename")) return json(res, 200, { path: "/data/moved" });
    if (path.endsWith("/files/download")) {
      res.writeHead(200, { "content-type": "application/octet-stream" });
      return res.end("bytes");
    }
    if (path.endsWith("/files") && req.method === "DELETE") return json(res, 200, { deleted: true });
    if (path.endsWith("/files")) return json(res, 200, { root: "data", path: "/", entries: [] });
    json(res, 404, { error: "not found" });
  };
  const krova = client();
  const api = krova.appPlatform;
  await api.backups.list("space_1", "app_1");
  await api.backups.create("space_1", "app_1", { targetKind: "volume_archive" });
  await api.backups.get("space_1", "app_1", "bkp_1");
  await api.backups.restore("space_1", "app_1", "bkp_1", { confirm: "restore" });
  await api.backups.delete("space_1", "app_1", "bkp_1", { confirm: true });
  await api.backupPolicies.list("space_1", "app_1");
  await api.backupPolicies.create("space_1", "app_1", {
    destinationId: "dst_1",
    targetKind: "volume_archive",
    cron: "0 3 * * *",
  });
  await api.backupDestinations.list("space_1");
  await api.backupDestinations.test("space_1", "dst_1");
  await api.templates.list("space_1", { category: "db" });
  await api.templates.deploy("space_1", "prj_1", "postgres", { inputs: { password: "x" } });
  await api.templates.run("space_1", "run_1");
  await api.previews.list("space_1", "app_1");
  await api.previews.create("space_1", "app_1", { ref: "main" });
  await api.previews.get("space_1", "prev_1");
  await api.previews.rotateLink("space_1", "prev_1");
  await api.previews.delete("space_1", "prev_1", { confirm: true });
  assert.equal(
    seen.filter((s) => s.method === "DELETE" && s.path.endsWith("/previews/prev_1")).at(-1)?.query,
    "?confirm=true",
  );
  await api.schedules.list("space_1", "app_1");
  await api.schedules.create("space_1", "app_1", { name: "nightly", command: "echo hi", cron: "0 0 * * *" });
  await api.schedules.run("space_1", "app_1", "sch_1");
  await api.schedules.runs("space_1", "app_1", "sch_1");
  await api.schedules.delete("space_1", "app_1", "sch_1");
  const token = await api.accessTokens.create("space_1", "app_1", { ops: ["files.read"] });
  assert.equal(token.token, "tok");
  await api.files.roots("space_1", "app_1");
  await api.files.list("space_1", "app_1", { root: "data", path: "/" });
  const read = await api.files.read("space_1", "app_1", { root: "data", path: "/a.txt" });
  assert.equal(read.content, "hello");
  const wrote = await api.files.write("space_1", "app_1", { root: "data", path: "/a.txt", content: "hello" });
  assert.equal(wrote.size, 5);
  await api.files.mkdir("space_1", "app_1", { root: "data", path: "/new" });
  await api.files.rename("space_1", "app_1", { root: "data", path: "/a", to: "/b" });
  const download = await api.files.download("space_1", "app_1", { root: "data", path: "/a.txt" });
  assert.equal(await download.text(), "bytes");
  await api.files.delete("space_1", "app_1", { root: "data", path: "/a.txt" });
  assert.ok(seen.some((s) => s.path.endsWith("/template-runs/run_1")));
});

test("apps logs and ports carry the runtime-log query and structured page", async () => {
  seen.length = 0;
  handler = (req, res, _body, entry) => {
    if (entry.path.endsWith("/ports")) {
      return json(res, 200, {
        items: [{ id: "port_1", containerPort: 3000, service: "web", primary: true, protocol: "tcp", expose: true }],
        nextCursor: null,
      });
    }
    if (entry.path.endsWith("/logs")) {
      return json(res, 200, {
        appId: "app_1",
        lines: [
          { line: 4, at: "2026-12-29T00:00:04.000Z", stream: "stderr", service: "web", text: "boom" },
        ],
        nextLine: 5,
        oldestLine: 1,
        newestLine: 4,
        maxLine: 4,
        reset: false,
        truncated: false,
        done: true,
        retentionHours: 24,
      });
    }
    json(res, 404, { error: "not found", code: "not_found" });
  };
  const krova = client();
  const logs = await krova.apps.logs("space_1", "app_1", {
    tail: 10,
    afterLine: 3,
    maxChars: 5000,
    since: "1h",
    until: "2026-12-29T00:05:00.000Z",
    service: "web",
  });
  assert.equal(logs.lines[0]?.stream, "stderr");
  assert.equal(logs.lines[0]?.service, "web");
  assert.equal(logs.nextLine, 5);
  const query = new URLSearchParams(seen[0]?.query);
  assert.equal(query.get("tail"), "10");
  assert.equal(query.get("afterLine"), "3");
  assert.equal(query.get("maxChars"), "5000");
  assert.equal(query.get("since"), "1h");
  assert.equal(query.get("until"), "2026-12-29T00:05:00.000Z");
  assert.equal(query.get("service"), "web");
  assert.equal(seen[0]?.method, "GET");
  assert.equal(seen[0]?.path, "/api/v1/spaces/space_1/apps/app_1/logs");

  const ports = await krova.apps.ports("space_1", "app_1");
  assert.equal(ports[0]?.containerPort, 3000);
  assert.equal(seen[1]?.path, "/api/v1/spaces/space_1/apps/app_1/ports");
});

test("template deploy flags, run detail and cancel; preview create fields", async () => {
  seen.length = 0;
  handler = (req, res, _body, entry) => {
    if (entry.path.endsWith("/templates/postgres/deploy")) {
      return json(res, 202, { templateRunId: "run_1", projectId: "prj_1", state: "queued", links: {} });
    }
    if (entry.path.endsWith("/template-runs/run_1/cancel")) {
      return json(res, 202, { templateRunId: "run_1", state: "cancelled" });
    }
    if (entry.path.endsWith("/template-runs/run_1")) {
      return json(res, 200, {
        id: "run_1",
        projectId: "prj_1",
        templateSlug: "postgres",
        templateVersion: "1",
        state: "succeeded",
        attempt: 1,
        inputs: { names: ["password"] },
        services: [],
        error: null,
        createdBy: null,
        startedAt: null,
        finishedAt: null,
        createdAt: "2026-12-29T00:00:00.000Z",
      });
    }
    if (entry.path.endsWith("/previews")) {
      return json(res, 201, {
        preview: { id: "prv_1", ref: "main", refType: "branch" },
        link: "https://x/?krova_token=t",
      });
    }
    json(res, 404, { error: "not found", code: "not_found" });
  };
  const krova = client();
  await krova.appPlatform.templates.deploy("space_1", "prj_1", "postgres", {
    inputs: { password: "x" },
    databaseOnly: true,
    confirmRequires: true,
  });
  assert.deepEqual(seen[0]?.body, {
    inputs: { password: "x" },
    databaseOnly: true,
    confirmRequires: true,
  });
  const run = await krova.appPlatform.templates.run("space_1", "run_1");
  assert.deepEqual(run.inputs, { names: ["password"] });
  const cancelled = await krova.appPlatform.templates.cancelRun("space_1", "run_1", {
    confirm: true,
    idempotencyKey: "cancel-1",
  });
  assert.equal(cancelled.state, "cancelled");
  assert.deepEqual(seen[2]?.body, { confirm: true });
  assert.equal(seen[2]?.headers["idempotency-key"], "cancel-1");

  const preview = await krova.appPlatform.previews.create(
    "space_1",
    "app_1",
    { ref: "main", refType: "branch", port: 8080, ttlSeconds: 600, deploy: false },
    { idempotencyKey: "prv-1" },
  );
  assert.equal(preview.link, "https://x/?krova_token=t");
  assert.deepEqual(seen[3]?.body, {
    ref: "main",
    refType: "branch",
    port: 8080,
    ttlSeconds: 600,
    deploy: false,
  });
});

test("bearer auth and 429 retries work in the app-platform transport", async () => {
  let attempts = 0;
  handler = (_req, res) => {
    attempts += 1;
    if (attempts === 1) {
      res.writeHead(429, { "content-type": "application/json", "retry-after": "0" });
      return res.end(JSON.stringify({ error: "slow down" }));
    }
    json(res, 200, { items: [], nextCursor: null });
  };
  const krova = new KrovaClient({
    apiKey: "kro_bearer",
    baseUrl,
    authScheme: "bearer",
    maxRetries: 1,
  });
  await krova.apps.list("space_1");
  assert.equal(attempts, 2);
  assert.equal(seen.at(-1)?.headers.authorization, "Bearer kro_bearer");
});
