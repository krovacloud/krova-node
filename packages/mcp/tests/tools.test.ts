import assert from "node:assert/strict";
import { createServer } from "node:http";
import type { IncomingMessage, Server, ServerResponse } from "node:http";
import { after, before, describe, it } from "node:test";
import type { AddressInfo } from "node:net";
import { KrovaClient } from "@krovacloud/sdk";
import { z } from "zod";
import { runTool, TOOLS, type ToolContext, type ToolDef } from "../src/tools.js";

/** A single captured request against the mock API server. */
interface CapturedRequest {
  method: string;
  url: string;
  headers: NodeJS.Dict<string | string[]>;
  body: unknown;
}

/**
 * A minimal `node:http` mock of the Krova Cloud API. Each test installs a route
 * handler; the server records every request for assertions. No real network is
 * ever touched — the SDK is pointed at `http://127.0.0.1:<port>`.
 */
class MockApi {
  server: Server;
  baseUrl = "";
  requests: CapturedRequest[] = [];
  private route:
    | ((req: CapturedRequest, res: ServerResponse) => void)
    | undefined;

  constructor() {
    this.server = createServer((req, res) => this.onRequest(req, res));
  }

  async start(): Promise<void> {
    await new Promise<void>((resolve) => this.server.listen(0, "127.0.0.1", resolve));
    const { port } = this.server.address() as AddressInfo;
    this.baseUrl = `http://127.0.0.1:${port}/api/v1`;
  }

  async stop(): Promise<void> {
    await new Promise<void>((resolve, reject) =>
      this.server.close((err) => (err ? reject(err) : resolve())),
    );
  }

  /** Install the handler used for the next request(s). */
  handle(route: (req: CapturedRequest, res: ServerResponse) => void): void {
    this.route = route;
    this.requests = [];
  }

  private onRequest(req: IncomingMessage, res: ServerResponse): void {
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
      this.requests.push(captured);
      if (this.route) this.route(captured, res);
      else {
        res.writeHead(500);
        res.end("no route installed");
      }
    });
  }
}

function makeClient(baseUrl: string): KrovaClient {
  return new KrovaClient({ apiKey: "kro_test_key", baseUrl });
}

function findTool(name: string): ToolDef {
  const tool = TOOLS.find((t) => t.name === name);
  assert.ok(tool, `tool ${name} should be registered`);
  return tool;
}

const ctx: ToolContext = { defaultSpaceId: undefined };

const mock = new MockApi();
before(() => mock.start());
after(() => mock.stop());

