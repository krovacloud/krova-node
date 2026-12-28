import assert from "node:assert/strict";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { after, before, test } from "node:test";
import { KrovaClient, KrovaError } from "../src/index.js";

/**
 * The eight public v1 list endpoints return 10 items a page by default and at
 * most 100. Every `list()` method still returns the complete array (it walks
 * every page at limit 100), and every `listPage()` returns one page with its
 * pagination envelope.
 */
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

const client = () => new KrovaClient({ apiKey: "kro_test", baseUrl, maxRetries: 0 });

type Item = { id: string };
type PageInfo = { page?: number; limit?: number; total?: number; totalPages?: number };
type NormalizedPage = { items: Item[]; pagination: PageInfo };

/**
 * A server that behaves like the API for one list path: `total` items, `limit`
 * defaulting to 10 and capped at 100 (or `cap`), `page` starting at 1. Records
 * the query of every request.
 */
function pagedServer(path: string, key: string, total: number, cap = 100) {
  const queries: URLSearchParams[] = [];
  handler = (req, res) => {
    const url = new URL(req.url ?? "", "http://x");
    assert.equal(url.pathname, path);
    queries.push(url.searchParams);
    const page = Math.max(1, Number(url.searchParams.get("page") ?? "1"));
    const limit = Math.min(cap, Math.max(1, Number(url.searchParams.get("limit") ?? "10")));
    const start = (page - 1) * limit;
    const items = Array.from({ length: Math.max(0, Math.min(limit, total - start)) }, (_, i) => ({
      id: `${key}_${start + i + 1}`,
    }));
    json(res, 200, {
      [key]: items,
      pagination: { page, limit, total, totalPages: Math.ceil(total / limit) },
    });
  };
  return queries;
}

function pageOf(key: string, body: unknown): NormalizedPage {
  const record = body as Record<string, unknown>;
  return {
    items: record[key] as Item[],
    pagination: record.pagination as PageInfo,
  };
}

const endpoints: {
  name: string;
  path: string;
  key: string;
  list: (c: KrovaClient) => Promise<Item[]>;
  listPage: (c: KrovaClient, opts?: { page?: number; limit?: number }) => Promise<NormalizedPage>;
}[] = [
  {
    name: "backups",
    path: "/api/v1/spaces/space_1/backups",
    key: "backups",
    list: async (c) => (await c.backups.list("space_1")) as unknown as Item[],
    listPage: async (c, opts) => pageOf("backups", await c.backups.listPage("space_1", opts)),
  },
  {
    name: "templates",
    path: "/api/v1/spaces/space_1/templates",
    key: "templates",
    list: async (c) => (await c.templates.list("space_1")) as unknown as Item[],
    listPage: async (c, opts) => pageOf("templates", await c.templates.listPage("space_1", opts)),
  },
  {
    name: "snapshots",
    path: "/api/v1/spaces/space_1/cubes/cube_1/snapshots",
    key: "snapshots",
    list: async (c) => (await c.snapshots.list("space_1", "cube_1")) as unknown as Item[],
    listPage: async (c, opts) =>
      pageOf("snapshots", await c.snapshots.listPage("space_1", "cube_1", opts)),
  },
  {
    name: "domains",
    path: "/api/v1/spaces/space_1/cubes/cube_1/domains",
    key: "domains",
    list: async (c) => (await c.domains.list("space_1", "cube_1")) as unknown as Item[],
    listPage: async (c, opts) =>
      pageOf("domains", await c.domains.listPage("space_1", "cube_1", opts)),
  },
  {
    name: "tcpMappings",
    path: "/api/v1/spaces/space_1/cubes/cube_1/tcp-mappings",
    key: "tcpMappings",
    list: async (c) => (await c.tcpMappings.list("space_1", "cube_1")) as unknown as Item[],
    listPage: async (c, opts) =>
      pageOf("tcpMappings", await c.tcpMappings.listPage("space_1", "cube_1", opts)),
  },
  {
    name: "webhooks",
    path: "/api/v1/spaces/space_1/webhooks",
    key: "webhooks",
    list: async (c) => (await c.webhooks.list("space_1")) as unknown as Item[],
    listPage: async (c, opts) => pageOf("webhooks", await c.webhooks.listPage("space_1", opts)),
  },
  {
    name: "previews",
    path: "/api/v1/spaces/space_1/cubes/cube_1/previews",
    key: "previews",
    list: async (c) => (await c.previews.list("space_1", "cube_1")) as unknown as Item[],
    listPage: async (c, opts) =>
      pageOf("previews", await c.previews.listPage("space_1", "cube_1", opts)),
  },
];

