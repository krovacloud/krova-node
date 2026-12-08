import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, afterEach, before, beforeEach, describe, it } from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { sandboxOwnerId } from "@krovacloud/sdk/sandbox";
import { loadConfig } from "../src/config.js";
import { createServer } from "../src/server.js";
import { TOOLS } from "../src/tools.js";
import { type SandboxFixture, startSandboxFixture } from "./helpers/sandbox-fixture.js";

// The sandbox tools through a real MCP client and server (in-memory transport), against the
// fake Krova API and a fake Cube sshd that runs real shell commands.

const SECRET = "mcp-secret-VALUE-31bb90";
let fx: SandboxFixture;
let dir: string;
let keyFile: string;
const clients: Client[] = [];

before(() => {
  dir = mkdtempSync(join(tmpdir(), "krova-mcp-sbx-"));
  process.env.SBX_TOKEN = SECRET;
  process.env.SBX_NOT_ALLOWED = "should-never-be-read-9981";
});
after(() => {
  rmSync(dir, { recursive: true, force: true });
  delete process.env.SBX_TOKEN;
  delete process.env.SBX_NOT_ALLOWED;
});
beforeEach(async () => {
  fx = await startSandboxFixture();
  keyFile = join(dir, `key_${Math.random().toString(36).slice(2)}`);
  writeFileSync(keyFile, fx.privateKey, { mode: 0o600 });
  chmodSync(keyFile, 0o600);
});
afterEach(async () => {
  for (const c of clients.splice(0)) await c.close();
  await fx.close();
});

async function connect(config: { sshKeyFile?: string; syncRoot?: string; sandboxSecretEnv?: string[] }): Promise<Client> {
  const server = createServer(fx.client, { apiKey: "kro_test", defaultSpaceId: fx.spaceId, ...config });
  const client = new Client({ name: "test-client", version: "0.0.0" });
  const [a, b] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(b), client.connect(a)]);
  clients.push(client);
  return client;
}

async function call(client: Client, name: string, args: Record<string, unknown>): Promise<{ text: string; isError: boolean }> {
  const res = (await client.callTool({ name, arguments: args })) as { content: { type: string; text: string }[]; isError?: boolean };
  return { text: res.content.map((c) => c.text).join("\n"), isError: res.isError === true };
}

const GOOD = {
  version: 1,
  name: "mcpbox",
  env: { APP: "one" },
  secrets: ["SBX_TOKEN"],
  create: 'echo "have $SBX_TOKEN"; printf "%s" "$APP" > "$HOME/app.out"',
  ready: 'test -f "$HOME/app.out"',
};

describe("which sandbox tools are listed", () => {
  it("sandbox_up and sandbox_down need an SSH key; sandbox_status does not", async () => {
    const without = await connect({});
    const names = (await without.listTools()).tools.map((t) => t.name);
    assert.ok(!names.includes("sandbox_up") && !names.includes("sandbox_down"), "not listed without a key");
    assert.ok(names.includes("sandbox_status"));
    // Without a key the other six SSH tools (cube_exec, the file tools and cube_sync) are not listed either.
    assert.equal(names.length, TOOLS.length - 8);

    const withKey = await connect({ sshKeyFile: keyFile, syncRoot: tmpdir() });
    const all = (await withKey.listTools()).tools.map((t) => t.name);
    assert.ok(all.includes("sandbox_up"));
    assert.equal(all.length, TOOLS.length);
  });

  it("advertises hints: up and down destructive, status read-only", async () => {
    const c = await connect({ sshKeyFile: keyFile });
    const tools = (await c.listTools()).tools;
    assert.equal(tools.find((t) => t.name === "sandbox_up")?.annotations?.destructiveHint, true);
    assert.equal(tools.find((t) => t.name === "sandbox_down")?.annotations?.destructiveHint, true);
    assert.equal(tools.find((t) => t.name === "sandbox_status")?.annotations?.readOnlyHint, true);
  });
});

