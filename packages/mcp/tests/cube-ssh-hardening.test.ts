import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, it } from "node:test";
import type { CubeShell } from "@krovacloud/sdk/ssh";
import { defaultLogRoot, execOnCube } from "../src/cube-ssh.js";
import { runTool, TOOLS, type ToolContext, type ToolDef } from "../src/tools.js";
import { type SshFixture, startSshFixture } from "./helpers/ssh-fixture.js";

let fx: SshFixture;
let logDir: string;
let ctx: ToolContext;

before(async () => {
  fx = await startSshFixture();
  logDir = mkdtempSync(join(tmpdir(), "krova-mcp-hard-logs-"));
  ctx = { defaultSpaceId: fx.spaceId, ssh: { keyFile: fx.keyFile, logDir } };
});
after(async () => {
  await fx.close();
  rmSync(logDir, { recursive: true, force: true });
});

function tool(name: string): ToolDef {
  const t = TOOLS.find((x) => x.name === name);
  assert.ok(t, `tool ${name} should be registered`);
  return t;
}
async function call(name: string, args: Record<string, unknown>, c: ToolContext = ctx) {
  const result = await runTool(tool(name), fx.client, { cubeId: fx.cubeId, ...args }, c);
  const text = result.content[0]?.text ?? "";
  return { isError: result.isError === true, text, json: result.isError ? undefined : JSON.parse(text) };
}