describe("tool registry", () => {
  it("exposes exactly the expected tools, each with a schema", () => {
    const expected = [
      "list_cubes",
      "get_cube",
      "get_cube_ssh",
      "create_cube",
      "extend_cube",
      "power_off_cube",
      "wake_cube",
      "restart_cube",
      "delete_cube",
      "protect_cube",
      "unprotect_cube",
      "list_regions",
      "list_images",
      "get_pricing",
      "list_domains",
      "get_domain_records",
      "create_domain",
      "update_domain",
      "delete_domain",
      "list_snapshots",
      "create_snapshot",
      "delete_snapshot",
      "restore_cube",
      "list_templates",
      "list_tcp_mappings",
      "create_tcp_mapping",
      "delete_tcp_mapping",
      "list_webhooks",
      "get_webhook",
      "create_webhook",
      "delete_webhook",
      "list_webhook_deliveries",
      "list_backups",
      "get_backup",
      "share_backup",
      "list_backup_shares",
      "accept_backup_share",
      "decline_backup_share",
      "cancel_backup_share",
      // Inside a Cube, over its own SSH (cube-ssh-tools.test.ts covers them).
      "cube_exec",
      "cube_read_file",
      "cube_write_file",
      "cube_list_files",
      "cube_remove_file",
      "cube_sync", // cube-sync.test.ts
      "cube_docker_host",
      // Sandboxes from a krova.yaml spec (sandbox-tools.test.ts covers them).
      "sandbox_up",
      "sandbox_down",
      "sandbox_status",
      "sandbox_validate",
      "sandbox_prune",
      // Pause, previews, the Space, resize, the SSH port, snapshot templates and labels, the
      // Cube PATCH and imports (parity-tools.test.ts covers them).
      "pause_cube",
      "resume_cube",
      "list_previews",
      "create_preview",
      "get_preview",
      "delete_preview",
      "get_space",
      "resize_cube",
      "set_cube_ssh_port",
      "update_snapshot",
      "update_cube",
      "create_import",
      "get_import",
      "complete_import",
      "cancel_import",
      // Monthly Cubes and the Sandbox Pool (pool-and-billing-tools.test.ts covers them).
      "cancel_cube",
      "undo_cancel_cube",
      "promote_cube",
      "demote_cube",
      "undo_demote_cube",
      "convert_cube",
      "migrate_cube",
      "get_pool",
      "set_pool",
      "get_pool_menu",
      "preview_pool",
      "get_pool_usage",
    ].sort();
    assert.deepEqual(TOOLS.map((t) => t.name).sort(), expected);

    for (const tool of TOOLS) {
      assert.ok(tool.title.length > 0, `${tool.name} has a title`);
      assert.ok(tool.description.length > 0, `${tool.name} has a description`);
      assert.equal(typeof tool.inputSchema, "object", `${tool.name} has an inputSchema shape`);
      assert.equal(typeof tool.handler, "function", `${tool.name} has a handler`);
    }
  });

  it("marks read-only tools readOnly and destructive tools destructive", () => {
    const readOnly = [
      "list_cubes",
      "get_cube",
      "list_regions",
      "list_images",
      "get_pricing",
      "list_domains",
      // Reads live DNS and mutates nothing — an agent may call it freely while
      // walking a user through publishing their records.
      "get_domain_records",
      "list_snapshots",
      "list_tcp_mappings",
    ];
    for (const name of readOnly) {
      const tool = findTool(name);
      assert.equal(tool.annotations.readOnlyHint, true, `${name} is readOnlyHint`);
      assert.notEqual(tool.annotations.destructiveHint, true, `${name} is not destructive`);
    }

    // The destructive/billable mutations must advertise destructiveHint so an
    // MCP client can require human confirmation before executing — the guard
    // against a prompt-injected model firing create/delete on untrusted input.
    // restore_cube REPLACES the disk, so it is destructive too.
    for (const name of [
      "create_cube",
      "delete_cube",
      "delete_domain",
      "delete_snapshot",
      "restore_cube",
      "delete_tcp_mapping",
    ]) {
      const tool = findTool(name);
      assert.equal(tool.annotations.readOnlyHint, false, `${name} is not read-only`);
      assert.equal(tool.annotations.destructiveHint, true, `${name} is destructive`);
    }

    // Sleep/wake + the create-resource tools mutate but preserve data — not
    // read-only, not destructive. The termination-protection toggles join this
    // group: they flip a flag, never destroy a Cube, and an agent that
    // repeated either is performing a no-op (the server is idempotent).
    for (const name of [
      "power_off_cube",
      "wake_cube",
      "restart_cube",
      "create_domain",
      "create_snapshot",
      "create_tcp_mapping",
      "protect_cube",
      "unprotect_cube",
      // Moves a deadline; never deletes anything.
      "extend_cube",
    ]) {
      const tool = findTool(name);
      assert.equal(tool.annotations.readOnlyHint, false, `${name} is not read-only`);
      assert.notEqual(tool.annotations.destructiveHint, true, `${name} is not destructive`);
    }
  });

  it("gives cube tools a spaceId/cubeId schema", () => {
    const getCube = findTool("get_cube");
    assert.ok("spaceId" in getCube.inputSchema);
    assert.ok("cubeId" in getCube.inputSchema);

    const createCube = findTool("create_cube");
    for (const field of ["name", "image", "region", "vcpu", "ramGb", "diskGb", "sshPublicKey"]) {
      assert.ok(field in createCube.inputSchema, `create_cube schema has ${field}`);
    }
  });

  it("accepts the 5 GiB disk minimum and refuses smaller or off-step disks", () => {
    const diskGb = findTool("create_cube").inputSchema.diskGb!;
    assert.ok(z.safeParse(diskGb, 5).success, "5 GiB is accepted");
    assert.ok(z.safeParse(diskGb, 10).success, "10 GiB is accepted");
    assert.ok(!z.safeParse(diskGb, 0).success, "0 GiB is refused");
    assert.ok(!z.safeParse(diskGb, 7).success, "a size off the step of 5 is refused");
  });
});

