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

  it("accepts only stop or delete for idleAction, and an idle timeout of 10 to 10080", () => {
    const { idleAction, idleTimeoutMinutes } = findTool("create_cube").inputSchema;
    assert.ok(z.safeParse(idleAction!, "stop").success);
    assert.ok(z.safeParse(idleAction!, "delete").success);
    assert.ok(!z.safeParse(idleAction!, "pause").success);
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

  it("describes the deadline as replacing the old one and mentions cube.expiring", () => {
    const { description } = findTool("extend_cube");
    assert.match(description, /replaces the old one, it is not added to it/);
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

  it("PATCHes { deleteAfter } to the Cube and returns the updated Cube", async () => {
    reply(200, { cube: { id: "cube_1", deleteAfter: 90, deleteAt: "2026-12-01T01:30:00.000Z" } });
    const result = await runTool(
      findTool("extend_cube"),
      client(),
      { spaceId: "space_xyz", cubeId: "cube_1", deleteAfter: 90 },
      ctx,
    );

    assert.equal(result.isError, undefined);
    assert.deepEqual(JSON.parse(result.content[0]!.text), {
      id: "cube_1",
      deleteAfter: 90,
      deleteAt: "2026-12-01T01:30:00.000Z",
    });
    const req = requests[0]!;
    assert.equal(req.method, "PATCH");
    assert.equal(req.url, "/spaces/space_xyz/cubes/cube_1");
    assert.deepEqual(req.body, { deleteAfter: 90 });
  });

  it("falls back to the default space id", async () => {
    reply(200, { cube: { id: "cube_1" } });
    await runTool(
      findTool("extend_cube"),
      client(),
      { cubeId: "cube_1", deleteAfter: 60 },
      { defaultSpaceId: "space_default" },
    );
    assert.equal(requests[0]!.url, "/spaces/space_default/cubes/cube_1");
  });

  it("surfaces a 409 for a Cube that is already being deleted", async () => {
    reply(409, { error: "This Cube is already being deleted." });
    const result = await runTool(
      findTool("extend_cube"),
      client(),
      { spaceId: "space_xyz", cubeId: "cube_1", deleteAfter: 60 },
      ctx,
    );

    assert.equal(result.isError, true);
    assert.match(result.content[0]!.text, /\(409\).*already being deleted/);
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

  it("sends no query without labels, or with an empty map", async () => {
    for (const args of [{ spaceId: "space_abc" }, { spaceId: "space_abc", labels: {} }]) {
      reply(200, { cubes: [], pagination: {} });
      await runTool(findTool("list_cubes"), client(), args, ctx);
      assert.equal(requests[0]!.url, "/spaces/space_abc/cubes");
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