describe("cube_exec concurrency", () => {
  it("refuses a call when the server already runs its limit, and works again after they finish", async () => {
    const limited: ToolContext = { ...ctx, ssh: { ...ctx.ssh, maxConcurrentExec: 2 } };
    const slow = { command: "sleep 1; echo done", timeoutSeconds: 20 };
    const three = await Promise.all([call("cube_exec", slow, limited), call("cube_exec", slow, limited), call("cube_exec", slow, limited)]);
    assert.equal(three.filter((r) => !r.isError).length, 2);
    const refused = three.find((r) => r.isError);
    assert.ok(refused);
    assert.match(refused.text, /too many|at a time/i);
    const again = await call("cube_exec", { command: "echo ok" }, limited);
    assert.equal(again.isError, false, again.text);
  });

  it("has a small default limit (4)", async () => {
    const slow = { command: "sleep 1", timeoutSeconds: 20 };
    const six = await Promise.all(Array.from({ length: 6 }, () => call("cube_exec", slow)));
    assert.equal(six.filter((r) => !r.isError).length, 4);
  });

  it("counts a call that fails to connect, and gives its slot back", async () => {
    const limited: ToolContext = { ...ctx, ssh: { ...ctx.ssh, maxConcurrentExec: 1 } };
    for (let i = 0; i < 3; i++) {
      const bad = await call("cube_exec", { cubeId: "no_such_cube", command: "true" }, limited);
      assert.equal(bad.isError, true);
      assert.doesNotMatch(bad.text, /too many/i, "a failed call must not keep its slot");
    }
  });

  it("covers cube_sync too: a second concurrent sync is refused at the limit", async () => {
    const root = mkdtempSync(join(tmpdir(), "krova-mcp-slot-sync-"));
    try {
      writeFileSync(join(root, "a.txt"), "A");
      const limited: ToolContext = { ...ctx, syncRoot: root, ssh: { ...ctx.ssh, maxConcurrentExec: 1 } };
      const sync = () => call("cube_sync", { localPath: ".", remotePath: join(fx.home, "slot-sync") }, limited);
      const results = await Promise.all([sync(), sync()]);
      assert.equal(results.filter((r) => !r.isError).length, 1);
      const refused = results.find((r) => r.isError);
      assert.ok(refused);
      assert.match(refused.text, /too many|at a time/i);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe("exec logs", () => {
  it("default log directory is private to the user id, not one shared name", () => {
    const uid = process.getuid?.() ?? "win";
    assert.equal(defaultLogRoot(), join(tmpdir(), `krova-mcp-${uid}`));
  });

  it("deletes logs older than a day and keeps only the newest few when a new run starts", async () => {
    const root = mkdtempSync(join(tmpdir(), "krova-mcp-retain-"));
    try {
      const oldAge = Date.now() / 1000 - 3 * 86_400;
      for (let i = 0; i < 5; i++) {
        const d = join(root, `exec-old${i}`);
        mkdirSync(d);
        utimesSync(d, oldAge, oldAge);
      }
      for (let i = 0; i < 25; i++) {
        const d = join(root, `exec-new${String(i).padStart(2, "0")}`);
        mkdirSync(d);
        const t = Date.now() / 1000 - 600 + i; // newer with i
        utimesSync(d, t, t);
      }
      mkdirSync(join(root, "not-ours"));
      await call("cube_exec", { command: "echo hi" }, { ...ctx, ssh: { ...ctx.ssh, logDir: root } });
      const left = readdirSync(root).filter((n) => n.startsWith("exec-"));
      assert.ok(!left.some((n) => n.startsWith("exec-old")), "logs older than a day are gone");
      assert.ok(left.length <= 20, `kept ${left.length}`);
      assert.ok(left.includes("exec-new24"), "the newest are kept");
      assert.ok(!left.includes("exec-new00"), "the oldest of the recent ones go first");
      assert.ok(existsSync(join(root, "not-ours")), "only exec-* folders are touched");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe("a command that outlives its stop", () => {
  it("does not write to a closed log file when data arrives after the call returned", async () => {
    const out = new EventEmitter();
    const err = new EventEmitter();
    const fake = {
      async spawn() {
        return {
          stdout: out,
          stderr: err,
          closeStdin() {},
          kill() {},
          wait: () => new Promise<never>(() => {}),
        };
      },
    } as unknown as CubeShell;
    const result = await execOnCube(fake, { command: "x", timeoutSeconds: 1 }, { logDir, giveUpMs: 100, killGraceMs: 50 });
    assert.equal(result.timedOut, true);
    assert.equal(result.exitCode, null);
    // The server ignored TERM and KILL and kept talking after we gave up.
    assert.doesNotThrow(() => out.emit("data", Buffer.from("late output")));
    assert.doesNotThrow(() => err.emit("data", Buffer.from("late error")));
  });
});

describe("cube_list_files reads a bounded number of entries", () => {
  it("says the total is only a lower bound when it stopped reading", async () => {
    const dir = join(fx.home, "many");
    mkdirSync(dir, { recursive: true });
    for (let i = 0; i < 50; i++) {
      mkdirSync(join(dir, `d${String(i).padStart(2, "0")}`), { recursive: true });
    }
    const limited: ToolContext = { ...ctx, ssh: { ...ctx.ssh, maxListRead: 20 } };
    const r = await call("cube_list_files", { path: dir, maxEntries: 5 }, limited);
    assert.equal(r.isError, false, r.text);
    assert.equal(r.json.entries.length, 5);
    assert.equal(r.json.totalEntries, 20);
    assert.equal(r.json.truncated, true);
    assert.equal(r.json.totalIsLowerBound, true);

    const all = await call("cube_list_files", { path: dir, maxEntries: 100 });
    assert.equal(all.json.entries.length, 50);
    assert.equal(all.json.totalIsLowerBound, false);
  });
});

describe("cube_docker_host", () => {
  it("only accepts an alias that starts with krova-", () => {
    const schema = (tool("cube_docker_host").inputSchema as unknown as Record<string, { safeParse(v: unknown): { success: boolean } }>).alias;
    assert.ok(schema);
    for (const bad of ["web", "a", "prod", "krova-", "-x"]) assert.equal(schema.safeParse(bad).success, false, bad);
    assert.equal(schema.safeParse("krova-web").success, true);
  });

  it("the ssh entry never forwards the agent", async () => {
    const r = await call("cube_docker_host", {});
    assert.match(r.json.sshConfig, /^ {2}ForwardAgent no$/m);
  });
});
