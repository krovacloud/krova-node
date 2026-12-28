import assert from "node:assert/strict";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { after, before, test } from "node:test";
import { KrovaClient, KrovaError, type Snapshot } from "../src/index.js";

// Create from a snapshot and snapshot templates. The krova-cloud routes are not
// deployed when this is written, so the mock API below stands in for the shapes
// the rulings fix: `snapshotId` on `POST /cubes`, `PATCH .../snapshots/{id}`
// with `{ isTemplate }` returning `{ snapshot }`, and `GET /templates` returning `{ templates }`.
// A template is deleted with the existing snapshot DELETE; there is no templates DELETE route.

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

const snapshot: Snapshot = {
  id: "snap_1",
  spaceId: "space_1",
  cubeId: "cube_1",
  sourceCubeId: "cube_1",
  name: "base",
  sizeBytes: 1024,
  status: "completed",
  kind: "manual",
  isTemplate: true,
  labels: {},
  createdAt: "2026-12-04T10:00:00.000Z",
  completedAt: "2026-12-04T10:05:00.000Z",
};

test("cubes.create from a snapshot sends snapshotId and no image", async () => {
  const seen = record(201, { cube: { id: "cube_2" } });
  await client().cubes.create(
    "space_1",
    {
      name: "from-template",
      snapshotId: "snap_1",
      // diskGb is optional with a snapshot: it defaults to the source Cube's disk.
      resources: { vcpu: 1, ramGb: 1 },
      sshPublicKey: "ssh-ed25519 AAAA",
    },
    { idempotencyKey: "k-1" },
  );
  assert.equal(seen.method, "POST");
  assert.equal(seen.url, "/api/v1/spaces/space_1/cubes");
  assert.equal(seen.key, "k-1");
  const body = JSON.parse(seen.body ?? "");
  assert.equal(body.snapshotId, "snap_1");
  assert.equal("image" in body, false);
  assert.deepEqual(body.resources, { vcpu: 1, ramGb: 1 });
});

test("cubes.create refuses image together with snapshotId before sending anything", async () => {
  const seen = record(201, { cube: { id: "cube_2" } });
  await assert.rejects(
    client().cubes.create("space_1", {
      name: "both",
      image: "ubuntu-24.04",
      snapshotId: "snap_1",
      resources: { vcpu: 1, ramGb: 1, diskGb: 10 },
      sshPublicKey: "ssh-ed25519 AAAA",
    }),
    (err: unknown) => err instanceof TypeError && /image.*snapshotId/.test(err.message),
  );
  assert.equal(seen.method, undefined);
});

test("snapshots.setTemplate PATCHes { isTemplate } and returns the snapshot", async () => {
  const seen = record(200, { snapshot });
  const got = await client().snapshots.setTemplate("space_1", "cube_1", "snap_1", true);
  assert.equal(seen.method, "PATCH");
  assert.equal(seen.url, "/api/v1/spaces/space_1/cubes/cube_1/snapshots/snap_1");
  assert.deepEqual(JSON.parse(seen.body ?? ""), { isTemplate: true });
  assert.deepEqual(got, snapshot);
});

test("snapshots.setTemplate(false) sends isTemplate false", async () => {
  const seen = record(200, { snapshot: { ...snapshot, isTemplate: false } });
  const got = await client().snapshots.setTemplate("space_1", "cube_1", "snap_1", false);
  assert.deepEqual(JSON.parse(seen.body ?? ""), { isTemplate: false });
  assert.equal(got.isTemplate, false);
});

test("snapshots.setTemplate throws a KrovaError on a refusal", async () => {
  record(409, { error: "Snapshot is not completed yet." });
  await assert.rejects(
    client().snapshots.setTemplate("space_1", "cube_1", "snap_1", true),
    (err: unknown) => err instanceof KrovaError && err.status === 409,
  );
});

test("snapshots.setTemplate throws when the response has no snapshot", async () => {
  record(200, {});
  await assert.rejects(
    client().snapshots.setTemplate("space_1", "cube_1", "snap_1", true),
    (err: unknown) => err instanceof KrovaError && /no `snapshot`/.test(err.message),
  );
});

test("templates.list GETs the space's templates", async () => {
  const seen = record(200, { templates: [snapshot] });
  const got = await client().templates.list("space_1");
  assert.equal(seen.method, "GET");
  const url = new URL(seen.url ?? "", "http://x");
  assert.equal(url.pathname, "/api/v1/spaces/space_1/templates");
  assert.equal(url.searchParams.get("page"), "1");
  assert.equal(url.searchParams.get("limit"), "100");
  assert.deepEqual(got, [snapshot]);
});