describe("sandbox_up", () => {
  it("brings a sandbox up from a JSON spec, and the secret reaches the Cube and no output", async () => {
    const c = await connect({ sshKeyFile: keyFile, sandboxSecretEnv: ["SBX_TOKEN"] });
    const r = await call(c, "sandbox_up", { spec: GOOD });
    assert.equal(r.isError, false, r.text);
    const out = JSON.parse(r.text) as { name: string; cubeId: string; created: boolean; secrets: string[]; phases: { phase: string }[] };
    assert.deepEqual([out.name, out.created, out.secrets], ["mcpbox", true, ["SBX_TOKEN"]]);
    assert.ok(out.phases.some((p) => p.phase === "ready"));
    assert.equal(readFileSync(join(fx.home, "app.out"), "utf8"), "one");
    assert.equal(readFileSync(join(fx.home, ".krova/secrets.env"), "utf8"), `SBX_TOKEN='${SECRET}'\n`);
    assert.equal(statSync(join(fx.home, ".krova/secrets.env")).mode & 0o777, 0o600);
    assert.ok(!r.text.includes(SECRET), "the tool result holds no secret");
    assert.ok(!JSON.stringify(fx.requests).includes(SECRET));
    assert.ok(!fx.commands.join("\n").includes(SECRET));
    const post = fx.requests.find((q) => q.method === "POST");
    assert.equal("userData" in (JSON.parse(post?.body ?? "{}") as object), false);
  });

  it("is safe to call again: it finds the Cube", async () => {
    const c = await connect({ sshKeyFile: keyFile, sandboxSecretEnv: ["SBX_TOKEN"] });
    await call(c, "sandbox_up", { spec: GOOD });
    const again = JSON.parse((await call(c, "sandbox_up", { spec: GOOD })).text) as { created: boolean };
    assert.equal(again.created, false);
    assert.equal(fx.cubes.size, 1);
  });

  it("a failing step comes back as an error with the echoed secret masked", async () => {
    const c = await connect({ sshKeyFile: keyFile, sandboxSecretEnv: ["SBX_TOKEN"] });
    const r = await call(c, "sandbox_up", { spec: { ...GOOD, create: 'echo "leak $SBX_TOKEN" >&2; exit 5' } });
    assert.equal(r.isError, true);
    assert.match(r.text, /create step/);
    assert.match(r.text, /exit code 5/);
    assert.ok(!r.text.includes(SECRET));
    assert.equal(fx.requests.filter((q) => q.method === "DELETE").length, 1);
  });

  it("refuses what would read this machine, before any API call", async () => {
    const c = await connect({ sshKeyFile: keyFile, sandboxSecretEnv: ["SBX_TOKEN"] });
    const cases: [Record<string, unknown>, RegExp][] = [
      [{ ...GOOD, extends: "/etc/passwd" }, /extends reads a file on this machine/],
      [{ ...GOOD, files: [{ path: "/a", from: "/etc/passwd" }] }, /from reads a file on this machine/],
      [{ ...GOOD, secrets: { SBX_TOKEN: { from: "file:/etc/passwd" } } }, /file: reads a file on this machine/],
      [{ ...GOOD, sync: { from: "/", to: "x" } }, /sync copies a folder from this machine/],
    ];
    for (const [spec, want] of cases) {
      const r = await call(c, "sandbox_up", { spec });
      assert.equal(r.isError, true);
      assert.match(r.text, want);
    }
    assert.deepEqual(fx.requests, []);
  });

  it("reads only the environment variables the operator allowed, and never a KROVA_ one", async () => {
    const c = await connect({ sshKeyFile: keyFile, sandboxSecretEnv: ["SBX_TOKEN"] });
    const notAllowed = await call(c, "sandbox_up", { spec: { version: 1, name: "x", secrets: ["SBX_NOT_ALLOWED"] } });
    assert.equal(notAllowed.isError, true);
    assert.match(notAllowed.text, /not allowed here/);
    assert.ok(!notAllowed.text.includes("should-never-be-read-9981"));
    const viaFrom = await call(c, "sandbox_up", { spec: { version: 1, name: "x", secrets: { MINE: { from: "KROVA_API_KEY" } } } });
    assert.equal(viaFrom.isError, true);
    assert.match(viaFrom.text, /not allowed here/);
    assert.deepEqual(fx.requests, [], "nothing was created");
  });

  it("with no allowed names at all, a spec with secrets is refused and says how to allow them", async () => {
    const c = await connect({ sshKeyFile: keyFile });
    const r = await call(c, "sandbox_up", { spec: GOOD });
    assert.equal(r.isError, true);
    assert.match(r.text, /KROVA_SANDBOX_SECRET_ENV/);
    assert.deepEqual(fx.requests, []);
  });

  it("lists every spec problem at once", async () => {
    const c = await connect({ sshKeyFile: keyFile });
    const r = await call(c, "sandbox_up", { spec: { version: 1, name: "a b", imag: "x", ttl: 5 } });
    assert.equal(r.isError, true);
    for (const want of [/\/name/, /unknown key "imag"/, /\/ttl/]) assert.match(r.text, want);
  });

  it("a spec cannot choose a key, a host or a path: those fields do not exist", async () => {
    const c = await connect({ sshKeyFile: keyFile });
    const up = (await c.listTools()).tools.find((t) => t.name === "sandbox_up");
    const props = Object.keys((up?.inputSchema.properties ?? {}) as object).sort();
    assert.deepEqual(props, ["keepOnFailure", "spaceId", "spec"]);
  });

  it("refuses a key file that other users can read", async () => {
    chmodSync(keyFile, 0o644);
    const c = await connect({ sshKeyFile: keyFile });
    const r = await call(c, "sandbox_up", { spec: { version: 1, name: "x" } });
    assert.equal(r.isError, true);
    assert.match(r.text, /can be read by other users/);
    assert.ok(!r.text.includes(keyFile), "the path is not echoed");
    assert.deepEqual(fx.requests, []);
  });
});

