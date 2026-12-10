import assert from "node:assert/strict";
import { createServer } from "node:http";
import type { Server, ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { after, before, describe, it } from "node:test";

import { KrovaClient } from "@krovacloud/sdk";
import { z } from "zod";

import { runTool, TOOLS, type ToolContext, type ToolDef } from "../src/tools.js";

/**
 * The sandbox options on the MCP surface: `create_cube` and `list_cubes` take
 * them, `extend_cube` moves a deadline. Standalone mock server, like
 * `termination-protection.test.ts`; no real network is touched.
 */
interface CapturedRequest {
  method: string;
  url: string;
  body: unknown;
}

let server: Server;
let baseUrl = "";
let requests: CapturedRequest[] = [];
let respond: (req: CapturedRequest, res: ServerResponse) => void = (_req, res) => {
  res.writeHead(500);
  res.end("no route installed");
};

before(async () => {
  server = createServer((req, res) => {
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
      respond(captured, res);
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/v1`;
});

after(async () => {
  await new Promise<void>((resolve, reject) =>
    server.close((err) => (err ? reject(err) : resolve())),
  );
});

function reply(status: number, payload: unknown): void {
  requests = [];
  respond = (_req, res) => {
    res.writeHead(status, { "content-type": "application/json" });
    res.end(JSON.stringify(payload));
  };
}

function findTool(name: string): ToolDef {
  const tool = TOOLS.find((t) => t.name === name);
  assert.ok(tool, `tool ${name} should be registered`);
  return tool;
}

const ctx: ToolContext = { defaultSpaceId: undefined };
const client = () => new KrovaClient({ apiKey: "kro_test_key", baseUrl, maxRetries: 0 });

const CREATE_BASE = {
  spaceId: "space_xyz",
  name: "ci-1",
  image: "ubuntu-24.04",
  vcpu: 1,
  ramGb: 1,
  diskGb: 10,
  sshPublicKey: "ssh-ed25519 AAAA test@krova",
};

describe("create_cube: sandbox options", () => {
  it("keeps destructiveHint, not idempotent, and says a sandbox deletes itself", () => {
    const tool = findTool("create_cube");
    assert.equal(tool.annotations.destructiveHint, true);
    assert.equal(tool.annotations.readOnlyHint, false);
    assert.equal(tool.annotations.idempotentHint, false);
    assert.match(tool.description, /A sandbox deletes itself/);
    assert.match(tool.description, /Krova deletes the Cube and its disk on its own/);
  });

  it("takes sandbox, deleteAfter, deleteWhenStopped, idleAction, idleTimeoutMinutes and labels", () => {
    const { inputSchema } = findTool("create_cube");
    for (const field of [
      "sandbox", "deleteAfter", "deleteWhenStopped", "idleAction", "idleTimeoutMinutes", "labels",
    ]) {
      assert.ok(field in inputSchema, `create_cube schema has ${field}`);
    }
  });

  it("rejects a deadline outside 5 to 43200 whole minutes", () => {
    const deleteAfter = findTool("create_cube").inputSchema.deleteAfter!;
    for (const ok of [5, 90, 1440, 43_200]) {
      assert.ok(z.safeParse(deleteAfter, ok).success, `${ok} is accepted`);
    }
    for (const bad of [4, 0, -1, 43_201, 1.5, "60", null]) {
      assert.ok(!z.safeParse(deleteAfter, bad).success, `${String(bad)} is refused`);
    }
  });

  it("accepts only stop, delete or pause for idleAction, and an idle timeout of 10 to 10080", () => {
    const { idleAction, idleTimeoutMinutes } = findTool("create_cube").inputSchema;
    assert.ok(z.safeParse(idleAction!, "stop").success);
    assert.ok(z.safeParse(idleAction!, "delete").success);
    assert.ok(z.safeParse(idleAction!, "pause").success);
    assert.ok(!z.safeParse(idleAction!, "hibernate").success);
    assert.ok(z.safeParse(idleTimeoutMinutes!, 10).success);
    assert.ok(z.safeParse(idleTimeoutMinutes!, 10_080).success);
    assert.ok(!z.safeParse(idleTimeoutMinutes!, 9).success);
    assert.ok(!z.safeParse(idleTimeoutMinutes!, 10_081).success);
  });

  it("accepts a string-to-string labels map and refuses other values", () => {
    const labels = findTool("create_cube").inputSchema.labels!;
    assert.ok(z.safeParse(labels, { team: "ml", empty: "" }).success);
    assert.ok(!z.safeParse(labels, { team: 1 }).success);
    assert.ok(!z.safeParse(labels, "team=ml").success);
  });

  it("sends every sandbox option it was given", async () => {
    reply(201, { cube: { id: "cube_1", sandbox: true } });
    const result = await runTool(
      findTool("create_cube"),
      client(),
      {
        ...CREATE_BASE,
        sandbox: true,
        deleteAfter: 120,
        deleteWhenStopped: true,
        idleTimeoutMinutes: 30,
        idleAction: "delete",
        labels: { run: "42" },
      },
      ctx,
    );

    assert.equal(result.isError, undefined);
    const req = requests[0]!;
    assert.equal(req.method, "POST");
    assert.equal(req.url, "/spaces/space_xyz/cubes");
    assert.deepEqual(req.body, {
      name: "ci-1",
      image: "ubuntu-24.04",
      resources: { vcpu: 1, ramGb: 1, diskGb: 10 },
      sshPublicKey: "ssh-ed25519 AAAA test@krova",
      sandbox: true,
      deleteAfter: 120,
      deleteWhenStopped: true,
      idleTimeoutMinutes: 30,
      idleAction: "delete",
      labels: { run: "42" },
    });
  });

  it("sends none of them on a plain create, so the request is unchanged", async () => {
    reply(201, { cube: { id: "cube_1" } });
    await runTool(findTool("create_cube"), client(), CREATE_BASE, ctx);

    assert.deepEqual(requests[0]!.body, {
      name: "ci-1",
      image: "ubuntu-24.04",
      resources: { vcpu: 1, ramGb: 1, diskGb: 10 },
      sshPublicKey: "ssh-ed25519 AAAA test@krova",
    });
  });

  it("forwards an explicit sandbox: false and deleteWhenStopped: false", async () => {
    reply(201, { cube: { id: "cube_1" } });
    await runTool(
      findTool("create_cube"),
      client(),
      { ...CREATE_BASE, sandbox: false, deleteWhenStopped: false },
      ctx,
    );

    const body = requests[0]!.body as Record<string, unknown>;
    assert.equal(body.sandbox, false);
    assert.equal(body.deleteWhenStopped, false);
  });

  it("returns the API's 400 for termination protection with an auto-delete as a tool error", async () => {
    reply(400, {
      error:
        "A Cube with termination protection can't have an auto-delete. Turn termination protection off first, or clear the auto-delete: deleteAfter null, deleteWhenStopped false and idleAction \"stop\".",
    });
    const result = await runTool(
      findTool("create_cube"),
      client(),
      { ...CREATE_BASE, terminationProtection: true, deleteAfter: 60 },
      ctx,
    );

    assert.equal(result.isError, true);
    assert.match(result.content[0]!.text, /Krova Cloud API error \(400\)/);
    assert.match(result.content[0]!.text, /can't have an auto-delete/);
  });
});

describe("extend_cube", () => {
  it("is a mutation that is not destructive and not idempotent (a repeat moves the deadline)", () => {
    const tool = findTool("extend_cube");
    assert.equal(tool.annotations.readOnlyHint, false);
    assert.equal(tool.annotations.destructiveHint, false);
    assert.equal(tool.annotations.idempotentHint, false);
  });

  it("describes the deadline as replacing the old one, says it refuses, and mentions cube.expiring", () => {
    const { description } = findTool("extend_cube");
    assert.match(description, /replaces the old one, it is not added to it/);
    assert.match(description, /reads the Cube first and refuses, sending nothing/);
    assert.match(description, /no deadline \(extending would create one\)/);
    assert.match(description, /earlier than the current one \(extending would shorten it\)/);
    assert.match(description, /cube\.expiring webhook when a deadline is less than 10 minutes away/);
  });

  it("requires a whole number of minutes from 5 to 43200", () => {
    const { inputSchema } = findTool("extend_cube");
    assert.ok("cubeId" in inputSchema && "spaceId" in inputSchema);
    const deleteAfter = inputSchema.deleteAfter!;
    assert.ok(z.safeParse(deleteAfter, 5).success);
    assert.ok(z.safeParse(deleteAfter, 43_200).success);
    assert.ok(!z.safeParse(deleteAfter, 4).success, "4 is below the 5 minute minimum");
    assert.ok(!z.safeParse(deleteAfter, 43_201).success);
    assert.ok(!z.safeParse(deleteAfter, 1.5).success);
    assert.ok(!z.safeParse(deleteAfter, undefined).success, "it is required");
    assert.ok(!z.safeParse(deleteAfter, null).success, "extend never removes the deadline");
  });

  const ARGS = { spaceId: "space_xyz", cubeId: "cube_1" };
  const inMinutes = (m: number) => new Date(Date.now() + m * 60_000).toISOString();

  /** GET returns `current`; PATCH returns `patched`. */
  function serve(current: Record<string, unknown>, patched: Record<string, unknown> = current) {
    requests = [];
    respond = (req, res) => {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ cube: req.method === "GET" ? current : patched }));
    };
  }
  const methods = () => requests.map((r) => r.method);

  it("reads the Cube, then PATCHes { deleteAfter } when the deadline moves later", async () => {
    serve({ id: "cube_1", deleteAt: inMinutes(60) }, { id: "cube_1", deleteAfter: 120, deleteAt: inMinutes(120) });
    const result = await runTool(findTool("extend_cube"), client(), { ...ARGS, deleteAfter: 120 }, ctx);

    assert.equal(result.isError, undefined);
    assert.deepEqual(methods(), ["GET", "PATCH"]);
    assert.equal(requests[0]!.url, "/spaces/space_xyz/cubes/cube_1");
    assert.equal(requests[1]!.url, "/spaces/space_xyz/cubes/cube_1");
    assert.deepEqual(requests[1]!.body, { deleteAfter: 120 });
    assert.equal(JSON.parse(result.content[0]!.text).deleteAfter, 120);
  });

  it("refuses a Cube with no deadline and sends no PATCH, so it cannot schedule a deletion", async () => {
    for (const deleteAt of [null, undefined]) {
      serve({ id: "cube_1", deleteAt });
      const result = await runTool(findTool("extend_cube"), client(), { ...ARGS, deleteAfter: 5 }, ctx);

      assert.equal(result.isError, true);
      assert.match(result.content[0]!.text, /no delete deadline/);
      assert.deepEqual(methods(), ["GET"], "only the read was sent");
    }
  });

  it("refuses a deadline that would be earlier and sends no PATCH, so it cannot bring a deletion forward", async () => {
    const deleteAt = inMinutes(7 * 1440);
    serve({ id: "cube_1", deleteAt });
    const result = await runTool(findTool("extend_cube"), client(), { ...ARGS, deleteAfter: 5 }, ctx);

    assert.equal(result.isError, true);
    assert.match(result.content[0]!.text, /move the deadline earlier/);
    assert.ok(result.content[0]!.text.includes(deleteAt), "names the current deadline");
    assert.deepEqual(methods(), ["GET"]);
  });

  it("falls back to the default space id", async () => {
    serve({ id: "cube_1", deleteAt: inMinutes(10) }, { id: "cube_1", deleteAt: inMinutes(60) });
    await runTool(
      findTool("extend_cube"),
      client(),
      { cubeId: "cube_1", deleteAfter: 60 },
      { defaultSpaceId: "space_default" },
    );
    assert.equal(requests[0]!.url, "/spaces/space_default/cubes/cube_1");
  });

  it("surfaces a 409 for a Cube that is already being deleted", async () => {
    requests = [];
    respond = (req, res) => {
      if (req.method === "GET") {
        res.writeHead(200, { "content-type": "application/json" });
        return res.end(JSON.stringify({ cube: { id: "cube_1", deleteAt: inMinutes(10) } }));
      }
      res.writeHead(409, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: "This Cube is already being deleted." }));
    };
    const result = await runTool(findTool("extend_cube"), client(), { ...ARGS, deleteAfter: 60 }, ctx);

    assert.equal(result.isError, true);
    assert.match(result.content[0]!.text, /\(409\).*already being deleted/);
  });
});

describe("a Cube that deletes itself, and how the tools say so", () => {
  it("power_off_cube, get_cube and list_cubes name deleteWhenStopped", () => {
    assert.match(findTool("power_off_cube").description, /deleteWhenStopped true, powering it off deletes it and its disk/);
    assert.match(findTool("power_off_cube").description, /call get_cube first/);
    assert.match(findTool("get_cube").description, /deleteWhenStopped/);
    assert.match(findTool("list_cubes").description, /deleteWhenStopped/);
  });

  it("the idle timeout and deadline text is the approved wording", () => {
    const { inputSchema } = findTool("create_cube");
    const desc = (field: string) => (inputSchema[field] as { description?: string }).description ?? "";
    assert.match(desc("idleTimeoutMinutes"), /Null \(the default\) turns it off, which isn't allowed while idleAction is "delete"/);
    assert.ok(z.safeParse(inputSchema.idleTimeoutMinutes!, null).success, "null is accepted, as the text says");
    assert.equal(
      desc("deleteAfter"),
      "Delete the Cube this many whole minutes from now, from 5 to 43200 (30 days). The response returns the deadline as deleteAt.",
    );
  });
});

describe("labels: a __proto__ key is rejected, never silently dropped", () => {
  const evil = JSON.parse('{"__proto__":"x"}');

  it("fails the parse on list_cubes and create_cube", () => {
    for (const tool of ["list_cubes", "create_cube"]) {
      const labels = findTool(tool).inputSchema.labels!;
      const result = z.safeParse(labels, evil);
      assert.equal(result.success, false, `${tool} refuses it`);
      assert.match(JSON.stringify(result.error?.issues), /__proto__/);
      assert.ok(z.safeParse(labels, { team: "ml" }).success);
      assert.ok(z.safeParse(labels, undefined).success, "omitting labels is fine");
    }
  });

  it("still advertises labels as an object of strings in the tool's JSON schema", () => {
    const schema = z.toJSONSchema(z.object({ labels: findTool("list_cubes").inputSchema.labels! }), { io: "input" });
    const labels = (schema.properties as Record<string, { type?: string; additionalProperties?: { type?: string } }>).labels;
    assert.equal(labels?.type, "object");
    assert.equal(labels?.additionalProperties?.type, "string");
  });
});

describe("list_cubes: labels", () => {
  it("stays read-only", () => {
    const tool = findTool("list_cubes");
    assert.equal(tool.annotations.readOnlyHint, true);
    assert.notEqual(tool.annotations.destructiveHint, true);
    assert.ok("labels" in tool.inputSchema);
  });

  it("sends one label=key=value term per pair", async () => {
    reply(200, { cubes: [], pagination: {} });
    await runTool(
      findTool("list_cubes"),
      client(),
      { spaceId: "space_abc", labels: { team: "ml", env: "ci" } },
      ctx,
    );

    const url = new URL(requests[0]!.url, "http://x");
    assert.equal(url.pathname, "/spaces/space_abc/cubes");
    assert.deepEqual(url.searchParams.getAll("label"), ["team=ml", "env=ci"]);
  });

  it("sends no label term without labels, or with an empty map", async () => {
    for (const args of [{ spaceId: "space_abc" }, { spaceId: "space_abc", labels: {} }]) {
      reply(200, { cubes: [], pagination: {} });
      await runTool(findTool("list_cubes"), client(), args, ctx);
      const url = new URL(requests[0]!.url, "http://x");
      assert.equal(url.pathname, "/spaces/space_abc/cubes");
      assert.equal(url.searchParams.has("label"), false);
    }
  });

  it("returns a 400 or 503 as a tool error, never a list", async () => {
    for (const status of [400, 503]) {
      reply(status, { error: "label filter refused" });
      const result = await runTool(
        findTool("list_cubes"),
        client(),
        { spaceId: "space_abc", labels: { team: "ml" } },
        ctx,
      );
      assert.equal(result.isError, true, `${status} is an error`);
      assert.match(result.content[0]!.text, new RegExp(`\\(${status}\\)`));
    }
  });
});
