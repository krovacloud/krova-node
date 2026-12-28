import assert from "node:assert/strict";
import { createServer } from "node:http";
import type { IncomingMessage, Server, ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { after, before, describe, it } from "node:test";

import { KrovaClient } from "@krovacloud/sdk";
import { z } from "zod";

import { runTool, TOOLS, type ToolContext, type ToolDef } from "../src/tools.js";

/**
 * Create from a snapshot and templates in the MCP tools, against a local mock
 * API. The krova-cloud routes are not deployed when this is written, so the
 * mock answers the shapes the rulings fix.
 */
interface CapturedRequest {
  method: string;
  url: string;
  body: unknown;
}

let server: Server;
let baseUrl = "";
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
  baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/v1`;
  client = new KrovaClient({ apiKey: "kro_test_key", baseUrl, maxRetries: 0 });
});

after(async () => {
  await new Promise<void>((resolve, reject) =>
    server.close((err) => (err ? reject(err) : resolve())),
  );
});

const reset = (handler: typeof route) => {
  requests = [];
  route = handler;
};

const resources = { vcpu: 1, ramGb: 1, diskGb: 10 };
const sshPublicKey = "ssh-ed25519 AAAA";

describe("create_cube from a snapshot", () => {
  it("sends snapshotId and no image", async () => {
    reset((_req, res) => json(res, 201, { cube: { id: "cube_2", state: "pending" } }));
    const result = await runTool(
      findTool("create_cube"),
      client,
      { name: "from-template", snapshotId: "snap_1", vcpu: 1, ramGb: 1, diskGb: 10, sshPublicKey },
      ctx,
    );
    assert.equal(result.isError, undefined, result.content[0]?.text);
    assert.equal(requests[0]?.method, "POST");
    assert.equal(requests[0]?.url, "/spaces/space_default/cubes");
    assert.deepEqual(requests[0]?.body, {
      name: "from-template",
      snapshotId: "snap_1",
      resources,
      sshPublicKey,
    });
  });

  it("leaves diskGb out when creating from a snapshot, so the API uses the source Cube's disk", async () => {
    reset((_req, res) => json(res, 201, { cube: { id: "cube_5", state: "pending" } }));
    const result = await runTool(
      findTool("create_cube"),
      client,
      { name: "from-template", snapshotId: "snap_1", vcpu: 1, ramGb: 2, sshPublicKey },
      ctx,
    );
    assert.equal(result.isError, undefined, result.content[0]?.text);
    assert.deepEqual(requests[0]?.body, {
      name: "from-template",
      snapshotId: "snap_1",
      resources: { vcpu: 1, ramGb: 2 },
      sshPublicKey,
    });
  });

  it("still needs diskGb when creating from an image, and says so without calling the API", async () => {
    reset((_req, res) => json(res, 201, { cube: { id: "cube_6" } }));
    const result = await runTool(
      findTool("create_cube"),
      client,
      { name: "plain", image: "ubuntu-24.04", vcpu: 1, ramGb: 1, sshPublicKey },
      ctx,
    );
    assert.equal(result.isError, true);
    assert.match(result.content[0]?.text ?? "", /diskGb is required when creating from an image/);
    assert.equal(requests.length, 0);
  });

  it("still sends image for an ordinary create", async () => {
    reset((_req, res) => json(res, 201, { cube: { id: "cube_3", state: "pending" } }));
    await runTool(
      findTool("create_cube"),
      client,
      { name: "plain", image: "ubuntu-24.04", vcpu: 1, ramGb: 1, diskGb: 10, sshPublicKey },
      ctx,
    );
    const body = requests[0]?.body as Record<string, unknown>;
    assert.equal(body.image, "ubuntu-24.04");
    assert.equal("snapshotId" in body, false);
  });

  it("refuses both image and snapshotId, and neither, without calling the API", async () => {
    reset((_req, res) => json(res, 201, { cube: { id: "cube_4" } }));
    const base = { name: "x", vcpu: 1, ramGb: 1, diskGb: 10, sshPublicKey };
    const both = await runTool(
      findTool("create_cube"),
      client,
      { ...base, image: "ubuntu-24.04", snapshotId: "snap_1" },
      ctx,
    );
    assert.equal(both.isError, true);
    assert.match(both.content[0]?.text ?? "", /either image or snapshotId, not both/);
    const neither = await runTool(findTool("create_cube"), client, base, ctx);
    assert.equal(neither.isError, true);
    assert.match(neither.content[0]?.text ?? "", /image or a snapshotId/);
    assert.equal(requests.length, 0);
  });

  it("makes image optional and describes snapshotId in the input schema", () => {
    const shape = findTool("create_cube").inputSchema;
    assert.ok(shape.image, "image is still offered");
    assert.ok(shape.snapshotId, "snapshotId is offered");
    const rest = { name: "x", vcpu: 1, ramGb: 1, diskGb: 10, sshPublicKey };
    const schema = z.object(shape);
    assert.equal(schema.safeParse({ ...rest, snapshotId: "snap_1" }).success, true);
    assert.equal(schema.safeParse({ ...rest, image: "ubuntu-24.04" }).success, true);
    assert.equal(schema.safeParse({ ...rest, snapshotId: "" }).success, false);
    const described = (shape.snapshotId as z.ZodType).description ?? "";
    assert.match(described, /template/);
    assert.match(described, /not both/);
  });

  it("relays the API's refusal, such as a disk that is too small", async () => {
    reset((_req, res) =>
      json(res, 400, { error: "resources.diskGb must be at least 20 for this snapshot." }),
    );    const result = await runTool(
      findTool("create_cube"),
      client,
      { name: "x", snapshotId: "snap_1", vcpu: 1, ramGb: 1, diskGb: 10, sshPublicKey },
      ctx,
    );
    assert.equal(result.isError, true);
    assert.match(result.content[0]?.text ?? "", /\(400\).*diskGb must be at least 20/);
  });
});

describe("list_templates", () => {
  it("is registered, read-only, and not destructive", () => {
    const tool = findTool("list_templates");
    assert.equal(tool.annotations.readOnlyHint, true);
    assert.notEqual(tool.annotations.destructiveHint, true);
    assert.match(tool.description, /snapshotId/);
    // A template goes with its source Cube, so the description must not promise orphans.
    assert.doesNotMatch(tool.description, /is gone|sourceCubeId is then null|source Cube is gone/);
    assert.match(tool.description, /deleted with its source Cube/);
  });

  it("reads the default Space's templates", async () => {
    reset((_req, res) =>
      json(res, 200, {
        templates: [
          { id: "snap_1", name: "base", sourceCubeId: "cube_1", isTemplate: true },
          { id: "snap_2", name: "second", sourceCubeId: "cube_2", isTemplate: true },
        ],
      }),
    );
    const result = await runTool(findTool("list_templates"), client, {}, ctx);
    assert.equal(result.isError, undefined);
    assert.equal(requests[0]?.method, "GET");
    assert.equal(requests[0]?.url, "/spaces/space_default/templates?page=1&limit=100");
    const list = JSON.parse(result.content[0]?.text ?? "[]") as Array<{ id: string }>;
    assert.deepEqual(
      list.map((t) => t.id),
      ["snap_1", "snap_2"],
    );
  });

  it("takes an explicit spaceId", async () => {
    reset((_req, res) => json(res, 200, { templates: [] }));
    await runTool(findTool("list_templates"), client, { spaceId: "space_x" }, ctx);
    assert.equal(requests[0]?.url, "/spaces/space_x/templates?page=1&limit=100");
  });
});
