import assert from "node:assert/strict";
import { after, before, test } from "node:test";

import { cube, json, type MockApi, runCli, startMockApi } from "./helpers/mock-api.js";

// 11 Cubes: one more than the API's default page of 10, so a CLI that reads
// only page 1 cannot see the last one.
const ALL = Array.from({ length: 11 }, (_, i) => cube(`cube_${i + 1}`, `web-${i + 1}`));

let api: MockApi;
let requests: string[];

before(async () => {
  api = await startMockApi();
  api.on((req, res, body) => {
    requests.push(`${req.method} ${req.url}`);
    const url = new URL(req.url ?? "", "http://x");
    if (req.method === "GET" && url.pathname === "/api/v1/spaces/space_1/cubes") {
      // A server that never gives more than 10 a page, whatever `limit` asks
      // for, so the 11 Cubes always take two pages and the CLI has to walk both.
      const page = Math.max(1, Number(url.searchParams.get("page") ?? "1"));
      const limit = Math.min(10, Number(url.searchParams.get("limit") ?? "10"));
      const cubes = ALL.slice((page - 1) * limit, page * limit);
      return json(res, 200, {
        cubes,
        pagination: { page, limit, total: ALL.length, totalPages: Math.ceil(ALL.length / limit) },
      });
    }
    if (req.method === "GET") {
      const id = url.pathname.split("/").pop();
      const found = ALL.find((c) => c.id === id);
      return found ? json(res, 200, { cube: found }) : json(res, 404, { error: "not found" });
    }
    return json(res, 200, { cube: ALL[10], body });
  });
});

after(() => api.close());

test("`krova cubes list` shows the 11th Cube, not only the first page", async () => {
  requests = [];
  const run = await runCli(api.baseUrl, ["cubes", "list", "--json"]);
  assert.equal(run.code, 0, run.stderr);
  const listed = JSON.parse(run.stdout) as { id: string }[];
  assert.equal(listed.length, 11);
  assert.equal(listed[10]?.id, "cube_11");
});

test("`krova ls` shows every Cube too", async () => {
  requests = [];
  const run = await runCli(api.baseUrl, ["ls"]);
  assert.equal(run.code, 0, run.stderr);
  assert.match(run.stdout, /cube_11\s+web-11/);
});

test("the 11th Cube resolves by ID", async () => {
  requests = [];
  const run = await runCli(api.baseUrl, ["cubes", "get", "cube_11", "--json"]);
  assert.equal(run.code, 0, run.stderr);
  assert.equal(JSON.parse(run.stdout).id, "cube_11");
});

test("the 11th Cube resolves by name", async () => {
  requests = [];
  const run = await runCli(api.baseUrl, ["cubes", "get", "web-11", "--json"]);
  assert.equal(run.code, 0, run.stderr);
  assert.equal(JSON.parse(run.stdout).id, "cube_11");
  assert.deepEqual(
    requests.filter((r) => r.includes("/cubes?")),
    [
      "GET /api/v1/spaces/space_1/cubes?page=1&limit=100",
      "GET /api/v1/spaces/space_1/cubes?page=2&limit=100",
    ],
  );
});
