import assert from "node:assert/strict";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { after, before, test } from "node:test";
import { KrovaClient, TerminationProtectedError } from "../src/index.js";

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

const QUEUED = { success: true, cube: { id: "cube_1", state: "running" } };

const CALLS = [
  {
    name: "cubes.delete",
    method: "DELETE",
    url: "/api/v1/spaces/space_1/cubes/cube_1",
    call: (opts?: { idempotencyKey?: string }) => client().cubes.delete("space_1", "cube_1", opts),
  },
  {
    name: "cubes.powerOff",
    method: "POST",
    url: "/api/v1/spaces/space_1/cubes/cube_1/power-off",
    call: (opts?: { idempotencyKey?: string }) => client().cubes.powerOff("space_1", "cube_1", opts),
  },
  {
    name: "cubes.restart",
    method: "POST",
    url: "/api/v1/spaces/space_1/cubes/cube_1/restart",
    call: (opts?: { idempotencyKey?: string }) => client().cubes.restart("space_1", "cube_1", opts),
  },
  {
    name: "cubes.wake",
    method: "POST",
    url: "/api/v1/spaces/space_1/cubes/cube_1/wake",
    call: (opts?: { idempotencyKey?: string }) => client().cubes.wake("space_1", "cube_1", opts),
  },
  {
    name: "cubes.restore",
    method: "POST",
    url: "/api/v1/spaces/space_1/cubes/cube_1/restore",
    call: (opts?: { idempotencyKey?: string }) =>
      client().cubes.restore("space_1", "cube_1", "snap_1", opts),
  },
] as const;

for (const c of CALLS) {
  test(`${c.name} sends the Idempotency-Key header when given`, async () => {
    const seen = record(200, QUEUED);
    await c.call({ idempotencyKey: "key-123" });
    assert.equal(seen.method, c.method);
    assert.equal(seen.url, c.url);
    assert.equal(seen.key, "key-123");
  });

  test(`${c.name} sends no Idempotency-Key header when none is given`, async () => {
    const seen = record(200, QUEUED);
    await c.call();
    assert.equal(seen.key, undefined);
  });
}

test("cubes.restore still sends the snapshot id in the body", async () => {
  const seen = record(200, QUEUED);
  await client().cubes.restore("space_1", "cube_1", "snap_1", { idempotencyKey: "k" });
  assert.deepEqual(JSON.parse(seen.body ?? ""), { snapshotId: "snap_1" });
});

test("cubes.powerOff sends no body unless force is given", async () => {
  const seen = record(200, QUEUED);
  await client().cubes.powerOff("space_1", "cube_1");
  assert.equal(seen.body, "");
});

test("cubes.powerOff sends { force: true } to skip the graceful shutdown", async () => {
  const seen = record(200, QUEUED);
  await client().cubes.powerOff("space_1", "cube_1", { force: true, idempotencyKey: "k" });
  assert.deepEqual(JSON.parse(seen.body ?? ""), { force: true });
  assert.equal(seen.key, "k");
});

test("cubes.powerOff sends { force: false } when it is given as false", async () => {
  const seen = record(200, QUEUED);
  await client().cubes.powerOff("space_1", "cube_1", { force: false });
  assert.deepEqual(JSON.parse(seen.body ?? ""), { force: false });
});

test("cubes.delete still throws TerminationProtectedError on the protected 409", async () => {
  record(409, { error: { code: "termination_protected", message: "Turn it off first.", cube: { id: "cube_1" } } });
  await assert.rejects(
    () => client().cubes.delete("space_1", "cube_1", { idempotencyKey: "k" }),
    (err: unknown) => err instanceof TerminationProtectedError,
  );
});

test("the cube actions resolve to the { success, cube } answer", async () => {
  record(200, QUEUED);
  const result = await client().cubes.wake("space_1", "cube_1");
  assert.equal(result.success, true);
  assert.equal(result.cube?.id, "cube_1");
});

test("cubes.restart resolves to the answer with its job id", async () => {
  record(200, { ...QUEUED, jobId: "job_9" });
  const result = await client().cubes.restart("space_1", "cube_1");
  assert.equal(result.jobId, "job_9");
});
