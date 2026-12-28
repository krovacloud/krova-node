import assert from "node:assert/strict";
import { createServer } from "node:http";
import type { IncomingMessage, Server, ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { after, before, describe, it } from "node:test";

import { KrovaClient } from "@krovacloud/sdk";
import { z } from "zod";

import { runTool, TOOLS, type ToolContext, type ToolDef } from "../src/tools.js";

/**
 * The tools that bring the MCP server to the same reach as the SDK and the CLI: pause and resume,
 * previews, the Space, resize, the SSH port, snapshot templates and labels, imports, the fuller
 * create, the Cube PATCH, the domain settings, and idempotency keys. Each runs against a local
 * mock API, so the request that leaves the SDK is the thing checked.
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

describe("pause_cube and resume_cube", () => {
  it("pause_cube POSTs /pause with the Idempotency-Key", async () => {
    reset();
    const result = await run("pause_cube", { cubeId: "cube_1", idempotencyKey: "k-1" });
    assert.equal(result.isError, undefined, result.content[0]?.text);
    assert.equal(sent().method, "POST");
    assert.equal(sent().url, "/spaces/space_default/cubes/cube_1/pause");
    assert.equal(idemKey(sent()), "k-1");
  });

  it("resume_cube POSTs /resume and sends no key when none is given", async () => {
    reset();
    await run("resume_cube", { cubeId: "cube_1" });
    assert.equal(sent().url, "/spaces/space_default/cubes/cube_1/resume");
    assert.equal(idemKey(sent()), undefined);
  });

  it("neither is read-only or destructive, and the descriptions name the limits", () => {
    for (const name of ["pause_cube", "resume_cube"]) {
      const tool = findTool(name);
      assert.equal(tool.annotations.readOnlyHint, false);
      assert.equal(tool.annotations.destructiveHint, false);
    }
    assert.match(findTool("pause_cube").description, /32 GB/);
    assert.match(findTool("resume_cube").description, /wake_cube/);
  });

  it("pause_cube says the answer reads stopping with operation pausing, not running", () => {
    const text = findTool("pause_cube").description;
    assert.match(text, /state `?stopping`?/);
    assert.match(text, /operation \\?"pausing\\?"/);
    assert.doesNotMatch(text, /still running/);
  });

  it("wake_cube points a paused Cube at resume_cube", () => {
    assert.match(findTool("wake_cube").description, /resume_cube/);
  });
});

describe("idleAction", () => {
  it("accepts pause on create_cube and on update_cube", () => {
    for (const name of ["create_cube", "update_cube"]) {
      const idleAction = findTool(name).inputSchema.idleAction!;
      for (const ok of ["stop", "delete", "pause"]) {
        assert.ok(z.safeParse(idleAction, ok).success, `${name} accepts ${ok}`);
      }
      assert.ok(!z.safeParse(idleAction, "hibernate").success);
    }
  });
});

describe("previews", () => {
  it("list_previews reads the Cube's previews", async () => {
    reset((_req, res) => json(res, 200, { previews: [{ id: "pv_1" }] }));
    const result = await run("list_previews", { cubeId: "cube_1" });
    assert.equal(sent().method, "GET");
    assert.equal(sent().url, "/spaces/space_default/cubes/cube_1/previews?page=1&limit=100");
    assert.match(result.content[0]?.text ?? "", /pv_1/);
    assert.equal(findTool("list_previews").annotations.readOnlyHint, true);
  });

  it("create_preview sends port, ttlSeconds and mode, and the key", async () => {
    reset((_req, res) => json(res, 202, { preview: { id: "pv_1", status: "creating" }, link: "https://x" }));
    const result = await run("create_preview", {
      cubeId: "cube_1",
      port: 3000,
      ttlSeconds: 600,
      mode: "control",
      idempotencyKey: "k-2",
    });
    assert.equal(result.isError, undefined, result.content[0]?.text);
    assert.equal(sent().method, "POST");
    assert.equal(sent().url, "/spaces/space_default/cubes/cube_1/previews");
    assert.deepEqual(sent().body, { port: 3000, ttlSeconds: 600, mode: "control" });
    assert.equal(idemKey(sent()), "k-2");
  });

  it("create_preview sends only the port when nothing else is set", async () => {
    reset((_req, res) => json(res, 202, { preview: { id: "pv_2" }, link: "https://x" }));
    await run("create_preview", { cubeId: "cube_1", port: 8080 });
    assert.deepEqual(sent().body, { port: 8080 });
  });

  it("create_preview limits the port, the lifetime and the mode in its schema", () => {
    const schema = z.object(findTool("create_preview").inputSchema);
    const base = { cubeId: "c", port: 80 };
    assert.ok(schema.safeParse(base).success);
    assert.ok(!schema.safeParse({ ...base, port: 0 }).success);
    assert.ok(!schema.safeParse({ ...base, port: 65_536 }).success);
    assert.ok(!schema.safeParse({ ...base, ttlSeconds: 59 }).success);
    assert.ok(!schema.safeParse({ ...base, ttlSeconds: 604_801 }).success);
    assert.ok(!schema.safeParse({ ...base, mode: "edit" }).success);
  });

  it("create_preview tells the model the link is a secret shown once", () => {
    const text = findTool("create_preview").description;
    assert.match(text, /once/);
    assert.match(text, /password/);
  });

  it("get_preview reads one, and delete_preview revokes it", async () => {
    reset((_req, res) => json(res, 200, { preview: { id: "pv_1" } }));
    await run("get_preview", { cubeId: "cube_1", previewId: "pv_1" });
    assert.equal(sent().method, "GET");
    assert.equal(sent().url, "/spaces/space_default/cubes/cube_1/previews/pv_1");
    reset((_req, res) => json(res, 200, { preview: { id: "pv_1", status: "revoking" } }));
    await run("delete_preview", { cubeId: "cube_1", previewId: "pv_1" });
    assert.equal(sent().method, "DELETE");
    assert.equal(sent().url, "/spaces/space_default/cubes/cube_1/previews/pv_1");
    assert.equal(findTool("delete_preview").annotations.destructiveHint, true);
  });
});

describe("get_space", () => {
  it("reads GET /space and takes no spaceId", async () => {
    reset((_req, res) => json(res, 200, { id: "space_9", name: "Mine" }));
    const result = await run("get_space", {});
    assert.equal(sent().method, "GET");
    assert.equal(sent().url, "/space");
    assert.match(result.content[0]?.text ?? "", /space_9/);
    assert.deepEqual(Object.keys(findTool("get_space").inputSchema), []);
    assert.equal(findTool("get_space").annotations.readOnlyHint, true);
  });
});

describe("resize_cube", () => {
  it("sends only the dimensions given, with the key", async () => {
    reset((_req, res) => json(res, 200, { state: "queued" }));
    const result = await run("resize_cube", { cubeId: "cube_1", vcpu: 4, diskGb: 40, idempotencyKey: "k-3" });
    assert.equal(result.isError, undefined, result.content[0]?.text);
    assert.equal(sent().method, "POST");
    assert.equal(sent().url, "/spaces/space_default/cubes/cube_1/resize");
    assert.deepEqual(sent().body, { resources: { vcpu: 4, diskGb: 40 } });
    assert.equal(idemKey(sent()), "k-3");
  });

  it("refuses an empty resize without calling the API", async () => {
    reset();
    const result = await run("resize_cube", { cubeId: "cube_1" });
    assert.equal(result.isError, true);
    assert.match(result.content[0]?.text ?? "", /vcpu, ramGb or diskGb/);
    assert.equal(requests.length, 0);
  });

  it("says that a resize can power-cycle the Cube and that disk only grows", () => {
    const text = findTool("resize_cube").description;
    assert.match(text, /restart/i);
    assert.match(text, /only grow/i);
  });
});

describe("set_cube_ssh_port", () => {
  it("PUTs the in-Cube port", async () => {
    reset();
    await run("set_cube_ssh_port", { cubeId: "cube_1", cubePort: 2200 });
    assert.equal(sent().method, "PUT");
    assert.equal(sent().url, "/spaces/space_default/cubes/cube_1/ssh-port");
    assert.deepEqual(sent().body, { cubePort: 2200 });
    assert.match(findTool("set_cube_ssh_port").description, /unreachable/);
  });
});

describe("update_snapshot", () => {
  it("marks a template and sets labels in one PATCH", async () => {
    reset((_req, res) => json(res, 200, { snapshot: { id: "snap_1" } }));
    await run("update_snapshot", {
      cubeId: "cube_1",
      snapshotId: "snap_1",
      isTemplate: true,
      labels: { env: "ci" },
    });
    assert.equal(sent().method, "PATCH");
    assert.equal(sent().url, "/spaces/space_default/cubes/cube_1/snapshots/snap_1");
    assert.deepEqual(sent().body, { isTemplate: true, labels: { env: "ci" } });
  });

  it("clears labels with an empty map", async () => {
    reset((_req, res) => json(res, 200, { snapshot: { id: "snap_1" } }));
    await run("update_snapshot", { cubeId: "cube_1", snapshotId: "snap_1", labels: {} });
    assert.deepEqual(sent().body, { labels: {} });
  });

  it("refuses a call with neither field, without calling the API", async () => {
    reset();
    const result = await run("update_snapshot", { cubeId: "cube_1", snapshotId: "snap_1" });
    assert.equal(result.isError, true);
    assert.match(result.content[0]?.text ?? "", /isTemplate, labels, or both/);
    assert.equal(requests.length, 0);
  });
});

describe("list_templates", () => {
  it("sends each label as its own label=key=value parameter", async () => {
    reset((_req, res) => json(res, 200, { templates: [] }));
    await run("list_templates", { labels: { team: "ml", env: "ci" } });
    assert.equal(sent().url, "/spaces/space_default/templates?label=team%3Dml&label=env%3Dci&page=1&limit=100");
  });

  it("sends no parameter without a filter", async () => {
    reset((_req, res) => json(res, 200, { templates: [] }));
    await run("list_templates", {});
    assert.equal(sent().url, "/spaces/space_default/templates?page=1&limit=100");
  });
});

describe("update_cube", () => {
  it("sends every field it is given in one PATCH", async () => {
    reset((_req, res) => json(res, 200, { cube: { id: "cube_1" } }));
    const result = await run("update_cube", {
      cubeId: "cube_1",
      name: "renamed",
      labels: { team: "ml" },
      idleTimeoutMinutes: 30,
      idleAction: "pause",
      sandbox: false,
      deleteAfter: null,
      deleteWhenStopped: false,
      autoSnapshots: true,
      backupOnDelete: false,
      terminationProtection: true,
    });
    assert.equal(result.isError, undefined, result.content[0]?.text);
    assert.equal(sent().method, "PATCH");
    assert.equal(sent().url, "/spaces/space_default/cubes/cube_1");
    assert.deepEqual(sent().body, {
      name: "renamed",
      labels: { team: "ml" },
      idleTimeoutMinutes: 30,
      idleAction: "pause",
      sandbox: false,
      deleteAfter: null,
      deleteWhenStopped: false,
      autoSnapshots: true,
      backupOnDelete: false,
      terminationProtection: true,
    });
  });

  it("sends only the fields given, and keeps an explicit null and an empty labels map", async () => {
    reset((_req, res) => json(res, 200, { cube: { id: "cube_1" } }));
    await run("update_cube", { cubeId: "cube_1", idleTimeoutMinutes: null, labels: {} });
    assert.deepEqual(sent().body, { idleTimeoutMinutes: null, labels: {} });
  });

  it("refuses a call with nothing to change, without calling the API", async () => {
    reset();
    const result = await run("update_cube", { cubeId: "cube_1" });
    assert.equal(result.isError, true);
    assert.match(result.content[0]?.text ?? "", /nothing to change/);
    assert.equal(requests.length, 0);
  });

  it("is marked destructive, because it can set a deletion deadline", () => {
    const tool = findTool("update_cube");
    assert.equal(tool.annotations.destructiveHint, true);
    assert.equal(tool.annotations.readOnlyHint, false);
    assert.match(tool.description, /extend_cube/);
  });

  it("limits the name to 64 characters and the deadline to 5 to 43200 minutes or null", () => {
    const { name, deleteAfter } = findTool("update_cube").inputSchema;
    assert.ok(z.safeParse(name!, "a".repeat(64)).success);
    assert.ok(!z.safeParse(name!, "a".repeat(65)).success);
    assert.ok(!z.safeParse(name!, "").success);
    assert.ok(z.safeParse(deleteAfter!, null).success);
    assert.ok(z.safeParse(deleteAfter!, 5).success);
    assert.ok(!z.safeParse(deleteAfter!, 4).success);
  });
});

describe("create_cube, the fields the API has and the tool lacked", () => {
  const base = { name: "x", image: "ubuntu-24.04", vcpu: 1, ramGb: 1, diskGb: 10, sshPublicKey: "ssh-ed25519 AAAA" };

  it("forwards autoSnapshots false and backupOnDelete false, and the Idempotency-Key", async () => {
    reset((_req, res) => json(res, 201, { cube: { id: "cube_1" } }));
    await run("create_cube", { ...base, autoSnapshots: false, backupOnDelete: false, idempotencyKey: "k-4" });
    const body = sent().body as Record<string, unknown>;
    assert.equal(body.autoSnapshots, false);
    assert.equal(body.backupOnDelete, false);
    assert.equal("idempotencyKey" in body, false, "the key is a header, not a body field");
    assert.equal(idemKey(sent()), "k-4");
  });

  it("forwards the literal auto region unchanged", async () => {
    reset((_req, res) => json(res, 201, { cube: { id: "cube_1" } }));
    await run("create_cube", { ...base, region: "auto" });
    assert.equal((sent().body as Record<string, unknown>).region, "auto");
  });

  it("leaves them out when they are not set, so the API default (true) applies", async () => {
    reset((_req, res) => json(res, 201, { cube: { id: "cube_1" } }));
    await run("create_cube", base);
    const body = sent().body as Record<string, unknown>;
    assert.equal("autoSnapshots" in body, false);
    assert.equal("backupOnDelete" in body, false);
    assert.equal(idemKey(sent()), undefined);
  });
});

describe("Cube actions take an idempotencyKey", () => {
  const cases: [string, Record<string, unknown>, string][] = [
    ["delete_cube", {}, "DELETE /spaces/space_default/cubes/cube_1"],
    ["power_off_cube", {}, "POST /spaces/space_default/cubes/cube_1/power-off"],
    ["wake_cube", {}, "POST /spaces/space_default/cubes/cube_1/wake"],
    ["restart_cube", {}, "POST /spaces/space_default/cubes/cube_1/restart"],
    ["restore_cube", { snapshotId: "snap_1" }, "POST /spaces/space_default/cubes/cube_1/restore"],
    ["create_snapshot", {}, "POST /spaces/space_default/cubes/cube_1/snapshots"],
    ["create_domain", { domain: "a.example.com", port: 80 }, "POST /spaces/space_default/cubes/cube_1/domains"],
    ["create_tcp_mapping", { cubePort: 5432 }, "POST /spaces/space_default/cubes/cube_1/tcp-mappings"],
  ];
  for (const [name, extra, line] of cases) {
    it(`${name} sends it as the Idempotency-Key header`, async () => {
      reset((_req, res) =>
        json(res, 200, { success: true, cube: {}, snapshot: {}, domain: {}, tcpMapping: {} }),
      );
      const result = await run(name, { cubeId: "cube_1", ...extra, idempotencyKey: "k-9" });
      assert.equal(result.isError, undefined, result.content[0]?.text);
      assert.equal(`${sent().method} ${sent().url}`, line);
      assert.equal(idemKey(sent()), "k-9");
      const body = sent().body as Record<string, unknown> | undefined;
      assert.equal(body !== undefined && "idempotencyKey" in body, false);
    });
  }

  it("share_backup sends it too", async () => {
    reset((_req, res) => json(res, 200, { share: {} }));
    await run("share_backup", { backupId: "b_1", destinationSpaceId: "space_2", idempotencyKey: "k-9" });
    assert.equal(idemKey(sent()), "k-9");
  });

  it("power_off_cube sends force in the body", async () => {
    reset();
    await run("power_off_cube", { cubeId: "cube_1", force: true });
    assert.deepEqual(sent().body, { force: true });
  });

  it("power_off_cube sends no body without force", async () => {
    reset();
    await run("power_off_cube", { cubeId: "cube_1" });
    assert.equal(sent().body, undefined);
  });

  it("refuses an empty key and one over 255 characters in the schema", () => {
    const key = findTool("delete_cube").inputSchema.idempotencyKey!;
    assert.ok(z.safeParse(key, "a".repeat(255)).success);
    assert.ok(!z.safeParse(key, "a".repeat(256)).success);
    assert.ok(!z.safeParse(key, "").success);
  });
});

describe("domain settings", () => {
  const settings = {
    securityHeadersMode: "app_managed",
    responseHeaderTimeoutSecs: 120,
    maxRequestBodyMb: 50,
    responseCompression: true,
    ipAllowList: ["203.0.113.0/24"],
    ipDenyList: ["198.51.100.7"],
    basicAuthUser: "admin",
    basicAuthPassword: "s3cret-pass",
    corsConfig: { allowedOrigins: ["https://app.example.com"], maxAgeSeconds: 600 },
    responseHeaderOverrides: { set: { "X-A": "1" }, remove: ["Server"] },
    requestHeaderOverrides: { set: { "X-B": "2" } },
  };

  it("create_domain forwards every setting", async () => {
    reset((_req, res) => json(res, 201, { domain: { id: "d_1" }, records: [] }));
    const result = await run("create_domain", {
      cubeId: "cube_1",
      domain: "app.example.com",
      port: 3000,
      ...settings,
    });
    assert.equal(result.isError, undefined, result.content[0]?.text);
    assert.deepEqual(sent().body, { domain: "app.example.com", port: 3000, ...settings });
  });

  it("create_domain still sends only domain and port by default", async () => {
    reset((_req, res) => json(res, 201, { domain: { id: "d_1" }, records: [] }));
    await run("create_domain", { cubeId: "cube_1", domain: "app.example.com", port: 80 });
    assert.deepEqual(sent().body, { domain: "app.example.com", port: 80 });
  });

  it("update_domain forwards the settings, and nothing else", async () => {
    reset((_req, res) => json(res, 200, { domain: { id: "d_1" } }));
    await run("update_domain", { cubeId: "cube_1", mappingId: "d_1", ...settings });
    assert.equal(sent().method, "PATCH");
    assert.deepEqual(sent().body, settings);
  });

  it("update_domain sends null to clear the lists, the limit, the CORS policy and the overrides", async () => {
    reset((_req, res) => json(res, 200, { domain: { id: "d_1" } }));
    await run("update_domain", {
      cubeId: "cube_1",
      mappingId: "d_1",
      ipAllowList: null,
      ipDenyList: null,
      maxRequestBodyMb: null,
      corsConfig: null,
      responseHeaderOverrides: null,
      requestHeaderOverrides: null,
      basicAuthUser: null,
    });
    assert.deepEqual(sent().body, {
      ipAllowList: null,
      ipDenyList: null,
      maxRequestBodyMb: null,
      corsConfig: null,
      responseHeaderOverrides: null,
      requestHeaderOverrides: null,
      basicAuthUser: null,
    });
  });

  it("update_domain with only one new setting is no longer 'nothing to change'", async () => {
    reset((_req, res) => json(res, 200, { domain: { id: "d_1" } }));
    const result = await run("update_domain", { cubeId: "cube_1", mappingId: "d_1", responseCompression: false });
    assert.equal(result.isError, undefined, result.content[0]?.text);
    assert.deepEqual(sent().body, { responseCompression: false });
  });

  it("update_domain with nothing at all is still refused locally", async () => {
    reset();
    const result = await run("update_domain", { cubeId: "cube_1", mappingId: "d_1" });
    assert.equal(result.isError, true);
    assert.match(result.content[0]?.text ?? "", /nothing to change/);
    assert.equal(requests.length, 0);
  });

  it("refuses a Basic Auth user without a password, and a password without a user", async () => {
    reset();
    const noPassword = await run("update_domain", { cubeId: "c", mappingId: "d", basicAuthUser: "admin" });
    assert.equal(noPassword.isError, true);
    assert.match(noPassword.content[0]?.text ?? "", /basicAuthPassword/);
    const noUser = await run("create_domain", { cubeId: "c", domain: "a.example.com", port: 80, basicAuthPassword: "x" });
    assert.equal(noUser.isError, true);
    assert.match(noUser.content[0]?.text ?? "", /basicAuthUser/);
    const removeWithPassword = await run("update_domain", {
      cubeId: "c", mappingId: "d", basicAuthUser: null, basicAuthPassword: "x",
    });
    assert.equal(removeWithPassword.isError, true);
    assert.equal(requests.length, 0);
  });

  it("limits each setting the way the API does", () => {
    const schema = z.object(findTool("update_domain").inputSchema);
    const base = { cubeId: "c", mappingId: "d" };
    const ok = (extra: Record<string, unknown>) => schema.safeParse({ ...base, ...extra }).success;
    assert.ok(ok({ responseHeaderTimeoutSecs: 10 }) && ok({ responseHeaderTimeoutSecs: 3600 }));
    assert.ok(!ok({ responseHeaderTimeoutSecs: 9 }) && !ok({ responseHeaderTimeoutSecs: 3601 }));
    assert.ok(ok({ maxRequestBodyMb: 1 }) && ok({ maxRequestBodyMb: 10_240 }) && ok({ maxRequestBodyMb: null }));
    assert.ok(!ok({ maxRequestBodyMb: 0 }) && !ok({ maxRequestBodyMb: 10_241 }));
    assert.ok(!ok({ securityHeadersMode: "off" }));
    assert.ok(!ok({ ipAllowList: Array.from({ length: 51 }, () => "1.1.1.1") }));
    assert.ok(!ok({ corsConfig: {} }), "allowedOrigins is required in a CORS policy");
    assert.ok(!ok({ corsConfig: { allowedOrigins: ["*"], maxAgeSeconds: 86_401 } }));
    assert.ok(!ok({ responseHeaderOverrides: { set: { a: 1 } } }));
  });
});

describe("create_tcp_mapping label", () => {
  it("forwards the label, and leaves it out when not set", async () => {
    reset((_req, res) => json(res, 201, { tcpMapping: { id: "m_1" } }));
    await run("create_tcp_mapping", { cubeId: "cube_1", cubePort: 5432, label: "postgres" });
    assert.deepEqual(sent().body, { cubePort: 5432, label: "postgres" });
    reset((_req, res) => json(res, 201, { tcpMapping: { id: "m_2" } }));
    await run("create_tcp_mapping", { cubeId: "cube_1", cubePort: 5432 });
    assert.deepEqual(sent().body, { cubePort: 5432 });
  });

  it("limits the label to 100 characters", () => {
    const label = findTool("create_tcp_mapping").inputSchema.label!;
    assert.ok(z.safeParse(label, "a".repeat(100)).success);
    assert.ok(!z.safeParse(label, "a".repeat(101)).success);
  });
});

describe("imports", () => {
  it("create_import sends the API's body and returns the upload parts", async () => {
    reset((_req, res) => json(res, 201, { importId: "im_1", parts: [{ partNumber: 1, url: "https://s" }] }));
    const result = await run("create_import", {
      name: "restored",
      fileSizeBytes: 5_000_000,
      sshKeyMode: "replace",
      sshPublicKey: "ssh-ed25519 AAAA",
      region: "us-east",
      vcpusOverride: 2,
      ramMbOverride: 2048,
      diskGbOverride: 20,
      userData: "#!/bin/sh",
      expectedConfig: { vcpus: 1, ramMb: 1024, diskLimitGb: 10 },
    });
    assert.equal(result.isError, undefined, result.content[0]?.text);
    assert.equal(sent().method, "POST");
    assert.equal(sent().url, "/spaces/space_default/cubes/imports");
    assert.deepEqual(sent().body, {
      name: "restored",
      fileSizeBytes: 5_000_000,
      sshKeyMode: "replace",
      sshPublicKey: "ssh-ed25519 AAAA",
      region: "us-east",
      vcpusOverride: 2,
      ramMbOverride: 2048,
      diskGbOverride: 20,
      userData: "#!/bin/sh",
      expectedConfig: { vcpus: 1, ramMb: 1024, diskLimitGb: 10 },
    });
    assert.match(result.content[0]?.text ?? "", /im_1/);
  });

  it("create_import needs a key unless the image's own keys are kept, and refuses both", async () => {
    reset();
    const none = await run("create_import", { name: "x", fileSizeBytes: 2_000_000 });
    assert.equal(none.isError, true);
    assert.match(none.content[0]?.text ?? "", /sshPublicKey/);
    const both = await run("create_import", {
      name: "x", fileSizeBytes: 2_000_000, sshKeyMode: "keep", sshPublicKey: "ssh-ed25519 AAAA",
    });
    assert.equal(both.isError, true);
    assert.equal(requests.length, 0);
    const keep = await run("create_import", { name: "x", fileSizeBytes: 2_000_000, sshKeyMode: "keep" });
    assert.equal(keep.isError, undefined, keep.content[0]?.text);
    assert.deepEqual(sent().body, { name: "x", fileSizeBytes: 2_000_000, sshKeyMode: "keep" });
  });

  it("create_import limits the name to 64 characters and the file to 1 MiB or more", () => {
    const schema = z.object(findTool("create_import").inputSchema);
    const base = { name: "x", fileSizeBytes: 1_048_576, sshKeyMode: "keep" };
    assert.ok(schema.safeParse(base).success);
    assert.ok(!schema.safeParse({ ...base, fileSizeBytes: 1_048_575 }).success);
    assert.ok(!schema.safeParse({ ...base, name: "a".repeat(65) }).success);
  });

  it("get_import reads one import", async () => {
    reset((_req, res) => json(res, 200, { import: { id: "im_1", status: "uploading" } }));
    await run("get_import", { importId: "im_1" });
    assert.equal(sent().method, "GET");
    assert.equal(sent().url, "/spaces/space_default/cubes/imports/im_1");
    assert.equal(findTool("get_import").annotations.readOnlyHint, true);
  });

  it("complete_import sends the parts and the config", async () => {
    reset((_req, res) => json(res, 200, { importId: "im_1", cubeId: "cube_9", status: "provisioning" }));
    const body = {
      parts: [{ partNumber: 1, etag: "abc" }],
      config: { vcpus: 1, ramMb: 1024, diskLimitGb: 10, imageId: "ubuntu-24.04", userData: null },
    };
    await run("complete_import", { importId: "im_1", ...body });
    assert.equal(sent().method, "POST");
    assert.equal(sent().url, "/spaces/space_default/cubes/imports/im_1/complete");
    assert.deepEqual(sent().body, body);
  });

  it("cancel_import DELETEs the import and is destructive", async () => {
    reset();
    await run("cancel_import", { importId: "im_1" });
    assert.equal(sent().method, "DELETE");
    assert.equal(sent().url, "/spaces/space_default/cubes/imports/im_1");
    assert.equal(findTool("cancel_import").annotations.destructiveHint, true);
  });

  it("create_import tells the model that the part URLs are upload credentials", () => {
    assert.match(findTool("create_import").description, /upload/i);
    assert.match(findTool("create_import").description, /secret|credential/i);
  });
});

describe("the download-link operation stays out", () => {
  it("has no tool that calls a backup download", () => {
    assert.equal(TOOLS.some((t) => /download/.test(t.name)), false);
  });
});

describe("every new tool declares its hints", () => {
  const names = [
    "pause_cube", "resume_cube", "list_previews", "create_preview", "get_preview", "delete_preview",
    "get_space", "resize_cube", "set_cube_ssh_port", "update_snapshot", "update_cube",
    "create_import", "get_import", "complete_import", "cancel_import",
  ];
  for (const name of names) {
    it(`${name} sets readOnlyHint, destructiveHint and openWorldHint`, () => {
      const a = findTool(name).annotations;
      assert.equal(typeof a.readOnlyHint, "boolean");
      assert.equal(typeof a.destructiveHint, "boolean");
      assert.equal(a.openWorldHint, true);
    });
  }
});
