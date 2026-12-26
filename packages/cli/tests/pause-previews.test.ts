import assert from "node:assert/strict";
import { after, before, test } from "node:test";

import { createCmd } from "../src/commands/cubes.js";
import { CUBE_STATES, parseWaitState, waitForCubeState } from "../src/lib/wait.js";
import { buildProgram } from "../src/program.js";
import { cube, json, type MockApi, runCli, startMockApi } from "./helpers/mock-api.js";

let api: MockApi;
let calls: { method?: string; path?: string; key?: string | string[]; body: unknown }[];
/** The state `GET /cubes/cube_1` reports. */
let cubeState = "running";
let previewStatus = "ready";

const PREVIEW = () => ({
  id: "prev_1",
  cubeId: "cube_1",
  port: 3000,
  mode: "view",
  status: previewStatus,
  hostname: "3000-abc.s03.2sc.dev",
  expiresAt: "2026-01-01T01:00:00Z",
  createdAt: "2026-01-01T00:00:00Z",
  readyAt: null,
  endedAt: null,
  endReason: null,
});

before(async () => {
  api = await startMockApi();
  api.on((req, res, body) => {
    const url = new URL(req.url ?? "", "http://x");
    if (req.method === "GET" && url.pathname === "/api/v1/spaces/space_1/cubes") {
      return json(res, 200, { cubes: [cube("cube_1", "web")], pagination: { page: 1, limit: 100, total: 1, totalPages: 1 } });
    }
    if (req.method === "GET" && url.pathname === "/api/v1/spaces/space_1/cubes/cube_1") {
      return json(res, 200, { cube: cube("cube_1", "web", { state: cubeState }) });
    }
    calls.push({
      method: req.method,
      path: url.pathname.replace("/api/v1/spaces/space_1/cubes/cube_1", ""),
      key: req.headers["idempotency-key"],
      body: body ? JSON.parse(body) : undefined,
    });
    if (url.pathname.endsWith("/pause") || url.pathname.endsWith("/resume")) {
      // The API claims the Cube before it answers: a pause reads stopping, a resume booting.
      const pause = url.pathname.endsWith("/pause");
      return json(res, 200, { success: true, cube: cube("cube_1", "web", { state: pause ? "stopping" : "booting", operation: pause ? "pausing" : "resuming" }) });
    }
    if (url.pathname.endsWith("/previews") && req.method === "POST") {
      return json(res, 202, { preview: { ...PREVIEW(), status: "creating" }, link: "https://3000-abc.s03.2sc.dev/?krova_token=SECRET" });
    }
    if (url.pathname.endsWith("/previews")) return json(res, 200, { previews: [PREVIEW()] });
    if (url.pathname.endsWith("/previews/prev_1") && req.method === "DELETE") {
      return json(res, 202, { preview: { ...PREVIEW(), status: "revoking" } });
    }
    if (url.pathname.endsWith("/previews/prev_1")) return json(res, 200, { preview: PREVIEW() });
    json(res, 200, { success: true, cube: cube("cube_1", "web") });
  });
});

after(() => api.close());

const lastCall = () => calls[calls.length - 1];

test("paused is a Cube state the wait command knows", () => {
  assert.ok((CUBE_STATES as readonly string[]).includes("paused"));
  assert.equal(parseWaitState("Paused"), "paused");
  assert.throws(() => parseWaitState("ready"), /--state must be one of .*paused/);
});

test("`cubes pause` POSTs to /pause and says so", async () => {
  calls = [];
  const run = await runCli(api.baseUrl, ["cubes", "pause", "web"]);
  assert.equal(run.code, 0, run.stderr);
  assert.deepEqual(calls.map((c) => [c.method, c.path]), [["POST", "/pause"]]);
  assert.equal(lastCall()?.key, undefined);
  assert.match(run.stdout, /Pausing cube cube_1/);
});

test("`cubes resume --idempotency-key` sends the header", async () => {
  calls = [];
  const run = await runCli(api.baseUrl, ["cubes", "resume", "web", "--idempotency-key", "res-1"]);
  assert.equal(run.code, 0, run.stderr);
  assert.deepEqual(calls.map((c) => [c.method, c.path]), [["POST", "/resume"]]);
  assert.equal(lastCall()?.key, "res-1");
  assert.match(run.stdout, /Resuming cube cube_1/);
});

test("`cubes pause --json` prints the action result", async () => {
  calls = [];
  const run = await runCli(api.baseUrl, ["cubes", "pause", "web", "--json"]);
  assert.equal(run.code, 0, run.stderr);
  assert.deepEqual(JSON.parse(run.stdout), { id: "cube_1", result: "Pausing" });
});

