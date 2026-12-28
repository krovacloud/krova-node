import assert from "node:assert/strict";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { after, before, test } from "node:test";
import { KrovaClient, KrovaError } from "../src/index.js";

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

const client = () => new KrovaClient({ apiKey: "kro_test", baseUrl, maxRetries: 0 });

/** Records the method, URL, Idempotency-Key header and body of the one request a test makes. */
function record(status: number, payload: unknown) {
  const seen: { method?: string; url?: string; key?: string | string[]; body?: string } = {};
  handler = (req, res, body) => {
    seen.method = req.method;
    seen.url = req.url;
    seen.key = req.headers["idempotency-key"];
    seen.body = body;
    json(res, status, payload);
  };
  return seen;
}

const PREVIEW = {
  id: "prev_1",
  cubeId: "cube_1",
  port: 3000,
  mode: "view",
  status: "creating",
  hostname: "3000-abc.s03.2sc.dev",
  expiresAt: "2026-01-01T01:00:00Z",
  createdAt: "2026-01-01T00:00:00Z",
  readyAt: null,
  endedAt: null,
  endReason: null,
};

for (const name of ["pause", "resume"] as const) {
  test(`cubes.${name} POSTs to /${name} and resolves to { success, cube }`, async () => {
    // The Cube is claimed before the API answers: a pause reads stopping, a resume booting.
    const cube = name === "pause" ? { state: "stopping", operation: "pausing" } : { state: "booting", operation: "resuming" };
    const seen = record(200, { success: true, cube: { id: "cube_1", ...cube } });
    const result = await client().cubes[name]("space_1", "cube_1");
    assert.equal(seen.method, "POST");
    assert.equal(seen.url, `/api/v1/spaces/space_1/cubes/cube_1/${name}`);
    assert.equal(seen.key, undefined);
    assert.equal(result.success, true);
    assert.equal(result.cube?.id, "cube_1");
    assert.equal(result.cube?.operation, name === "pause" ? "pausing" : "resuming");
  });

  test(`cubes.${name} sends the Idempotency-Key header when given`, async () => {
    const seen = record(200, { success: true, cube: null });
    const result = await client().cubes[name]("space_1", "cube_1", { idempotencyKey: "key-1" });
    assert.equal(seen.key, "key-1");
    assert.equal(result.cube, null);
  });

  test(`cubes.${name} throws a KrovaError with the status on a refusal`, async () => {
    record(409, { error: "The Cube is not in the right state.", code: "not_paused" });
    await assert.rejects(
      () => client().cubes[name]("space_1", "cube_1"),
      (err: unknown) =>
        err instanceof KrovaError && err.status === 409 && err.code === "not_paused",
    );
  });
}

test("previews.list GETs the previews of a Cube and unwraps the array", async () => {
  const seen = record(200, { previews: [PREVIEW] });
  const previews = await client().previews.list("space_1", "cube_1");
  assert.equal(seen.method, "GET");
  const url = new URL(seen.url ?? "", "http://x");
  assert.equal(url.pathname, "/api/v1/spaces/space_1/cubes/cube_1/previews");
  assert.equal(url.searchParams.get("page"), "1");
  assert.equal(url.searchParams.get("limit"), "100");
  assert.deepEqual(previews.map((p) => p.id), ["prev_1"]);
});

test("previews.create POSTs the body and returns the preview with its one-time link", async () => {
  const seen = record(202, { preview: PREVIEW, link: "https://3000-abc.s03.2sc.dev/?krova_token=t" });
  const created = await client().previews.create(
    "space_1",
    "cube_1",
    { port: 3000, ttlSeconds: 600, mode: "view" },
    { idempotencyKey: "key-2" },
  );
  assert.equal(seen.method, "POST");
  assert.equal(seen.url, "/api/v1/spaces/space_1/cubes/cube_1/previews");
  assert.equal(seen.key, "key-2");
  assert.deepEqual(JSON.parse(seen.body ?? ""), { port: 3000, ttlSeconds: 600, mode: "view" });
  assert.equal(created.preview.id, "prev_1");
  assert.equal(created.link, "https://3000-abc.s03.2sc.dev/?krova_token=t");
});

test("previews.create on an idempotent replay returns link null and linkShownOnce", async () => {
  record(202, { preview: PREVIEW, link: null, linkShownOnce: true });
  const created = await client().previews.create("space_1", "cube_1", { port: 3000 });
  assert.equal(created.link, null);
  assert.equal(created.linkShownOnce, true);
});

test("previews.create sends no Idempotency-Key header when none is given", async () => {
  const seen = record(202, { preview: PREVIEW, link: "https://x" });
  await client().previews.create("space_1", "cube_1", { port: 3000 });
  assert.equal(seen.key, undefined);
});

test("previews.create throws a KrovaError on a 503", async () => {
  record(503, { error: "The preview service is not available right now.", code: "unavailable" });
  await assert.rejects(
    () => client().previews.create("space_1", "cube_1", { port: 3000 }),
    (err: unknown) => err instanceof KrovaError && err.status === 503,
  );
});

test("previews.get GETs one preview and unwraps it", async () => {
  const seen = record(200, { preview: PREVIEW });
  const preview = await client().previews.get("space_1", "cube_1", "prev_1");
  assert.equal(seen.method, "GET");
  assert.equal(seen.url, "/api/v1/spaces/space_1/cubes/cube_1/previews/prev_1");
  assert.equal(preview.id, "prev_1");
});

test("previews.delete DELETEs the preview and returns it (revoke started)", async () => {
  const seen = record(202, { preview: { ...PREVIEW, status: "revoking" } });
  const preview = await client().previews.delete("space_1", "cube_1", "prev_1");
  assert.equal(seen.method, "DELETE");
  assert.equal(seen.url, "/api/v1/spaces/space_1/cubes/cube_1/previews/prev_1");
  assert.equal(preview.status, "revoking");
});

test("previews.get throws a KrovaError on a 404", async () => {
  record(404, { error: "Not found" });
  await assert.rejects(
    () => client().previews.get("space_1", "cube_1", "missing"),
    (err: unknown) => err instanceof KrovaError && err.status === 404,
  );
});
