import assert from "node:assert/strict";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { after, before, test } from "node:test";
import { KrovaClient } from "../src/index.js";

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

const CALLS = [
  {
    name: "domains.create",
    url: "/api/v1/spaces/space_1/cubes/cube_1/domains",
    answer: { domain: { id: "dom_1", domain: "a.example.com" }, records: [] },
    call: (opts?: { idempotencyKey?: string }) =>
      client().domains.create("space_1", "cube_1", { domain: "a.example.com", port: 80 }, opts),
  },
  {
    name: "snapshots.create",
    url: "/api/v1/spaces/space_1/cubes/cube_1/snapshots",
    answer: { snapshot: { id: "snap_1" } },
    call: (opts?: { idempotencyKey?: string }) =>
      client().snapshots.create("space_1", "cube_1", { name: "before" }, opts),
  },
  {
    name: "tcpMappings.create",
    url: "/api/v1/spaces/space_1/cubes/cube_1/tcp-mappings",
    answer: { tcpMapping: { id: "tcp_1" } },
    call: (opts?: { idempotencyKey?: string }) =>
      client().tcpMappings.create("space_1", "cube_1", { cubePort: 5432, label: "db" }, opts),
  },
] as const;

for (const c of CALLS) {
  test(`${c.name} sends the Idempotency-Key header when given`, async () => {
    const seen = record(201, c.answer);
    await c.call({ idempotencyKey: "key-123" });
    assert.equal(seen.url, c.url);
    assert.equal(seen.key, "key-123");
  });

  test(`${c.name} sends no Idempotency-Key header when none is given`, async () => {
    const seen = record(201, c.answer);
    await c.call();
    assert.equal(seen.key, undefined);
  });
}

test("snapshots.create with no body still POSTs an empty object", async () => {
  const seen = record(201, { snapshot: { id: "snap_1" } });
  await client().snapshots.create("space_1", "cube_1", undefined, { idempotencyKey: "k" });
  assert.equal(seen.body, "{}");
  assert.equal(seen.key, "k");
});

test("tcpMappings.create sends the label in the body", async () => {
  const seen = record(201, { tcpMapping: { id: "tcp_1" } });
  await client().tcpMappings.create("space_1", "cube_1", { cubePort: 5432, label: "db" });
  assert.deepEqual(JSON.parse(seen.body ?? ""), { cubePort: 5432, label: "db" });
});

test("cubes.setSshPort PUTs { cubePort } to the ssh-port path", async () => {
  const seen = record(200, { success: true });
  await client().cubes.setSshPort("space_1", "cube_1", 2222);
  assert.equal(seen.method, "PUT");
  assert.equal(seen.url, "/api/v1/spaces/space_1/cubes/cube_1/ssh-port");
  assert.deepEqual(JSON.parse(seen.body ?? ""), { cubePort: 2222 });
});

test("cubes.update is the old name for setSshPort and still PUTs the ssh port", async () => {
  const seen = record(200, { success: true });
  await client().cubes.update("space_1", "cube_1", { cubePort: 2200 });
  assert.equal(seen.method, "PUT");
  assert.equal(seen.url, "/api/v1/spaces/space_1/cubes/cube_1/ssh-port");
  assert.deepEqual(JSON.parse(seen.body ?? ""), { cubePort: 2200 });
});