test("`cubes pause --wait` waits for the paused state and prints the Cube", async () => {
  calls = [];
  cubeState = "paused";
  const run = await runCli(api.baseUrl, ["cubes", "pause", "web", "--wait", "--wait-timeout", "30"]);
  cubeState = "running";
  assert.equal(run.code, 0, run.stderr);
  assert.match(run.stdout, /Cube cube_1 is paused/);
});

test("`cubes resume --wait` waits for running", async () => {
  calls = [];
  cubeState = "running";
  const run = await runCli(api.baseUrl, ["cubes", "resume", "web", "--wait", "--wait-timeout", "30"]);
  assert.equal(run.code, 0, run.stderr);
  assert.match(run.stdout, /Cube cube_1 is running/);
});

test("`cubes resume --wait` stops at once when the memory could not be loaded and the Cube ended stopped", async () => {
  calls = [];
  cubeState = "stopped";
  const run = await runCli(api.baseUrl, ["cubes", "resume", "web", "--wait", "--wait-timeout", "30"]);
  cubeState = "running";
  assert.equal(run.code, 1);
  assert.match(run.stderr, /"stopped" state, so it will not become running/);
});

test("`cubes wait --state paused` is accepted", async () => {
  cubeState = "paused";
  const run = await runCli(api.baseUrl, ["cubes", "wait", "web", "--state", "paused", "--timeout", "30"]);
  cubeState = "running";
  assert.equal(run.code, 0, run.stderr);
  assert.match(run.stdout, /Cube cube_1 is paused/);
});

test("waitForCubeState honors extra dead-end states", async () => {
  await assert.rejects(
    waitForCubeState({
      cubeRef: "web",
      target: "running",
      timeoutS: 60,
      deadEnds: ["stopped"],
      get: async () => ({ state: "stopped" }),
      sleep: async () => {},
    }),
    /"stopped" state, so it will not become running/,
  );
});

test("`cubes create --idle-action pause` sends idleAction pause", async () => {
  calls = [];
  const run = await runCli(api.baseUrl, [
    "cubes", "create", "--name", "n", "--image", "ubuntu-24.04", "--ssh-key", "ssh-ed25519 AAAA",
    "--idle-timeout", "30", "--idle-action", "pause",
  ]);
  assert.equal(run.code, 0, run.stderr);
  assert.equal((lastCall()?.body as { idleAction?: string }).idleAction, "pause");
});

test("`cubes update --idle-action pause` sends idleAction pause", async () => {
  calls = [];
  api.on((req, res, body) => {
    calls.push({ method: req.method, path: req.url, key: undefined, body: body ? JSON.parse(body) : undefined });
    if (req.method === "GET" && new URL(req.url ?? "", "http://x").pathname === "/api/v1/spaces/space_1/cubes") {
      return json(res, 200, { cubes: [cube("cube_1", "web")], pagination: { page: 1, limit: 100, total: 1, totalPages: 1 } });
    }
    json(res, 200, { cube: cube("cube_1", "web", { idleAction: "pause" }) });
  });
  const run = await runCli(api.baseUrl, ["cubes", "update", "web", "--idle-action", "pause"]);
  assert.equal(run.code, 0, run.stderr);
  const patch = calls.find((c) => c.method === "PATCH");
  assert.deepEqual(patch?.body, { idleAction: "pause" });
});

test("`cubes create --idle-action` still refuses an unknown action", async () => {
  const run = await runCli(api.baseUrl, [
    "cubes", "create", "--name", "n", "--image", "ubuntu-24.04", "--ssh-key", "ssh-ed25519 AAAA", "--idle-action", "hibernate",
  ]);
  assert.equal(run.code, 1);
  assert.match(run.stderr, /stop, delete, pause/);
});

test("createCmd lists pause among the idle actions", () => {
  const opt = createCmd().options.find((o) => o.long === "--idle-action");
  assert.deepEqual(opt?.argChoices, ["stop", "delete", "pause"]);
});

test("`previews` is a command group with list, create, get and rm", () => {
  const previews = buildProgram().commands.find((c) => c.name() === "previews");
  assert.ok(previews, "krova previews exists");
  assert.deepEqual(previews.commands.map((c) => c.name()).sort(), ["create", "get", "list", "rm"]);
  assert.ok(previews.commands.find((c) => c.name() === "rm")?.aliases().includes("delete"));
});