test("templates.list sends each label as its own label=key=value parameter", async () => {
  const seen = record(200, { templates: [snapshot] });
  await client().templates.list("space_1", { labels: { "spec-hash": "h1-abc", team: "ml" } });
  assert.equal(seen.method, "GET");
  const url = new URL(seen.url ?? "", "http://x");
  assert.equal(url.pathname, "/api/v1/spaces/space_1/templates");
  assert.deepEqual(url.searchParams.getAll("label"), ["spec-hash=h1-abc", "team=ml"]);
});

test("templates.list with no labels sends no filter", async () => {
  const seen = record(200, { templates: [] });
  await client().templates.list("space_1", { labels: {} });
  const url = new URL(seen.url ?? "", "http://x");
  assert.equal(url.pathname, "/api/v1/spaces/space_1/templates");
  assert.deepEqual(url.searchParams.getAll("label"), []);
  assert.equal(url.searchParams.get("limit"), "100");
});

test("snapshots.setTemplate can set labels with isTemplate in one PATCH", async () => {
  const seen = record(200, { snapshot: { ...snapshot, labels: { "spec-hash": "h1-abc" } } });
  const got = await client().snapshots.setTemplate("space_1", "cube_1", "snap_1", { isTemplate: true, labels: { "spec-hash": "h1-abc" } });
  assert.equal(seen.method, "PATCH");
  assert.deepEqual(JSON.parse(seen.body ?? ""), { isTemplate: true, labels: { "spec-hash": "h1-abc" } });
  assert.deepEqual(got.labels, { "spec-hash": "h1-abc" });
});

test("snapshots.setTemplate can set labels alone, and refuses an empty change before sending", async () => {
  const seen = record(200, { snapshot });
  await client().snapshots.setTemplate("space_1", "cube_1", "snap_1", { labels: {} });
  assert.deepEqual(JSON.parse(seen.body ?? ""), { labels: {} });
  seen.method = undefined;
  await assert.rejects(client().snapshots.setTemplate("space_1", "cube_1", "snap_1", {}), TypeError);
  assert.equal(seen.method, undefined);
});

test("templates.list returns an empty array when there are none", async () => {
  record(200, { templates: [] });
  assert.deepEqual(await client().templates.list("space_1"), []);
});

// There is no templates DELETE route: a template goes through the snapshot DELETE of its source Cube.
test("templates.delete(spaceId, template) deletes through the source Cube's snapshot route", async () => {
  const seen = record(200, { success: true });
  const got = await client().templates.delete("space_1", snapshot);
  assert.equal(seen.method, "DELETE");
  assert.equal(seen.url, "/api/v1/spaces/space_1/cubes/cube_1/snapshots/snap_1");
  assert.deepEqual(got, { success: true });
});

test("templates.delete(spaceId, sourceCubeId, snapshotId) calls the same route", async () => {
  const seen = record(200, { success: true });
  await client().templates.delete("space_1", "cube_9", "snap_9");
  assert.equal(seen.method, "DELETE");
  assert.equal(seen.url, "/api/v1/spaces/space_1/cubes/cube_9/snapshots/snap_9");
});

test("templates.delete throws a KrovaError on 404", async () => {
  record(404, { error: "Snapshot not found." });
  await assert.rejects(
    client().templates.delete("space_1", "cube_1", "snap_x"),
    (err: unknown) => err instanceof KrovaError && err.status === 404,
  );
});

test("templates.delete refuses an object that is not a template, sending nothing", async () => {
  const seen = record(200, { success: true });
  await assert.rejects(
    client().templates.delete("space_1", { ...snapshot, isTemplate: false }),
    (err: unknown) => err instanceof TypeError && /not a template/.test(err.message),
  );
  assert.equal(seen.method, undefined);
});

test("templates.delete refuses a missing Cube or snapshot id, sending nothing", async () => {
  const seen = record(200, { success: true });
  await assert.rejects(
    // @ts-expect-error a bare snapshot id is not enough: the route needs the source Cube too
    client().templates.delete("space_1", "snap_1"),
    TypeError,
  );
  await assert.rejects(
    client().templates.delete("space_1", { id: "snap_1", sourceCubeId: "" }),
    TypeError,
  );
  assert.equal(seen.method, undefined);
});
