import assert from "node:assert/strict";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { after, before, test } from "node:test";
import { KrovaClient, KrovaError } from "../src/index.js";

// The retry middleware in client.ts: only 429 and 503 retry, at most `maxRetries` times, the
// request is re-sent as it was (headers and body), and the last response is what the caller sees.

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

function reply(res: ServerResponse, status: number, payload: unknown, headers: Record<string, string> = {}): void {
  res.writeHead(status, { "content-type": "application/json", ...headers });
  res.end(JSON.stringify(payload));
}

test("a 500 is not retried", async () => {
  let calls = 0;
  handler = (_req, res) => {
    calls += 1;
    reply(res, 500, { error: "boom" });
  };
  const client = new KrovaClient({ apiKey: "kro_x", baseUrl, maxRetries: 3 });
  await assert.rejects(() => client.cubes.list("space_1"), (err: unknown) => err instanceof KrovaError && err.status === 500);
  assert.equal(calls, 1);
});

test("a 409 and a 404 are not retried", async () => {
  for (const status of [409, 404]) {
    let calls = 0;
    handler = (_req, res) => {
      calls += 1;
      reply(res, status, { error: "no" });
    };
    const client = new KrovaClient({ apiKey: "kro_x", baseUrl, maxRetries: 3 });
    await assert.rejects(() => client.cubes.list("space_1"), (err: unknown) => err instanceof KrovaError && err.status === status);
    assert.equal(calls, 1, `status ${status}`);
  }
});

test("a 429 that never clears is tried 1 + maxRetries times, then the last response is thrown as a KrovaError", async () => {
  let calls = 0;
  handler = (_req, res) => {
    calls += 1;
    reply(res, 429, { error: "Rate limit exceeded", code: "rate_limited" }, { "retry-after": "0", "x-request-id": `req_${calls}` });
  };
  const client = new KrovaClient({ apiKey: "kro_x", baseUrl, maxRetries: 2 });
  await assert.rejects(
    () => client.cubes.list("space_1"),
    (err: unknown) => {
      assert.ok(err instanceof KrovaError);
      assert.equal(err.status, 429);
      assert.equal(err.requestId, "req_3", "the error is built from the last attempt");
      return true;
    },
  );
  assert.equal(calls, 3);
});

test("maxRetries 0 makes a single attempt on a 429", async () => {
  let calls = 0;
  handler = (_req, res) => {
    calls += 1;
    reply(res, 429, { error: "slow down" }, { "retry-after": "0" });
  };
  const client = new KrovaClient({ apiKey: "kro_x", baseUrl, maxRetries: 0 });
  await assert.rejects(() => client.cubes.list("space_1"), (err: unknown) => err instanceof KrovaError && err.status === 429);
  assert.equal(calls, 1);
});

test("a 429 then a 503 then a 200: each transient status is retried in turn", async () => {
  let calls = 0;
  handler = (_req, res) => {
    calls += 1;
    if (calls === 1) return reply(res, 429, { error: "slow" }, { "retry-after": "0" });
    if (calls === 2) return reply(res, 503, { error: "busy" }, { "retry-after": "0" });
    reply(res, 200, { data: [] });
  };
  const client = new KrovaClient({ apiKey: "kro_x", baseUrl, maxRetries: 2 });
  assert.deepEqual(await client.cubes.list("space_1"), { data: [] });
  assert.equal(calls, 3);
});

test("the retry re-sends the auth header, the Idempotency-Key and the method", async () => {
  const seen: { method?: string; key?: string | string[]; auth?: string | string[]; body: string }[] = [];
  handler = (req, res, body) => {
    seen.push({ method: req.method, key: req.headers["idempotency-key"], auth: req.headers["x-api-key"], body });
    if (seen.length === 1) return reply(res, 503, { error: "busy" }, { "retry-after": "0" });
    reply(res, 200, { success: true, cube: null });
  };
  const client = new KrovaClient({ apiKey: "kro_secret", baseUrl, maxRetries: 2 });
  await client.cubes.pause("space_1", "cube_1", { idempotencyKey: "idem-retry-1" });
  assert.equal(seen.length, 2);
  assert.deepEqual(seen[1], seen[0], "the second attempt is the same request as the first");
  assert.equal(seen[1]?.key, "idem-retry-1");
  assert.equal(seen[1]?.auth, "kro_secret");
  assert.equal(seen[1]?.method, "POST");
});

test("a Retry-After given as an HTTP date in the past waits no time", async () => {
  let calls = 0;
  handler = (_req, res) => {
    calls += 1;
    if (calls === 1) {
      return reply(res, 429, { error: "slow" }, { "retry-after": new Date(Date.now() - 60_000).toUTCString() });
    }
    reply(res, 200, { data: [] });
  };
  const client = new KrovaClient({ apiKey: "kro_x", baseUrl, maxRetries: 1 });
  const started = Date.now();
  await client.cubes.list("space_1");
  assert.equal(calls, 2);
  assert.ok(Date.now() - started < 400, "no backoff was added to a past date");
});