describe("list_cubes", () => {
  it("returns the cubes from the API and hits the right path with X-API-KEY", async () => {
    const cubes = [
      { id: "cube_1", name: "web", state: "running" },
      { id: "cube_2", name: "db", state: "stopped" },
    ];
    mock.handle((_req, res) => {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ cubes, pagination: { page: 1, limit: 100, total: 2, totalPages: 1 } }));
    });

    const result = await runTool(findTool("list_cubes"), makeClient(mock.baseUrl), { spaceId: "space_abc" }, ctx);

    assert.equal(result.isError, undefined);
    const payload = JSON.parse(result.content[0]!.text) as { cubes: typeof cubes };
    assert.deepEqual(payload.cubes, cubes);

    const req = mock.requests[0]!;
    assert.equal(req.method, "GET");
    // Every page is read, 100 at a time (see list-cubes-paging.test.ts).
    assert.equal(req.url, "/spaces/space_abc/cubes?page=1&limit=100");
    assert.equal(req.headers["x-api-key"], "kro_test_key");
  });

  it("falls back to the default space id from context", async () => {
    mock.handle((_req, res) => {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ cubes: [], pagination: { page: 1, limit: 100, total: 0, totalPages: 0 } }));
    });

    const result = await runTool(
      findTool("list_cubes"),
      makeClient(mock.baseUrl),
      {},
      { defaultSpaceId: "space_default" },
    );

    assert.equal(result.isError, undefined);
    assert.equal(mock.requests[0]!.url, "/spaces/space_default/cubes?page=1&limit=100");
  });

  it("errors when no spaceId is available", async () => {
    mock.handle((_req, res) => {
      res.writeHead(200);
      res.end("{}");
    });
    const result = await runTool(findTool("list_cubes"), makeClient(mock.baseUrl), {}, ctx);
    assert.equal(result.isError, true);
    assert.match(result.content[0]!.text, /No spaceId provided/);
    assert.equal(mock.requests.length, 0, "no API call should be made");
  });
});

describe("create_cube", () => {
  it("sends the correct POST body (resources nested) and returns the created cube", async () => {
    const created = { id: "cube_new", name: "api", state: "pending" };
    // The Krova Cloud create-Cube endpoint wraps the created resource in a
    // `{ cube: ... }` envelope; the SDK unwraps it and returns the Cube.
    mock.handle((_req, res) => {
      res.writeHead(201, { "content-type": "application/json" });
      res.end(JSON.stringify({ cube: created }));
    });

    const result = await runTool(
      findTool("create_cube"),
      makeClient(mock.baseUrl),
      {
        spaceId: "space_xyz",
        name: "api",
        image: "ubuntu-24.04",
        region: "us-east",
        vcpu: 2,
        ramGb: 4,
        diskGb: 40,
        sshPublicKey: "ssh-ed25519 AAAA test@krova",
      },
      ctx,
    );

    assert.equal(result.isError, undefined);
    assert.deepEqual(JSON.parse(result.content[0]!.text), created);

    const req = mock.requests[0]!;
    assert.equal(req.method, "POST");
    assert.equal(req.url, "/spaces/space_xyz/cubes");
    assert.deepEqual(req.body, {
      name: "api",
      image: "ubuntu-24.04",
      region: "us-east",
      resources: { vcpu: 2, ramGb: 4, diskGb: 40 },
      sshPublicKey: "ssh-ed25519 AAAA test@krova",
    });
  });
});

describe("error handling", () => {
  it("surfaces a non-2xx API response as a tool error with the API message", async () => {
    mock.handle((_req, res) => {
      res.writeHead(404, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: "Cube not found" }));
    });

    const result = await runTool(
      findTool("get_cube"),
      makeClient(mock.baseUrl),
      { spaceId: "space_abc", cubeId: "missing" },
      ctx,
    );

    assert.equal(result.isError, true);
    assert.match(result.content[0]!.text, /404/);
    assert.match(result.content[0]!.text, /Cube not found/);
  });
});

describe("catalog tools", () => {
  it("list_regions / list_images / get_pricing hit their endpoints", async () => {
    for (const [name, path, body] of [
      ["list_regions", "/regions", { data: [{ slug: "us-east" }] }],
      ["list_images", "/images", { data: [{ slug: "ubuntu-24.04" }] }],
      ["get_pricing", "/pricing", { compute: { vcpuHour: 0.01 } }],
    ] as const) {
      mock.handle((_req, res) => {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify(body));
      });
      const result = await runTool(findTool(name), makeClient(mock.baseUrl), {}, ctx);
      assert.equal(result.isError, undefined, `${name} should succeed`);
      assert.equal(mock.requests[0]!.url, path);
      assert.deepEqual(JSON.parse(result.content[0]!.text), body);
    }
  });
});

