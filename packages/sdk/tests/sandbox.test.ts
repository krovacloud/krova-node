import assert from "node:assert/strict";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { after, before, test } from "node:test";
import { ExtendRefusedError, KrovaClient, KrovaError } from "../src/index.js";

type Handler = (req: IncomingMessage, res: ServerResponse, body: string) => void;

let server: Server;
let baseUrl: string;
let handler: Handler;

before(async () => {
  server = createServer((req, res) => {
    let body = "";
    req.on("data", (chunk) => {
      body += chunk;
    });
    req.on("end", () => handler(req, res, body));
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

/** Records the method, URL and body of the one request a test makes. */
function record(status: number, payload: unknown) {
  const seen: { method?: string; url?: string; body?: string } = {};
  handler = (req, res, body) => {
    seen.method = req.method;
    seen.url = req.url;
    seen.body = body;
    json(res, status, payload);
  };
  return seen;
}

test("cubes.setDeleteAfter PATCHes { deleteAfter } and returns the updated Cube", async () => {
  const seen = record(200, {
    cube: { id: "cube_1", deleteAfter: 1440, deleteAt: "2026-12-01T12:00:00.000Z", sandbox: true },
  });

  const cube = await client().cubes.setDeleteAfter("space_1", "cube_1", 1440);

  assert.equal(seen.method, "PATCH");
  assert.equal(seen.url, "/api/v1/spaces/space_1/cubes/cube_1");
  assert.deepEqual(JSON.parse(seen.body ?? ""), { deleteAfter: 1440 });
  assert.equal(cube.deleteAt, "2026-12-01T12:00:00.000Z");
});

test("cubes.setDeleteAfter sends null to remove the deadline", async () => {
  const seen = record(200, { cube: { id: "cube_1", deleteAfter: null, deleteAt: null } });

  const cube = await client().cubes.setDeleteAfter("space_1", "cube_1", null);

  assert.deepEqual(JSON.parse(seen.body ?? ""), { deleteAfter: null });
  assert.equal(cube.deleteAt, null);
});

test("cubes.setDeleteAfter throws KrovaError with the server message on a 400", async () => {
  handler = (_req, res) =>
    json(res, 400, {
      error:
        "deleteAfter must be a whole number of minutes from 5 to 43200 (30 days), or null to remove the deadline.",
    });

  await assert.rejects(
    () => client().cubes.setDeleteAfter("space_1", "cube_1", 4),
    (err: unknown) => {
      assert.ok(err instanceof KrovaError);
      assert.equal(err.status, 400);
      assert.match(err.message, /from 5 to 43200/);
      return true;
    },
  );
});

test("cubes.setDeleteAfter surfaces the 409 for a Cube that is already being deleted", async () => {
  handler = (_req, res) => json(res, 409, { error: "This Cube is already being deleted." });

  await assert.rejects(
    () => client().cubes.setDeleteAfter("space_1", "cube_1", 60),
    (err: unknown) => {
      assert.ok(err instanceof KrovaError);
      assert.equal(err.status, 409);
      return true;
    },
  );
});

test("cubes.setDeleteAfter throws when the 200 response has no cube", async () => {
  handler = (_req, res) => json(res, 200, {});

  await assert.rejects(
    () => client().cubes.setDeleteAfter("space_1", "cube_1", 60),
    /Set delete-after response had no `cube`/,
  );
});

test("cubes.setSandbox PATCHes { sandbox } for true and for false", async () => {
  const bodies: unknown[] = [];
  handler = (_req, res, raw) => {
    bodies.push(JSON.parse(raw));
    json(res, 200, { cube: { id: "cube_1", sandbox: true } });
  };

  await client().cubes.setSandbox("space_1", "cube_1", true);
  await client().cubes.setSandbox("space_1", "cube_1", false);

  assert.deepEqual(bodies, [{ sandbox: true }, { sandbox: false }]);
});

test("cubes.setLabels PATCHes the whole map, and {} clears it", async () => {
  const bodies: unknown[] = [];
  handler = (_req, res, raw) => {
    bodies.push(JSON.parse(raw));
    json(res, 200, { cube: { id: "cube_1", labels: {} } });
  };

  await client().cubes.setLabels("space_1", "cube_1", { team: "ml", env: "ci" });
  await client().cubes.setLabels("space_1", "cube_1", {});

  assert.deepEqual(bodies, [{ labels: { team: "ml", env: "ci" } }, { labels: {} }]);
});

test("cubes.create passes the sandbox options through", async () => {
  const seen = record(201, { cube: { id: "cube_1", sandbox: true } });

  await client().cubes.create("space_1", {
    name: "ci-1",
    image: "ubuntu-24.04",
    resources: { vcpu: 1, ramGb: 1, diskGb: 10 },
    sshPublicKey: "ssh-ed25519 AAAA",
    sandbox: true,
    deleteAfter: 120,
    deleteWhenStopped: true,
    idleAction: "delete",
    idleTimeoutMinutes: 30,
    autoSnapshots: false,
    backupOnDelete: false,
    labels: { run: "42" },
  });

  const body = JSON.parse(seen.body ?? "");
  assert.equal(body.sandbox, true);
  assert.equal(body.deleteAfter, 120);
  assert.equal(body.deleteWhenStopped, true);
  assert.equal(body.idleAction, "delete");
  assert.equal(body.autoSnapshots, false);
  assert.equal(body.backupOnDelete, false);
  assert.deepEqual(body.labels, { run: "42" });
});

test("cubes.list sends no query when there are no labels", async () => {
  for (const opts of [undefined, {}, { labels: {} }]) {
    const seen = record(200, { cubes: [], pagination: {} });
    await client().cubes.list("space_1", opts);
    assert.equal(seen.url, "/api/v1/spaces/space_1/cubes");
  }
});

test("cubes.list repeats label=key=value once per pair", async () => {
  const seen = record(200, { cubes: [], pagination: {} });

  await client().cubes.list("space_1", { labels: { team: "ml", env: "ci" } });

  const url = new URL(seen.url ?? "", "http://x");
  assert.equal(url.pathname, "/api/v1/spaces/space_1/cubes");
  assert.deepEqual(url.searchParams.getAll("label"), ["team=ml", "env=ci"]);
  assert.deepEqual([...url.searchParams.keys()], ["label", "label"]);
});

test("cubes.list sends an empty value as key=", async () => {
  const seen = record(200, { cubes: [], pagination: {} });

  await client().cubes.list("space_1", { labels: { flag: "" } });

  const url = new URL(seen.url ?? "", "http://x");
  assert.deepEqual(url.searchParams.getAll("label"), ["flag="]);
});

test("cubes.list throws on a 400 for a bad filter and on a 503 during the deploy window, never an unfiltered list", async () => {
  handler = (_req, res) =>
    json(res, 400, { error: "A list request can filter by at most 10 labels." });
  await assert.rejects(
    () => client().cubes.list("space_1", { labels: { a: "b" } }),
    (err: unknown) => err instanceof KrovaError && err.status === 400,
  );

  const noRetry = new KrovaClient({ apiKey: "kro_test", baseUrl, maxRetries: 0 });
  handler = (_req, res) => json(res, 503, { error: "Try again in a minute." });
  await assert.rejects(
    () => noRetry.cubes.list("space_1", { labels: { a: "b" } }),
    (err: unknown) => err instanceof KrovaError && err.status === 503,
  );
});

// ── Review fixes: extend only extends, non-finite numbers, one-PATCH update, encoding ──

/** Every request the mock sees, in order. */
function recordAll(
  respondTo: (method: string | undefined, url: string | undefined) => [number, unknown],
) {
  const seen: { method?: string; url?: string; body?: string }[] = [];
  handler = (req, res, body) => {
    seen.push({ method: req.method, url: req.url, body });
    const [status, payload] = respondTo(req.method, req.url);
    json(res, status, payload);
  };
  return seen;
}

const inMinutes = (m: number) => new Date(Date.now() + m * 60_000).toISOString();

test("cubes.extendDeleteAfter reads the Cube, then PATCHes only when the new deadline is later", async () => {
  const seen = recordAll((method) =>
    method === "GET"
      ? [200, { cube: { id: "cube_1", deleteAt: inMinutes(60) } }]
      : [200, { cube: { id: "cube_1", deleteAt: inMinutes(120) } }],
  );

  const cube = await client().cubes.extendDeleteAfter("space_1", "cube_1", 120);

  assert.deepEqual(
    seen.map((r) => r.method),
    ["GET", "PATCH"],
  );
  assert.equal(seen[0]?.url, "/api/v1/spaces/space_1/cubes/cube_1");
  assert.deepEqual(JSON.parse(seen[1]?.body ?? ""), { deleteAfter: 120 });
  assert.ok(cube.deleteAt);
});

test("cubes.extendDeleteAfter refuses a Cube with no deadline, and sends no PATCH", async () => {
  for (const deleteAt of [null, undefined]) {
    const seen = recordAll(() => [200, { cube: { id: "cube_1", deleteAt } }]);
    await assert.rejects(
      () => client().cubes.extendDeleteAfter("space_1", "cube_1", 60),
      (err: unknown) => {
        assert.ok(err instanceof ExtendRefusedError);
        assert.equal(err.reason, "no-deadline");
        assert.match(err.message, /no delete deadline/);
        assert.match(err.message, /setDeleteAfter/);
        return true;
      },
    );
    assert.deepEqual(
      seen.map((r) => r.method),
      ["GET"],
      "only the read was sent",
    );
  }
});

test("cubes.extendDeleteAfter refuses an earlier deadline, and sends no PATCH", async () => {
  const deleteAt = inMinutes(7 * 1440);
  const seen = recordAll(() => [200, { cube: { id: "cube_1", deleteAt } }]);

  await assert.rejects(
    () => client().cubes.extendDeleteAfter("space_1", "cube_1", 5),
    (err: unknown) => {
      assert.ok(err instanceof ExtendRefusedError);
      assert.equal(err.reason, "earlier");
      assert.equal(err.deleteAt, deleteAt);
      assert.ok(err.message.includes(deleteAt), "names the current deadline");
      return true;
    },
  );
  assert.deepEqual(
    seen.map((r) => r.method),
    ["GET"],
  );
});

test("cubes.extendDeleteAfter refuses a deadline it cannot read", async () => {
  const seen = recordAll(() => [200, { cube: { id: "cube_1", deleteAt: "not a date" } }]);
  await assert.rejects(
    () => client().cubes.extendDeleteAfter("space_1", "cube_1", 60),
    (err: unknown) => err instanceof ExtendRefusedError && err.reason === "no-deadline",
  );
  assert.deepEqual(
    seen.map((r) => r.method),
    ["GET"],
  );
});

test("cubes.extendDeleteAfter rejects a bad number before any request", async () => {
  const seen = recordAll(() => [200, { cube: { id: "cube_1" } }]);
  for (const bad of [Number.NaN, Number.POSITIVE_INFINITY, 1.5]) {
    await assert.rejects(
      () => client().cubes.extendDeleteAfter("space_1", "cube_1", bad),
      TypeError,
    );
  }
  assert.equal(seen.length, 0);
});

test("NaN and Infinity are rejected instead of being sent as null, which would remove the deadline", async () => {
  const seen = recordAll(() => [200, { cube: { id: "cube_1" } }]);
  for (const bad of [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY]) {
    await assert.rejects(() => client().cubes.setDeleteAfter("space_1", "cube_1", bad), TypeError);
    await assert.rejects(() => client().cubes.setIdleTimeout("space_1", "cube_1", bad), TypeError);
    await assert.rejects(
      () => client().cubes.patch("space_1", "cube_1", { deleteAfter: bad }),
      TypeError,
    );
    await assert.rejects(
      () =>
        client().cubes.create("space_1", {
          name: "x",
          image: "ubuntu-24.04",
          resources: { vcpu: 1, ramGb: 1, diskGb: 10 },
          sshPublicKey: "ssh-ed25519 AAAA",
          deleteAfter: bad,
        }),
      TypeError,
    );
  }
  // A fraction is no whole number of minutes either; null is still allowed.
  await assert.rejects(() => client().cubes.setDeleteAfter("space_1", "cube_1", 1.5), TypeError);
  assert.equal(seen.length, 0, "no request was sent");
  await client().cubes.setDeleteAfter("space_1", "cube_1", null);
  assert.deepEqual(JSON.parse(seen[0]?.body ?? ""), { deleteAfter: null });
});

test("cubes.patch sends every field in ONE PATCH", async () => {
  const seen = recordAll(() => [200, { cube: { id: "cube_1" } }]);

  await client().cubes.patch("space_1", "cube_1", { idleTimeoutMinutes: 30, deleteAfter: 90 });

  assert.equal(seen.length, 1);
  assert.equal(seen[0]?.method, "PATCH");
  assert.deepEqual(JSON.parse(seen[0]?.body ?? ""), { idleTimeoutMinutes: 30, deleteAfter: 90 });
});

test("cubes.list encodes label values with &, #, = and spaces as one term each", async () => {
  const seen = record(200, { cubes: [], pagination: {} });

  await client().cubes.list("space_1", {
    labels: { a: "x&label=evil=1", b: "c#d", c: "e=f", d: "g h" },
  });

  const url = new URL(seen.url ?? "", "http://x");
  assert.deepEqual(url.searchParams.getAll("label"), [
    "a=x&label=evil=1",
    "b=c#d",
    "c=e=f",
    "d=g h",
  ]);
  assert.deepEqual([...url.searchParams.keys()], ["label", "label", "label", "label"]);
  assert.ok(!(seen.url ?? "").includes("evil=1&"), "a value cannot add a parameter");
});