// The preview tests run after the pause tests replaced the handler, so put the first one back.
test("`previews list` prints a table", async () => {
  api.on((req, res, body) => {
    const url = new URL(req.url ?? "", "http://x");
    if (req.method === "GET" && url.pathname === "/api/v1/spaces/space_1/cubes") {
      return json(res, 200, { cubes: [cube("cube_1", "web")], pagination: { page: 1, limit: 100, total: 1, totalPages: 1 } });
    }
    calls.push({
      method: req.method,
      path: url.pathname.replace("/api/v1/spaces/space_1/cubes/cube_1", ""),
      key: req.headers["idempotency-key"],
      body: body ? JSON.parse(body) : undefined,
    });
    if (url.pathname.endsWith("/previews") && req.method === "POST") {
      return json(res, 202, { preview: { ...PREVIEW(), status: "creating" }, link: "https://3000-abc.s03.2sc.dev/?krova_token=SECRET" });
    }
    if (url.pathname.endsWith("/previews")) return json(res, 200, { previews: [PREVIEW()] });
    if (url.pathname.endsWith("/previews/prev_1") && req.method === "DELETE") {
      return json(res, 202, { preview: { ...PREVIEW(), status: "revoking" } });
    }
    if (url.pathname.endsWith("/previews/prev_1")) return json(res, 200, { preview: PREVIEW() });
    json(res, 404, { error: "not found" });
  });
  calls = [];
  const run = await runCli(api.baseUrl, ["previews", "list", "web"]);
  assert.equal(run.code, 0, run.stderr);
  assert.deepEqual(calls.map((c) => [c.method, c.path]), [["GET", "/previews"]]);
  assert.match(run.stdout, /prev_1\s+3000\s+view\s+ready\s+3000-abc\.s03\.2sc\.dev/);
});

test("`previews create` sends the body and the key, and shows the link once with a warning", async () => {
  calls = [];
  const run = await runCli(api.baseUrl, [
    "previews", "create", "web", "--port", "3000", "--ttl-seconds", "600", "--mode", "control", "--idempotency-key", "pv-1",
  ]);
  assert.equal(run.code, 0, run.stderr);
  assert.deepEqual(lastCall()?.body, { port: 3000, ttlSeconds: 600, mode: "control" });
  assert.equal(lastCall()?.key, "pv-1");
  assert.match(run.stdout, /https:\/\/3000-abc\.s03\.2sc\.dev\/\?krova_token=SECRET/);
  assert.match(run.stdout, /shown once/i);
});

test("`previews create` sends only the port when no other flag is given", async () => {
  calls = [];
  const run = await runCli(api.baseUrl, ["previews", "create", "web", "--port", "8080"]);
  assert.equal(run.code, 0, run.stderr);
  assert.deepEqual(lastCall()?.body, { port: 8080 });
  assert.equal(lastCall()?.key, undefined);
});

test("`previews create --json` prints the whole result", async () => {
  const run = await runCli(api.baseUrl, ["previews", "create", "web", "--port", "3000", "--json"]);
  assert.equal(run.code, 0, run.stderr);
  const out = JSON.parse(run.stdout);
  assert.equal(out.preview.id, "prev_1");
  assert.equal(out.link, "https://3000-abc.s03.2sc.dev/?krova_token=SECRET");
});

test("`previews create` refuses a bad port, ttl or mode before any request", async () => {
  calls = [];
  for (const args of [
    ["--port", "0"],
    ["--port", "70000"],
    ["--port", "x"],
    ["--port", "80", "--ttl-seconds", "59"],
    ["--port", "80", "--ttl-seconds", "604801"],
    ["--port", "80", "--ttl-seconds", "1.5"],
    ["--port", "80", "--mode", "edit"],
  ]) {
    const run = await runCli(api.baseUrl, ["previews", "create", "web", ...args]);
    assert.equal(run.code, 1, args.join(" "));
  }
  assert.deepEqual(calls.filter((c) => c.method === "POST"), []);
});

test("`previews get` prints the preview", async () => {
  calls = [];
  const run = await runCli(api.baseUrl, ["previews", "get", "web", "prev_1"]);
  assert.equal(run.code, 0, run.stderr);
  assert.deepEqual(calls.map((c) => [c.method, c.path]), [["GET", "/previews/prev_1"]]);
  assert.match(run.stdout, /prev_1/);
  assert.match(run.stdout, /ready/);
});

test("`previews rm` revokes the preview", async () => {
  calls = [];
  const run = await runCli(api.baseUrl, ["previews", "rm", "web", "prev_1", "--json"]);
  assert.equal(run.code, 0, run.stderr);
  assert.deepEqual(calls.map((c) => [c.method, c.path]), [["DELETE", "/previews/prev_1"]]);
  assert.equal(JSON.parse(run.stdout).status, "revoking");
});

test("`cubes wait` for running fails at once on a paused Cube and says how to resume it", async () => {
  api.on((req, res) => {
    const url = new URL(req.url ?? "", "http://x");
    if (url.pathname.endsWith("/cubes")) {
      return json(res, 200, { cubes: [cube("cube_1", "web")], pagination: { page: 1, limit: 100, total: 1, totalPages: 1 } });
    }
    json(res, 200, { cube: cube("cube_1", "web", { state: "paused" }) });
  });
  const run = await runCli(api.baseUrl, ["cubes", "wait", "web", "--timeout", "5"]);
  assert.equal(run.code, 1);
  assert.match(run.stderr, /"paused" state.*krova cubes resume web/);
});
