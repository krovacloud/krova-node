import assert from "node:assert/strict";
import { after, before, test } from "node:test";

import { cubesCommand } from "../src/commands/cubes.js";
import { snapshotsCommand } from "../src/commands/snapshots.js";
import { tcpCommand } from "../src/commands/tcp.js";
import { cube, json, type MockApi, runCli, startMockApi } from "./helpers/mock-api.js";

let api: MockApi;
let calls: { method?: string; url?: string; key?: string | string[]; body: unknown }[];

before(async () => {
  api = await startMockApi();
  api.on((req, res, body) => {
    const url = new URL(req.url ?? "", "http://x");
    if (req.method === "GET" && url.pathname === "/api/v1/spaces/space_1/cubes") {
      return json(res, 200, { cubes: [cube("cube_1", "web")], pagination: { page: 1, limit: 100, total: 1, totalPages: 1 } });
    }
    calls.push({
      method: req.method,
      url: req.url,
      key: req.headers["idempotency-key"],
      body: body ? JSON.parse(body) : undefined,
    });
    if (url.pathname.endsWith("/tcp-mappings")) {
      return json(res, 201, { tcpMapping: { id: "tcp_1", cubePort: 5432, host: "web.example.com", hostPort: 20001, status: "active" } });
    }
    if (url.pathname.endsWith("/snapshots")) return json(res, 201, { snapshot: { id: "snap_1", status: "pending" } });
    if (url.pathname.endsWith("/resize")) {
      return json(res, 200, {
        success: true,
        state: "queued",
        jobId: "job_1",
        isLive: true,
        requiresRestart: false,
        previous: { vcpu: 2, ramGb: 2, diskGb: 20 },
        requested: { vcpu: 4, ramGb: 2, diskGb: 20 },
      });
    }
    json(res, 200, { success: true });
  });
});

after(() => api.close());

const lastCall = () => calls[calls.length - 1];

test("`tcp add --label --idempotency-key` sends the label and the header", async () => {
  calls = [];
  const run = await runCli(api.baseUrl, ["tcp", "add", "web", "--port", "5432", "--label", "db", "--whitelist", "10.0.0.0/8", "--idempotency-key", "tcp-1"]);
  assert.equal(run.code, 0, run.stderr);
  assert.equal(lastCall()?.key, "tcp-1");
  assert.deepEqual(lastCall()?.body, { cubePort: 5432, whitelistedIps: ["10.0.0.0/8"], label: "db" });
});

test("an --idempotency-key over 255 characters fails before any request, since the API would ignore it", async () => {
  calls = [];
  for (const args of [
    ["tcp", "add", "web", "--port", "5432", "--whitelist", "10.0.0.0/8"],
    ["snapshots", "create", "web", "--name", "n"],
    ["cubes", "pause", "web"],
    ["cubes", "delete", "web", "--yes"],
  ]) {
    const run = await runCli(api.baseUrl, [...args, "--idempotency-key", "k".repeat(256)]);
    assert.equal(run.code, 1, args.join(" "));
    assert.match(run.stderr, /idempotencyKey must be 1 to 255 characters \(got 256\)/);
  }
  assert.deepEqual(calls, []);
  const ok = await runCli(api.baseUrl, ["cubes", "pause", "web", "--idempotency-key", "k".repeat(255)]);
  assert.equal(ok.code, 0, ok.stderr);
});

test("a whitespace-only --idempotency-key fails before any request", async () => {
  calls = [];
  const run = await runCli(api.baseUrl, ["cubes", "pause", "web", "--idempotency-key", "   "]);
  assert.equal(run.code, 1);
  assert.match(run.stderr, /idempotencyKey must be 1 to 255 characters \(got 0\)/);
  assert.deepEqual(calls, []);
});

test("`tcp add` without the new flags sends neither a label nor a key", async () => {
  calls = [];
  const run = await runCli(api.baseUrl, ["tcp", "add", "web", "--port", "5432", "--whitelist", "10.0.0.0/8"]);
  assert.equal(run.code, 0, run.stderr);
  assert.equal(lastCall()?.key, undefined);
  assert.deepEqual(lastCall()?.body, { cubePort: 5432, whitelistedIps: ["10.0.0.0/8"] });
});

test("`tcp add --label` refuses more than 100 characters before any request", async () => {
  calls = [];
  const run = await runCli(api.baseUrl, ["tcp", "add", "web", "--port", "5432", "--label", "x".repeat(101), "--whitelist", "10.0.0.0/8"]);
  assert.equal(run.code, 1);
  assert.match(run.stderr, /--label must be at most 100 characters/);
  assert.deepEqual(calls, []);
});

test("`snapshots create --idempotency-key` sends the header", async () => {
  calls = [];
  const run = await runCli(api.baseUrl, ["snapshots", "create", "web", "--name", "before", "--idempotency-key", "snap-1"]);
  assert.equal(run.code, 0, run.stderr);
  assert.equal(lastCall()?.key, "snap-1");
  assert.deepEqual(lastCall()?.body, { name: "before" });
});

test("`cubes resize --idempotency-key` sends the header", async () => {
  calls = [];
  const run = await runCli(api.baseUrl, ["cubes", "resize", "web", "--vcpu", "4", "-y", "--idempotency-key", "resize-1"]);
  assert.equal(run.code, 0, run.stderr);
  assert.equal(lastCall()?.key, "resize-1");
  assert.deepEqual(lastCall()?.body, { resources: { vcpu: 4 } });
});

test("`cubes ssh-port` PUTs { cubePort }", async () => {
  calls = [];
  const run = await runCli(api.baseUrl, ["cubes", "ssh-port", "web", "--port", "2222"]);
  assert.equal(run.code, 0, run.stderr);
  assert.equal(lastCall()?.method, "PUT");
  assert.equal(lastCall()?.url, "/api/v1/spaces/space_1/cubes/cube_1/ssh-port");
  assert.deepEqual(lastCall()?.body, { cubePort: 2222 });
});

test("the commands that take an idempotency key list the flag", () => {
  const tcpAdd = tcpCommand().commands.find((c) => c.name() === "add");
  const snapCreate = snapshotsCommand().commands.find((c) => c.name() === "create");
  const resize = cubesCommand().commands.find((c) => c.name() === "resize");
  for (const cmd of [tcpAdd, snapCreate, resize]) {
    assert.ok(cmd?.options.some((o) => o.long === "--idempotency-key"), `${cmd?.name()} must take --idempotency-key`);
  }
  assert.ok(tcpAdd?.options.some((o) => o.long === "--label"));
});