describe("sandbox_down and sandbox_status", () => {
  const owned = (name: string, cubeId = "cube_1"): Record<string, string> => ({
    sandbox: name,
    "sandbox-id": sandboxOwnerId(fx.spaceId, name, fx.privateKey, cubeId),
  });

  it("status finds the Cube by name without a key, and down (with the key that made it) deletes it", async () => {
    fx.addCube({ name: "x", labels: owned("x") });
    const noKey = await connect({});
    const status = JSON.parse((await call(noKey, "sandbox_status", { name: "x" })).text) as { found: boolean; cubes: { id: string }[]; checks: string };
    assert.deepEqual([status.found, status.cubes[0]?.id, status.checks], [true, "cube_1", "skipped"]);
    const c = await connect({ sshKeyFile: keyFile });
    const down = JSON.parse((await call(c, "sandbox_down", { name: "x" })).text) as { found: number; cubes: unknown[] };
    assert.deepEqual([down.found, down.cubes], [1, [{ id: "cube_1", action: "delete" }]]);
    assert.deepEqual(fx.commands, [], "no SSH login was made, only the key was read");
  });

  it("sandbox_down refuses when the server has no key, and changes nothing", async () => {
    fx.addCube({ name: "x", labels: { sandbox: "x" } });
    const c = await connect({});
    const r = await call(c, "sandbox_down", { name: "x" });
    assert.equal(r.isError, true);
    assert.ok(!fx.requests.some((q) => q.method !== "GET"), "nothing was changed");
  });

  it("a bad name is refused by the schema, before any request", async () => {
    const c = await connect({ sshKeyFile: keyFile });
    for (const bad of ["a b", "../x", "", "x".repeat(64)]) {
      const r = await call(c, "sandbox_down", { name: bad });
      assert.equal(r.isError, true, JSON.stringify(bad));
    }
    assert.deepEqual(fx.requests, []);
  });

  it("status with a spec and a key checks ports, and never runs the spec's ready command (so it stays read-only)", async () => {
    const c = await connect({ sshKeyFile: keyFile, sandboxSecretEnv: ["SBX_TOKEN"] });
    await call(c, "sandbox_up", { spec: GOOD });
    fx.commands.length = 0;
    const probe = { ...GOOD, ready: 'touch "$HOME/ran-ready"; echo "leak $SBX_TOKEN"', ports: [1] };
    const r = JSON.parse((await call(c, "sandbox_status", { name: "mcpbox", spec: probe })).text) as {
      checks: string;
      ready: boolean | null;
      ports: { port: number }[];
      notes: string[];
    };
    assert.deepEqual([r.checks, r.ready, r.ports.length], ["done", null, 1]);
    assert.ok(r.notes.some((n) => /ready was not checked/.test(n)));
    assert.ok(!fx.commands.some((cmd) => cmd.includes("ran-ready")), "the ready command was not sent to the Cube");
    assert.equal(existsSync(join(fx.home, "ran-ready")), false);
  });

  it("down leaves a protected Cube alone and a Cube this server's key did not make", async () => {
    fx.addCube({ name: "x", labels: owned("x"), terminationProtection: true });
    const c = await connect({ sshKeyFile: keyFile });
    const protectedCube = await call(c, "sandbox_down", { name: "x" });
    assert.equal(protectedCube.isError, true);
    assert.match(protectedCube.text, /termination protection/);
    fx.cubes.clear();
    fx.addCube({ name: "y", labels: { sandbox: "y" } });
    const foreign = await call(c, "sandbox_down", { name: "y" });
    assert.equal(foreign.isError, true);
    assert.match(foreign.text, /sandbox-id/);
    // A label copied from the real Cube onto another one does not pass either.
    fx.cubes.clear();
    fx.addCube({ name: "z", labels: owned("z", "cube_99") });
    const copied = await call(c, "sandbox_down", { name: "z" });
    assert.equal(copied.isError, true);
    assert.match(copied.text, /sandbox-id/);
    assert.ok(!fx.requests.some((q) => q.method !== "GET"), "nothing was changed");
  });

  it("status says so when it was given a spec but has no key", async () => {
    fx.addCube({ name: "x", labels: { sandbox: "x" } });
    const c = await connect({});
    const r = JSON.parse((await call(c, "sandbox_status", { name: "x", spec: { version: 1 } })).text) as { notes: string[] };
    assert.ok(r.notes.some((n) => /no SSH key/.test(n)));
  });
});

describe("config", () => {
  it("reads KROVA_SANDBOX_SECRET_ENV and the SSH key variables", () => {
    const c = loadConfig({ KROVA_API_KEY: "kro_x", KROVA_SANDBOX_SECRET_ENV: " A_TOKEN , B ", KROVA_SSH_KEY_FILE: "/k", KROVA_SSH_KEY_PASSPHRASE: " p " });
    assert.deepEqual(c.sandboxSecretEnv, ["A_TOKEN", "B"]);
    assert.equal(c.sshKeyFile, "/k");
    assert.equal(c.sshKeyPassphrase, " p ");
  });
  it("refuses KROVA_ names and bad names in the allow list", () => {
    assert.throws(() => loadConfig({ KROVA_API_KEY: "kro_x", KROVA_SANDBOX_SECRET_ENV: "OK,KROVA_API_KEY" }), /not allowed/);
    assert.throws(() => loadConfig({ KROVA_API_KEY: "kro_x", KROVA_SANDBOX_SECRET_ENV: "a-b" }), /not allowed/);
  });
});