for (const ep of endpoints) {
  test(`${ep.name}.listPage returns one page and sends page/limit only when given`, async () => {
    const queries = pagedServer(ep.path, ep.key, 25, 10);

    const defaulted = await ep.listPage(client());
    assert.equal(queries.length, 1);
    assert.equal(queries[0]?.has("page"), false);
    assert.equal(queries[0]?.has("limit"), false);
    assert.equal(defaulted.items.length, 10);
    assert.equal(defaulted.pagination.totalPages, 3);

    const chosen = await ep.listPage(client(), { page: 3, limit: 5 });
    assert.equal(queries.length, 2);
    assert.equal(queries[1]?.get("page"), "3");
    assert.equal(queries[1]?.get("limit"), "5");
    assert.deepEqual(
      chosen.items.map((i) => i.id),
      ["11", "12", "13", "14", "15"].map((n) => `${ep.key}_${n}`),
    );
  });

  test(`${ep.name}.list walks every page at limit 100 and returns all items in order`, async () => {
    const queries = pagedServer(ep.path, ep.key, 250, 100);

    const all = await ep.list(client());

    assert.equal(all.length, 250);
    assert.equal(all[0]?.id, `${ep.key}_1`);
    assert.equal(all[249]?.id, `${ep.key}_250`);
    assert.deepEqual(
      queries.map((q) => [q.get("page"), q.get("limit")]),
      [
        ["1", "100"],
        ["2", "100"],
        ["3", "100"],
      ],
    );
  });

  test(`${ep.name}.list makes one request when everything fits on the first page`, async () => {
    const queries = pagedServer(ep.path, ep.key, 7, 100);

    const all = await ep.list(client());

    assert.equal(all.length, 7);
    assert.equal(queries.length, 1);
  });

  test(`${ep.name}.list returns an empty list for an empty page`, async () => {
    const queries = pagedServer(ep.path, ep.key, 0, 100);

    const all = await ep.list(client());

    assert.deepEqual(all, []);
    assert.equal(queries.length, 1);
  });
}

test("templates.list sends the label filter on every page, and listPage beside page/limit", async () => {
  const queries = pagedServer("/api/v1/spaces/space_1/templates", "templates", 150, 100);

  const all = await client().templates.list("space_1", { labels: { env: "ci", team: "a" } });

  assert.equal(all.length, 150);
  assert.equal(queries.length, 2);
  for (const q of queries) {
    assert.deepEqual(q.getAll("label"), ["env=ci", "team=a"]);
    assert.equal(q.get("limit"), "100");
  }

  const queries2 = pagedServer("/api/v1/spaces/space_1/templates", "templates", 25, 10);
  const page = await client().templates.listPage("space_1", {
    labels: { env: "ci" },
    page: 2,
    limit: 5,
  });
  assert.deepEqual(queries2[0]?.getAll("label"), ["env=ci"]);
  assert.equal(queries2[0]?.get("page"), "2");
  assert.equal(queries2[0]?.get("limit"), "5");
  assert.equal(page.templates.length, 5);
});

test("a later page failure throws KrovaError, not a partial list", async () => {
  let calls = 0;
  handler = (req, res) => {
    calls += 1;
    const url = new URL(req.url ?? "", "http://x");
    const page = Number(url.searchParams.get("page"));
    if (page === 2) return json(res, 500, { error: "boom" });
    json(res, 200, {
      backups: [{ id: "bk_1" }],
      pagination: { page, limit: 100, total: 200, totalPages: 2 },
    });
  };

  await assert.rejects(
    () => client().backups.list("space_1"),
    (err: unknown) => err instanceof KrovaError && err.status === 500,
  );
  assert.equal(calls, 2);
});

