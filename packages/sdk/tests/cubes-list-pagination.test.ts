import assert from "node:assert/strict";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { after, before, test } from "node:test";
import { KrovaClient, KrovaError } from "../src/index.js";

type Handler = (req: IncomingMessage, res: ServerResponse) => void;

let server: Server;
let baseUrl: string;
let handler: Handler;

before(async () => {
  server = createServer((req, res) => {
    req.resume();
    req.on("end", () => handler(req, res));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/v1`;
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

const client = () => new KrovaClient({ apiKey: "kro_test", baseUrl });

/**
 * A server that behaves like the API: `total` Cubes, `limit` defaulting to 10
 * and capped at 100, `page` starting at 1. Records the query of every request.
 */
function pagedServer(total: number) {
  const queries: URLSearchParams[] = [];
  handler = (req, res) => {
    const url = new URL(req.url ?? "", "http://x");
    queries.push(url.searchParams);
    const page = Math.max(1, Number(url.searchParams.get("page") ?? "1"));
    const limit = Math.min(100, Math.max(1, Number(url.searchParams.get("limit") ?? "10")));
    const start = (page - 1) * limit;
    const cubes = Array.from({ length: Math.max(0, Math.min(limit, total - start)) }, (_, i) => ({
      id: `cube_${start + i + 1}`,
      name: `web-${start + i + 1}`,
    }));
    json(res, 200, {
      cubes,
      pagination: { page, limit, total, totalPages: Math.ceil(total / limit) },
    });
  };
  return queries;
}

test("cubes.list sends no page or limit when none is given (one page, the server default)", async () => {
  const queries = pagedServer(25);

  const result = await client().cubes.list("space_1");

  assert.equal(queries.length, 1);
  assert.equal(queries[0]?.has("page"), false);
  assert.equal(queries[0]?.has("limit"), false);
  assert.equal(result.cubes.length, 10);
  assert.equal(result.pagination.totalPages, 3);
});

test("cubes.list sends page and limit and returns that one page", async () => {
  const queries = pagedServer(25);

  const result = await client().cubes.list("space_1", { page: 3, limit: 10 });

  assert.equal(queries.length, 1);
  assert.equal(queries[0]?.get("page"), "3");
  assert.equal(queries[0]?.get("limit"), "10");
  assert.deepEqual(
    result.cubes.map((c) => c.id),
    ["cube_21", "cube_22", "cube_23", "cube_24", "cube_25"],
  );
});

test("cubes.list still sends the label filter beside page and limit", async () => {
  const queries = pagedServer(5);

  await client().cubes.list("space_1", { labels: { env: "ci" }, page: 2, limit: 2 });

  assert.deepEqual(queries[0]?.getAll("label"), ["env=ci"]);
  assert.equal(queries[0]?.get("page"), "2");
  assert.equal(queries[0]?.get("limit"), "2");
});

test("cubes.listAll walks every page at limit 100 and returns all Cubes in order", async () => {
  const queries = pagedServer(250);

  const cubes = await client().cubes.listAll("space_1");

  assert.equal(cubes.length, 250);
  assert.equal(cubes[0]?.id, "cube_1");
  assert.equal(cubes[249]?.id, "cube_250");
  assert.deepEqual(
    queries.map((q) => [q.get("page"), q.get("limit")]),
    [
      ["1", "100"],
      ["2", "100"],
      ["3", "100"],
    ],
  );
});

test("cubes.listAll makes one request when everything fits on the first page", async () => {
  const queries = pagedServer(7);

  const cubes = await client().cubes.listAll("space_1");

  assert.equal(cubes.length, 7);
  assert.equal(queries.length, 1);
});

test("cubes.listAll returns an empty list for a Space with no Cubes", async () => {
  const queries = pagedServer(0);

  const cubes = await client().cubes.listAll("space_1");

  assert.deepEqual(cubes, []);
  assert.equal(queries.length, 1);
});

test("cubes.listAll sends the label filter on every page", async () => {
  const queries = pagedServer(150);

  const cubes = await client().cubes.listAll("space_1", { labels: { env: "ci", team: "a" } });

  assert.equal(cubes.length, 150);
  assert.equal(queries.length, 2);
  for (const q of queries) assert.deepEqual(q.getAll("label"), ["env=ci", "team=a"]);
});

test("cubes.listAll returns a Cube once when offset paging shows it on two pages", async () => {
  // A Cube created while the walk runs shifts the later pages by one, so the
  // last Cube of page 1 is also the first of page 2.
  handler = (req, res) => {
    const page = Number(new URL(req.url ?? "", "http://x").searchParams.get("page"));
    const ids = page === 1 ? ["cube_1", "cube_2", "cube_3"] : ["cube_3", "cube_4"];
    json(res, 200, {
      cubes: ids.map((id) => ({ id })),
      pagination: { page, limit: 100, total: 5, totalPages: 2 },
    });
  };

  const cubes = await client().cubes.listAll("space_1");

  assert.deepEqual(
    cubes.map((c) => c.id),
    ["cube_1", "cube_2", "cube_3", "cube_4"],
  );
});

test("cubes.listAll stops after one page when the response has no totalPages", async () => {
  let calls = 0;
  handler = (_req, res) => {
    calls += 1;
    // A server that does not say how many pages there are must not make the walk spin.
    if (calls > 3) return json(res, 500, { error: "asked for page 4" });
    json(res, 200, { cubes: [{ id: "cube_1" }], pagination: {} });
  };

  const cubes = await client().cubes.listAll("space_1");

  assert.deepEqual(
    cubes.map((c) => c.id),
    ["cube_1"],
  );
  assert.equal(calls, 1);
});

test("cubes.listAll throws KrovaError when a later page fails, not a partial list", async () => {
  let calls = 0;
  handler = (req, res) => {
    calls += 1;
    const page = Number(new URL(req.url ?? "", "http://x").searchParams.get("page"));
    if (page === 2) return json(res, 500, { error: "boom" });
    json(res, 200, {
      cubes: [{ id: "cube_1" }],
      pagination: { page, limit: 100, total: 200, totalPages: 2 },
    });
  };
  const noRetry = new KrovaClient({ apiKey: "kro_test", baseUrl, maxRetries: 0 });

  await assert.rejects(
    () => noRetry.cubes.listAll("space_1"),
    (err: unknown) => err instanceof KrovaError && err.status === 500,
  );
  assert.equal(calls, 2);
});