test("a network error is not retried and surfaces to the caller", async () => {
  let calls = 0;
  const failing = (async () => {
    calls += 1;
    throw new TypeError("fetch failed");
  }) as typeof fetch;
  const client = new KrovaClient({ apiKey: "kro_x", baseUrl, maxRetries: 3, fetch: failing });
  await assert.rejects(() => client.cubes.list("space_1"), /fetch failed/);
  assert.equal(calls, 1);
});

// A 503 is not proof that a call did nothing. For the calls that create a Cube or move money, a repeat could charge twice, so a 503 is repeated only when the server can recognize the repeat. A 429 is answered before the call runs and is always repeated.
const createBody = {
  name: "ci",
  image: "ubuntu-24.04",
  resources: { vcpu: 2, ramGb: 4, diskGb: 40 },
  sshPublicKey: "ssh-ed25519 AAAA... you@host",
  billing: "monthly",
} as const;

const money: { name: string; call: (c: KrovaClient, opts?: { idempotencyKey: string }) => Promise<unknown> }[] = [
  { name: "cubes.create", call: (c, o) => c.cubes.create("space_1", { ...createBody }, o) },
  { name: "pool.set", call: (c, o) => c.pool.set("space_1", { vcpu: 4, diskGb: 80 }, o) },
  { name: "cubes.promote", call: (c, o) => c.cubes.promote("space_1", "cube_1", o) },
  { name: "cubes.convert", call: (c, o) => c.cubes.convert("space_1", "cube_1", o) },
  { name: "cubes.migrate", call: (c, o) => c.cubes.migrate("space_1", "cube_1", o) },
  { name: "cubes.resize", call: (c, o) => c.cubes.resize("space_1", "cube_1", { vcpu: 4 }, o) },
];

for (const m of money) {
  test(`${m.name} is not repeated after a 503 without an idempotency key, so it cannot charge twice`, async () => {
    let calls = 0;
    handler = (_req, res) => {
      calls += 1;
      reply(res, 503, { error: "busy" }, { "retry-after": "0" });
    };
    const client = new KrovaClient({ apiKey: "kro_x", baseUrl, maxRetries: 2 });
    await assert.rejects(() => m.call(client), (err: unknown) => err instanceof KrovaError && err.status === 503);
    assert.equal(calls, 1);
  });

  test(`${m.name} is repeated after a 503 when it carries an idempotency key`, async () => {
    const keys: (string | string[] | undefined)[] = [];
    handler = (req, res) => {
      keys.push(req.headers["idempotency-key"]);
      if (keys.length === 1) return reply(res, 503, { error: "busy" }, { "retry-after": "0" });
      reply(res, 500, { error: "stop here" });
    };
    const client = new KrovaClient({ apiKey: "kro_x", baseUrl, maxRetries: 2 });
    await assert.rejects(() => m.call(client, { idempotencyKey: "once-1" }), (err: unknown) => err instanceof KrovaError && err.status === 500);
    assert.deepEqual(keys, ["once-1", "once-1"]);
  });

  test(`${m.name} is repeated after a 429 even without a key`, async () => {
    let calls = 0;
    handler = (_req, res) => {
      calls += 1;
      if (calls === 1) return reply(res, 429, { error: "slow" }, { "retry-after": "0" });
      reply(res, 500, { error: "stop here" });
    };
    const client = new KrovaClient({ apiKey: "kro_x", baseUrl, maxRetries: 2 });
    await assert.rejects(() => m.call(client), (err: unknown) => err instanceof KrovaError && err.status === 500);
    assert.equal(calls, 2);
  });
}

test("pool.set with a requestId is repeated after a 503: the server dedupes an increase by it", async () => {
  const bodies: string[] = [];
  handler = (_req, res, body) => {
    bodies.push(body);
    if (bodies.length === 1) return reply(res, 503, { error: "busy" }, { "retry-after": "0" });
    reply(res, 500, { error: "stop here" });
  };
  const client = new KrovaClient({ apiKey: "kro_x", baseUrl, maxRetries: 2 });
  await assert.rejects(
    () => client.pool.set("space_1", { vcpu: 4, diskGb: 80, requestId: "pool-change-0001" }),
    (err: unknown) => err instanceof KrovaError && err.status === 500,
  );
  assert.equal(bodies.length, 2);
  assert.equal(bodies[1], bodies[0], "the same body, so the same requestId");
});

test("a 503 on a call that is not about money is still repeated (pause says it is retryable)", async () => {
  let calls = 0;
  handler = (_req, res) => {
    calls += 1;
    if (calls === 1) return reply(res, 503, { error: "no room", code: "pause_host_full" }, { "retry-after": "0" });
    reply(res, 200, { success: true, cube: null });
  };
  const client = new KrovaClient({ apiKey: "kro_x", baseUrl, maxRetries: 2 });
  await client.cubes.pause("space_1", "cube_1");
  assert.equal(calls, 2);
});