describe("resource tools (domains, snapshots, tcp)", () => {
  it("list_domains unwraps { domains } and hits the right path", async () => {
    mock.handle((_req, res) => {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ domains: [{ id: "dom_1", domain: "app.example.com" }] }));
    });
    const result = await runTool(
      findTool("list_domains"),
      makeClient(mock.baseUrl),
      { spaceId: "space_abc", cubeId: "cube_1" },
      ctx,
    );
    assert.equal(result.isError, undefined);
    assert.equal(mock.requests[0]!.url, "/spaces/space_abc/cubes/cube_1/domains?page=1&limit=100");
    const payload = JSON.parse(result.content[0]!.text) as Array<{ id: string }>;
    assert.equal(payload[0]!.id, "dom_1");
  });

  it("create_snapshot posts to the snapshots endpoint and returns the snapshot", async () => {
    mock.handle((_req, res) => {
      res.writeHead(201, { "content-type": "application/json" });
      res.end(JSON.stringify({ snapshot: { id: "snap_1", name: "nightly" } }));
    });
    const result = await runTool(
      findTool("create_snapshot"),
      makeClient(mock.baseUrl),
      { spaceId: "space_abc", cubeId: "cube_1", name: "nightly" },
      ctx,
    );
    assert.equal(result.isError, undefined);
    assert.equal(mock.requests[0]!.method, "POST");
    assert.equal(mock.requests[0]!.url, "/spaces/space_abc/cubes/cube_1/snapshots");
    const snap = JSON.parse(result.content[0]!.text) as { id: string };
    assert.equal(snap.id, "snap_1");
  });

  it("create_tcp_mapping forwards udpEnabled when given, but omits it entirely on silence", async () => {
    // ⛔ Regression lock for the UDP-forwarding default: the server defaults
    // `udpEnabled` to `true` when the field is absent from the request body.
    // If this tool ever sent `udpEnabled: false` on silence, every mapping it
    // creates would silently become TCP-only — the opposite of the intended
    // default.
    mock.handle((_req, res) => {
      res.writeHead(201, { "content-type": "application/json" });
      res.end(JSON.stringify({ tcpMapping: { id: "map_1", cubePort: 5000, hostPort: 30000 } }));
    });
    await runTool(
      findTool("create_tcp_mapping"),
      makeClient(mock.baseUrl),
      { spaceId: "space_abc", cubeId: "cube_1", cubePort: 5000, udpEnabled: false },
      ctx,
    );
    assert.equal(
      (mock.requests[0]!.body as { udpEnabled?: boolean }).udpEnabled,
      false,
      "an explicit udpEnabled must be forwarded as given",
    );

    mock.handle((_req, res) => {
      res.writeHead(201, { "content-type": "application/json" });
      res.end(JSON.stringify({ tcpMapping: { id: "map_2", cubePort: 5001, hostPort: 30001 } }));
    });
    await runTool(
      findTool("create_tcp_mapping"),
      makeClient(mock.baseUrl),
      { spaceId: "space_abc", cubeId: "cube_1", cubePort: 5001 },
      ctx,
    );
    assert.ok(
      !("udpEnabled" in (mock.requests[0]!.body as Record<string, unknown>)),
      "an omitted udpEnabled must send no udpEnabled key, letting the server default (true) apply",
    );
  });

  it("restore_cube is destructive and posts the snapshotId", async () => {
    mock.handle((_req, res) => {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ success: true }));
    });
    const result = await runTool(
      findTool("restore_cube"),
      makeClient(mock.baseUrl),
      { spaceId: "space_abc", cubeId: "cube_1", snapshotId: "snap_9" },
      ctx,
    );
    assert.equal(result.isError, undefined);
    assert.equal(mock.requests[0]!.url, "/spaces/space_abc/cubes/cube_1/restore");
    assert.equal((mock.requests[0]!.body as { snapshotId: string }).snapshotId, "snap_9");
  });
});

