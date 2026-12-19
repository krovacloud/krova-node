import assert from "node:assert/strict";
import { createServer } from "node:http";
import type { IncomingMessage, Server, ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { after, before, describe, it } from "node:test";

import { KrovaClient } from "@krovacloud/sdk";
import { z } from "zod";

import { runTool, TOOLS, type ToolContext, type ToolDef } from "../src/tools.js";

/**
 * The Sandbox Pool and monthly Cube tools. Each runs against a local mock API, so the request that
 * leaves the SDK (method, path, body, Idempotency-Key) is the thing checked.
 */
interface CapturedRequest {
  method: string;
  url: string;
  headers: IncomingMessage["headers"];
  body: unknown;
}

let server: Server;
let requests: CapturedRequest[] = [];
let route: (req: CapturedRequest, res: ServerResponse) => void = (_req, res) => {
  res.writeHead(500);
  res.end("no route installed");
};

function onRequest(req: IncomingMessage, res: ServerResponse): void {
  const chunks: Buffer[] = [];
  req.on("data", (c: Buffer) => chunks.push(c));
  req.on("end", () => {
    const raw = Buffer.concat(chunks).toString("utf8");
    const captured: CapturedRequest = {
      method: req.method ?? "",
      url: (req.url ?? "").replace(/^\/api\/v1/, ""),
      headers: req.headers,
      body: raw ? JSON.parse(raw) : undefined,
    };
    requests.push(captured);
    route(captured, res);
  });
}

function json(res: ServerResponse, status: number, payload: unknown): void {
  res.writeHead(status, { "content-type": "application/json" });
  res.end(JSON.stringify(payload));
}

function findTool(name: string): ToolDef {
  const tool = TOOLS.find((t) => t.name === name);
  assert.ok(tool, `tool ${name} should be registered`);
  return tool;
}

const ctx: ToolContext = { defaultSpaceId: "space_default" };
let client: KrovaClient;

before(async () => {
  server = createServer(onRequest);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/v1`;
  client = new KrovaClient({ apiKey: "kro_test_key", baseUrl, maxRetries: 0 });
});

after(async () => {
  await new Promise<void>((resolve, reject) =>
    server.close((err) => (err ? reject(err) : resolve())),
  );
});

const reset = (handler: typeof route = (_req, res) => json(res, 200, { success: true })) => {
  requests = [];
  route = handler;
};

const run = (name: string, args: Record<string, unknown>) =>
  runTool(findTool(name), client, args, ctx);

const sent = () => requests[0] as CapturedRequest;
const idemKey = (req: CapturedRequest) => req.headers["idempotency-key"];

describe("pool tools", () => {
  it("get_pool, get_pool_menu and get_pool_usage GET their routes and are read-only", async () => {
    for (const [name, path] of [
      ["get_pool", "/spaces/space_default/pool"],
      ["get_pool_menu", "/spaces/space_default/pool/menu"],
      ["get_pool_usage", "/spaces/space_default/pool/usage"],
    ] as const) {
      reset((_req, res) => json(res, 200, { state: "active", pool: null }));
      const result = await run(name, {});
      assert.equal(result.isError, undefined, result.content[0]?.text);
      assert.equal(sent().method, "GET");
      assert.equal(sent().url, path);
      assert.equal(findTool(name).annotations.readOnlyHint, true, name);
    }
  });

  it("an explicit spaceId wins over the default", async () => {
    reset((_req, res) => json(res, 200, { state: "no_pool", pool: null }));
    await run("get_pool", { spaceId: "space_other" });
    assert.equal(sent().url, "/spaces/space_other/pool");
  });

  it("preview_pool POSTs the size and is read-only", async () => {
    reset((_req, res) => json(res, 200, { kind: "increase" }));
    const result = await run("preview_pool", { vcpu: 4, diskGb: 80 });
    assert.equal(result.isError, undefined, result.content[0]?.text);
    assert.equal(sent().method, "POST");
    assert.equal(sent().url, "/spaces/space_default/pool/preview");
    assert.deepEqual(sent().body, { vcpu: 4, diskGb: 80 });
    assert.equal(findTool("preview_pool").annotations.readOnlyHint, true);
    assert.equal(findTool("preview_pool").annotations.destructiveHint, false);
  });

  it("set_pool PUTs the size with the requestId and the Idempotency-Key", async () => {
    reset((_req, res) => json(res, 200, { status: "purchased", pool: null }));
    const result = await run("set_pool", {
      vcpu: 4,
      diskGb: 80,
      requestId: "req-12345678",
      idempotencyKey: "k-1",
    });
    assert.equal(result.isError, undefined, result.content[0]?.text);
    assert.equal(sent().method, "PUT");
    assert.equal(sent().url, "/spaces/space_default/pool");
    assert.deepEqual(sent().body, { vcpu: 4, diskGb: 80, requestId: "req-12345678" });
    assert.equal(idemKey(sent()), "k-1");
  });

  it("set_pool sends no requestId or key when none is given, and 0 and 0 is a cancel", async () => {
    reset((_req, res) => json(res, 200, { status: "scheduled", pool: null }));
    await run("set_pool", { vcpu: 0, diskGb: 0 });
    assert.deepEqual(sent().body, { vcpu: 0, diskGb: 0 });
    assert.equal(idemKey(sent()), undefined);
  });

  it("set_pool is destructive (it moves money) and limits its inputs in the schema", () => {
    const tool = findTool("set_pool");
    assert.equal(tool.annotations.destructiveHint, true);
    assert.equal(tool.annotations.readOnlyHint, false);
    assert.match(tool.description, /MOVES MONEY/);
    assert.match(tool.description, /preview_pool/);
    const shape = tool.inputSchema;
    assert.ok(z.safeParse(shape.vcpu!, 0).success);
    assert.ok(!z.safeParse(shape.vcpu!, -1).success);
    assert.ok(!z.safeParse(shape.vcpu!, 1.5).success);
    assert.ok(!z.safeParse(shape.diskGb!, 2.5).success);
    assert.ok(!z.safeParse(shape.requestId!, "short").success);
    assert.ok(!z.safeParse(shape.requestId!, "x".repeat(65)).success);
  });

  it("a pool_full refusal reaches the model with its code and fields", async () => {
    reset((_req, res) =>
      json(res, 409, {
        error: "Pool full: 4 of 4 vCPU running. Add 1 vCPU for $6.50 a month.",
        code: "pool_full",
        resource: "vcpu",
        upsell: { addVcpus: 1 },
      }),
    );
    const result = await run("create_cube", {
      name: "web",
      image: "ubuntu-24.04",
      vcpu: 1,
      ramGb: 2,
      diskGb: 10,
      sshPublicKey: "ssh-ed25519 AAAA",
      billing: "pool",
    });
    assert.equal(result.isError, true);
    const text = result.content[0]?.text ?? "";
    assert.match(text, /Krova Cloud API error \(409\): Pool full/);
    assert.match(text, /code: pool_full/);
    assert.match(text, /details: \{"resource":"vcpu","upsell":\{"addVcpus":1\}\}/);
    assert.deepEqual((sent().body as { billing?: string }).billing, "pool");
  });

  it("a 403 forbidden_cube_scoped_key keeps its code", async () => {
    reset((_req, res) =>
      json(res, 403, { error: "This API key is limited to one Cube.", code: "forbidden_cube_scoped_key" }),
    );
    const result = await run("get_pool", {});
    assert.equal(result.isError, true);
    assert.match(result.content[0]?.text ?? "", /code: forbidden_cube_scoped_key/);
  });

  it("an error with no code reads as before", async () => {
    reset((_req, res) => json(res, 404, { error: "Cube not found" }));
    const result = await run("get_pool", {});
    assert.equal(result.content[0]?.text, "Krova Cloud API error (404): Cube not found");
  });
});

describe("create_cube billing", () => {
  const base = {
    name: "web",
    image: "ubuntu-24.04",
    vcpu: 1,
    ramGb: 1,
    diskGb: 20,
    sshPublicKey: "ssh-ed25519 AAAA",
  };

  it("sends billing only when it is given", async () => {
    reset((_req, res) => json(res, 201, { cube: { id: "cube_1" } }));
    await run("create_cube", base);
    assert.equal("billing" in (sent().body as object), false);

    reset((_req, res) => json(res, 201, { cube: { id: "cube_1" } }));
    await run("create_cube", { ...base, billing: "monthly" });
    assert.equal((sent().body as { billing?: string }).billing, "monthly");
  });

  it("takes pool or monthly only: legacy is never requested", () => {
    const billing = findTool("create_cube").inputSchema.billing!;
    assert.ok(z.safeParse(billing, "pool").success);
    assert.ok(z.safeParse(billing, "monthly").success);
    assert.ok(!z.safeParse(billing, "legacy").success);
  });
});

describe("monthly Cube tools", () => {
  it("cancel_cube POSTs /cancel with keepBackup and the key, and is destructive", async () => {
    reset((_req, res) => json(res, 200, { success: true, cancelAt: "2027-01-01T00:00:00.000Z" }));
    const result = await run("cancel_cube", { cubeId: "cube_1", keepBackup: true, idempotencyKey: "k-2" });
    assert.equal(result.isError, undefined, result.content[0]?.text);
    assert.equal(sent().method, "POST");
    assert.equal(sent().url, "/spaces/space_default/cubes/cube_1/cancel");
    assert.deepEqual(sent().body, { keepBackup: true });
    assert.equal(idemKey(sent()), "k-2");
    assert.equal(findTool("cancel_cube").annotations.destructiveHint, true);
    assert.match(findTool("cancel_cube").description, /DELETED/);
  });

  it("cancel_cube sends no body without keepBackup", async () => {
    reset((_req, res) => json(res, 200, { success: true }));
    await run("cancel_cube", { cubeId: "cube_1" });
    assert.equal(sent().body, undefined);
  });

  it("the other Cube billing tools call their routes", async () => {
    const cases: [string, string, string][] = [
      ["undo_cancel_cube", "POST", "undo-cancel"],
      ["promote_cube", "POST", "promote"],
      ["demote_cube", "POST", "demote"],
      ["undo_demote_cube", "DELETE", "demote"],
      ["convert_cube", "POST", "convert"],
      ["migrate_cube", "POST", "migrate"],
    ];
    for (const [name, method, path] of cases) {
      reset((_req, res) => json(res, 200, { cubeId: "cube_1" }));
      const result = await run(name, { cubeId: "cube_1", idempotencyKey: "k-3" });
      assert.equal(result.isError, undefined, `${name}: ${result.content[0]?.text}`);
      assert.equal(sent().method, method, name);
      assert.equal(sent().url, `/spaces/space_default/cubes/cube_1/${path}`, name);
      assert.equal(idemKey(sent()), "k-3", name);
    }
  });

  it("the tools that move money or cannot be taken back are destructive, the reversible ones are not", () => {
    for (const name of ["cancel_cube", "promote_cube", "convert_cube", "migrate_cube", "set_pool"]) {
      assert.equal(findTool(name).annotations.destructiveHint, true, name);
    }
    for (const name of ["undo_cancel_cube", "demote_cube", "undo_demote_cube"]) {
      assert.equal(findTool(name).annotations.destructiveHint, false, name);
    }
  });

  it("a refusal keeps its code: cancel_pending on demote", async () => {
    reset((_req, res) => json(res, 409, { error: "A cancel is pending.", code: "cancel_pending" }));
    const result = await run("demote_cube", { cubeId: "cube_1" });
    assert.equal(result.isError, true);
    assert.match(result.content[0]?.text ?? "", /\(409\): A cancel is pending\. — code: cancel_pending/);
  });
});
