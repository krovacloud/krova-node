import assert from "node:assert/strict";
import { after, before, test } from "node:test";

import { cube, json, type MockApi, runCli, startMockApi } from "./helpers/mock-api.js";

let api: MockApi;
let calls: { method?: string; path?: string; key?: string | string[]; body: unknown }[];

before(async () => {
  api = await startMockApi();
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
    json(res, 200, { success: true, jobId: "job_1", cube: cube("cube_1", "web") });
  });
});

after(() => api.close());

const lastCall = () => calls[calls.length - 1];

test("`cubes power-off --force --idempotency-key` sends { force: true } and the header", async () => {
  calls = [];
  const run = await runCli(api.baseUrl, ["cubes", "power-off", "web", "--force", "--idempotency-key", "off-1"]);
  assert.equal(run.code, 0, run.stderr);
  assert.deepEqual([lastCall()?.method, lastCall()?.path], ["POST", "/power-off"]);
  assert.deepEqual(lastCall()?.body, { force: true });
  assert.equal(lastCall()?.key, "off-1");
});

test("`cubes power-off` without flags sends no body and no key", async () => {
  calls = [];
  const run = await runCli(api.baseUrl, ["cubes", "power-off", "web"]);
  assert.equal(run.code, 0, run.stderr);
  assert.equal(lastCall()?.body, undefined);
  assert.equal(lastCall()?.key, undefined);
});

for (const [args, path, method] of [
  [["cubes", "wake", "web"], "/wake", "POST"],
  [["cubes", "restart", "web"], "/restart", "POST"],
  [["cubes", "delete", "web", "-y"], "", "DELETE"],
  [["snapshots", "restore", "web", "snap_1"], "/restore", "POST"],
] as const) {
  const name = args.slice(0, 2).join(" ");
  test(`\`${name} --idempotency-key\` sends the header`, async () => {
    calls = [];
    const run = await runCli(api.baseUrl, [...args, "--idempotency-key", "k-1"]);
    assert.equal(run.code, 0, run.stderr);
    assert.deepEqual([lastCall()?.method, lastCall()?.path], [method, path]);
    assert.equal(lastCall()?.key, "k-1");
  });

  test(`\`${name}\` sends no key unless one is given`, async () => {
    calls = [];
    const run = await runCli(api.baseUrl, [...args]);
    assert.equal(run.code, 0, run.stderr);
    assert.equal(lastCall()?.key, undefined);
  });
}

test("`snapshots restore --idempotency-key` still sends the snapshot id", async () => {
  calls = [];
  const run = await runCli(api.baseUrl, ["snapshots", "restore", "web", "snap_1", "--idempotency-key", "k-2"]);
  assert.equal(run.code, 0, run.stderr);
  assert.deepEqual(lastCall()?.body, { snapshotId: "snap_1" });
});