describe("restart_cube", () => {
  it("is described as a COLD restart that changes the kernel", () => {
    // An in-Cube `reboot` looks equivalent to an agent but cannot change the
    // kernel — Firecracker treats a guest reboot as a shutdown and the kernel
    // is host-supplied. If this description stops saying so, an agent asked to
    // "pick up the new kernel" may run `reboot` over SSH instead and silently
    // leave the Cube on the old one, with no error to notice.
    const tool = findTool("restart_cube");
    assert.match(tool.description, /cold/i, "must say COLD restart");
    assert.match(tool.description, /kernel/i, "must mention the kernel");
    assert.match(tool.description, /preserved/i, "must say disk state is preserved");
  });

  it("is NOT marked idempotent — each call is a real stop+relaunch", () => {
    // Unlike power_off/wake (where a repeat is a no-op), every restart is an
    // actual interruption, and the API 409s a concurrent one rather than
    // coalescing. Marking it idempotent would invite an agent to retry freely.
    const tool = findTool("restart_cube");
    assert.equal(tool.annotations.idempotentHint, false);
  });
});

describe("origin scheme", () => {
  // The origin scheme is why `update_domain` exists: a Cube that terminates TLS
  // itself (a control panel holding its own certificate) answers plain HTTP with
  // a redirect, so an already-attached domain has to be switchable after the
  // fact — create-only would not serve the real case.
  it("is settable on create and on update, and only accepts http or https", () => {
    for (const name of ["create_domain", "update_domain"]) {
      const tool = TOOLS.find((t) => t.name === name);
      assert.ok(tool, `${name} exists`);
      const field = (tool.inputSchema as Record<string, unknown>).originScheme;
      assert.ok(field, `${name} exposes originScheme`);

      const parsed = (field as { safeParse: (v: unknown) => { success: boolean } });
      assert.equal(parsed.safeParse("https").success, true, `${name} accepts https`);
      assert.equal(parsed.safeParse("http").success, true, `${name} accepts http`);
      assert.equal(
        parsed.safeParse("ftp").success,
        false,
        `${name} must reject a scheme the API does not accept`
      );
    }
  });

  it("is optional on create and on update", () => {
    // Create without it keeps today's cleartext default. On update it became
    // optional when update_domain gained proxyProtocol: a call may change
    // either setting, and the handler refuses one that names neither.
    const create = TOOLS.find((t) => t.name === "create_domain");
    const update = TOOLS.find((t) => t.name === "update_domain");
    // ⛔ Assert the tools exist BEFORE indexing their schema. This used to read
    // `(create?.inputSchema as Record<…>).originScheme` — the cast satisfied
    // the compiler while the `?.` guaranteed a TypeError the moment either
    // tool was renamed or removed, which is exactly when you want a legible
    // failure. Flagged by `no-unsafe-optional-chaining`.
    assert.ok(create, "create_domain tool must exist");
    assert.ok(update, "update_domain tool must exist");
    const createField = (create.inputSchema as Record<string, { isOptional?: () => boolean }>)
      .originScheme;
    const updateField = (update.inputSchema as Record<string, { isOptional?: () => boolean }>)
      .originScheme;
    assert.ok(createField, "create_domain must expose originScheme");
    assert.ok(updateField, "update_domain must expose originScheme");
    assert.equal(createField.isOptional?.(), true, "optional on create");
    assert.equal(updateField.isOptional?.(), true, "optional on update");
  });
});

// ChatGPT's app review requires readOnlyHint, destructiveHint and openWorldHint as explicit booleans on every tool, and the MCP spec reads a missing destructiveHint as true, so an additive write tool without one is treated as destructive.
it("every tool declares readOnlyHint, destructiveHint and openWorldHint explicitly", () => {
  for (const tool of TOOLS) {
    for (const hint of ["readOnlyHint", "destructiveHint", "openWorldHint"] as const) {
      assert.equal(typeof tool.annotations[hint], "boolean", `${tool.name} is missing ${hint}`);
    }
    if (tool.annotations.readOnlyHint) {
      assert.equal(tool.annotations.destructiveHint, false, `${tool.name} is read-only but marked destructive`);
    }
  }
});

describe("create_domain: a wildcard that is not proven yet", () => {
  it("hands the model the TXT record to publish", async () => {
    const mock = new MockApi();
    await mock.start();
    mock.handle((_req, res) => {
      res.writeHead(409, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          error: "example.com is already claimed by another workspace.",
          errorMeta: { needsOwnershipRecord: true, recordHost: "_krova-verify.example.com", recordValue: "abc123" },
        }),
      );
    });
    try {
      const result = await runTool(findTool("create_domain"), makeClient(mock.baseUrl), { spaceId: "s", cubeId: "c", domain: "*.example.com", port: 80 }, {});
      assert.equal(result.isError, true);
      assert.match(result.content[0]!.text, /_krova-verify\.example\.com = abc123/);
    } finally {
      await mock.stop();
    }
  });
});
