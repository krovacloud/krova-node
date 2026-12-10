import assert from "node:assert/strict";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { after, before, test } from "node:test";
import { KrovaClient } from "../src/index.js";
import { idempotencyParams } from "../src/idempotency.js";

// The server ignores an Idempotency-Key longer than 255 characters without a word: the action
// runs with no dedupe, and a retry runs it twice. So the client refuses one before any request,
// on every call that takes `idempotencyKey`.

let server: Server;
let baseUrl: string;
let requests = 0;

before(async () => {
  server = createServer((req, res) => {
    requests += 1;
    req.resume();
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ success: true, cube: null }));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/v1`;
});

after(async () => {
  await new Promise<void>((resolve, reject) =>
    server.close((err) => (err ? reject(err) : resolve())),
  );
});

const client = () => new KrovaClient({ apiKey: "kro_test", baseUrl, maxRetries: 0 });

type Opts = { idempotencyKey?: string };

const CALLS: [string, (opts: Opts) => Promise<unknown>][] = [
  ["cubes.create", (o) => client().cubes.create("space_1", { name: "web", image: "ubuntu-24.04", sshKey: "ssh-ed25519 AAAA" } as never, o)],
  ["cubes.resize", (o) => client().cubes.resize("space_1", "cube_1", { vcpu: 2 } as never, o)],
  ["cubes.delete", (o) => client().cubes.delete("space_1", "cube_1", o)],
  ["cubes.powerOff", (o) => client().cubes.powerOff("space_1", "cube_1", o)],
  ["cubes.restart", (o) => client().cubes.restart("space_1", "cube_1", o)],
  ["cubes.wake", (o) => client().cubes.wake("space_1", "cube_1", o)],
  ["cubes.pause", (o) => client().cubes.pause("space_1", "cube_1", o)],
  ["cubes.resume", (o) => client().cubes.resume("space_1", "cube_1", o)],
  ["cubes.restore", (o) => client().cubes.restore("space_1", "cube_1", "snap_1", o)],
  ["domains.create", (o) => client().domains.create("space_1", "cube_1", { domain: "a.example.com", port: 80 }, o)],
  ["previews.create", (o) => client().previews.create("space_1", "cube_1", { port: 3000 }, o)],
  ["snapshots.create", (o) => client().snapshots.create("space_1", "cube_1", { name: "before" }, o)],
  ["tcpMappings.create", (o) => client().tcpMappings.create("space_1", "cube_1", { cubePort: 5432 }, o)],
  ["backups.share", (o) => client().backups.share("space_1", "bkp_1", {} as never, o)],
];

for (const [name, call] of CALLS) {
  test(`${name} refuses an idempotency key over 255 characters, before any request`, async () => {
    requests = 0;
    await assert.rejects(
      call({ idempotencyKey: "k".repeat(256) }),
      (err: unknown) => {
        assert.ok(err instanceof TypeError);
        assert.match(err.message, /idempotencyKey must be 1 to 255 characters \(got 256\)/);
        return true;
      },
    );
    assert.equal(requests, 0);
  });

  test(`${name} refuses an empty idempotency key, before any request`, async () => {
    requests = 0;
    await assert.rejects(call({ idempotencyKey: "" }), /idempotencyKey must be 1 to 255 characters \(got 0\)/);
    assert.equal(requests, 0);
  });
}

test("a key of exactly 255 characters is sent", async () => {
  requests = 0;
  await client().cubes.pause("space_1", "cube_1", { idempotencyKey: "k".repeat(255) });
  assert.equal(requests, 1);
});

test("no key sends no header, and the helper builds the header params", () => {
  assert.deepEqual(idempotencyParams(undefined), {});
  assert.deepEqual(idempotencyParams({}), {});
  assert.deepEqual(idempotencyParams({ idempotencyKey: "abc" }), { header: { "Idempotency-Key": "abc" } });
  assert.throws(() => idempotencyParams({ idempotencyKey: "   " }), /1 to 255 characters/);
  assert.throws(() => idempotencyParams({ idempotencyKey: 5 as never }), /must be a string/);
});