// ── backup shares: each direction has its own pagination ────────────────────

function share(id: string) {
  return { id };
}

function pagedSharesServer(incomingTotal: number, outgoingTotal: number) {
  const queries: URLSearchParams[] = [];
  handler = (req, res) => {
    const url = new URL(req.url ?? "", "http://x");
    assert.equal(url.pathname, "/api/v1/spaces/space_1/backup-shares");
    queries.push(url.searchParams);
    const page = Math.max(1, Number(url.searchParams.get("page") ?? "1"));
    const limit = Math.min(100, Math.max(1, Number(url.searchParams.get("limit") ?? "10")));
    const slice = (prefix: string, total: number) => {
      const start = (page - 1) * limit;
      return Array.from(
        { length: Math.max(0, Math.min(limit, total - start)) },
        (_, i) => share(`${prefix}_${start + i + 1}`),
      );
    };
    json(res, 200, {
      incoming: slice("in", incomingTotal),
      outgoing: slice("out", outgoingTotal),
      pagination: {
        incoming: {
          page,
          limit,
          total: incomingTotal,
          totalPages: Math.ceil(incomingTotal / limit),
        },
        outgoing: {
          page,
          limit,
          total: outgoingTotal,
          totalPages: Math.ceil(outgoingTotal / limit),
        },
      },
    });
  };
  return queries;
}

test("backupShares.listPage returns one page with each direction's own pagination", async () => {
  const queries = pagedSharesServer(25, 7);

  const page = await client().backupShares.listPage("space_1", { page: 2, limit: 5 });

  assert.equal(queries.length, 1);
  assert.equal(queries[0]?.get("page"), "2");
  assert.equal(queries[0]?.get("limit"), "5");
  assert.deepEqual(
    page.incoming.map((s) => s.id),
    ["in_6", "in_7", "in_8", "in_9", "in_10"],
  );
  assert.deepEqual(page.outgoing.map((s) => s.id), ["out_6", "out_7"]);
  assert.deepEqual(page.pagination.incoming, { page: 2, limit: 5, total: 25, totalPages: 5 });
  assert.deepEqual(page.pagination.outgoing, { page: 2, limit: 5, total: 7, totalPages: 2 });
});

test("backupShares.list walks both directions independently at limit 100", async () => {
  const queries = pagedSharesServer(150, 250);

  const list = await client().backupShares.list("space_1");

  assert.equal(list.incoming.length, 150);
  assert.equal(list.outgoing.length, 250);
  assert.equal(list.incoming[149]?.id, "in_150");
  assert.equal(list.outgoing[249]?.id, "out_250");
  assert.deepEqual(
    queries.map((q) => [q.get("page"), q.get("limit")]),
    [
      ["1", "100"],
      ["2", "100"],
      ["3", "100"],
    ],
  );
});

test("backupShares.list stops when the longer direction reaches its last page", async () => {
  pagedSharesServer(7, 150);

  const list = await client().backupShares.list("space_1");

  assert.equal(list.incoming.length, 7);
  assert.equal(list.outgoing.length, 150);
});

test("backupShares.list returns empty lists when neither direction has a share", async () => {
  const queries = pagedSharesServer(0, 0);

  const list = await client().backupShares.list("space_1");

  assert.deepEqual(list, { incoming: [], outgoing: [] });
  assert.equal(queries.length, 1);
});

test("backupShares.list throws KrovaError when a later page fails", async () => {
  handler = (req, res) => {
    const page = Number(new URL(req.url ?? "", "http://x").searchParams.get("page"));
    if (page === 2) return json(res, 500, { error: "boom" });
    json(res, 200, {
      incoming: [{ id: "in_1" }],
      outgoing: [{ id: "out_1" }],
      pagination: {
        incoming: { page: 1, limit: 100, total: 150, totalPages: 2 },
        outgoing: { page: 1, limit: 100, total: 1, totalPages: 1 },
      },
    });
  };

  await assert.rejects(
    () => client().backupShares.list("space_1"),
    (err: unknown) => err instanceof KrovaError && err.status === 500,
  );
});
