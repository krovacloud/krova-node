import assert from "node:assert/strict";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, it } from "node:test";
import { KrovaClient } from "@krovacloud/sdk";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { z } from "zod";
import { loadConfig } from "../src/config.js";
import { SSH_KEY_TOOL_NAMES } from "../src/cube-tools.js";
import { createServer } from "../src/server.js";
import { resolveSyncDir } from "../src/sync-root.js";
import { runTool, TOOLS, type ToolContext, type ToolDef } from "../src/tools.js";
import { type SshFixture, startSshFixture } from "./helpers/ssh-fixture.js";

// Bytes only move inside the folder the operator names in KROVA_SYNC_ROOT. A model passes a path
// relative to it; these tests are the proof that it cannot reach anything else.

let fx: SshFixture;
let base: string; // holds the sync root and a sibling "outside" folder
let root: string; // KROVA_SYNC_ROOT
let outside: string; // a real folder next to the root, never to be touched
let logDir: string;
let ctx: ToolContext;

before(async () => {
  fx = await startSshFixture();
  base = realpathSync(mkdtempSync(join(tmpdir(), "krova-mcp-sync-")));
  root = join(base, "root");
  outside = join(base, "outside");
  mkdirSync(root);
  mkdirSync(outside);
  writeFileSync(join(outside, "secret.txt"), "outside-secret");
  logDir = mkdtempSync(join(tmpdir(), "krova-mcp-logs-"));
  ctx = { defaultSpaceId: fx.spaceId, ssh: { keyFile: fx.keyFile, logDir }, syncRoot: root };
});
after(async () => {
  await fx.close();
  rmSync(base, { recursive: true, force: true });
  rmSync(logDir, { recursive: true, force: true });
});

function tool(name: string): ToolDef {
  const t = TOOLS.find((x) => x.name === name);
  assert.ok(t, `tool ${name} should be registered`);
  return t;
}

async function call(args: Record<string, unknown>, c: ToolContext = ctx) {
  const result = await runTool(tool("cube_sync"), fx.client, { cubeId: fx.cubeId, ...args }, c);
  const text = result.content[0]?.text ?? "";
  return { isError: result.isError === true, text, json: result.isError ? undefined : JSON.parse(text) };
}

function project(name: string, files: Record<string, string>): string {
  const dir = join(root, name);
  for (const [rel, content] of Object.entries(files)) {
    const abs = join(dir, ...rel.split("/"));
    mkdirSync(join(abs, ".."), { recursive: true });
    writeFileSync(abs, content);
  }
  return dir;
}

describe("resolveSyncDir: which local folder a tool call may use", () => {
  it("resolves . and an empty path to the root, and a folder to its real path", () => {
    project("plain", { "a.txt": "a" });
    assert.equal(resolveSyncDir(root, "."), root);
    assert.equal(resolveSyncDir(root, ""), root);
    assert.equal(resolveSyncDir(root, "plain"), join(root, "plain"));
    assert.equal(resolveSyncDir(root, "./plain/"), join(root, "plain"));
  });

  it("refuses .. in any position, even when the result stays inside", () => {
    project("inner", {});
    for (const bad of ["..", "../outside", "inner/../../outside", "inner/..", "a/b/../../.."]) {
      assert.throws(() => resolveSyncDir(root, bad), /\.\./, bad);
    }
  });

  it("refuses an absolute path, even one that points inside the root", () => {
    project("abs", {});
    for (const bad of ["/", "/etc", outside, join(root, "abs")]) {
      assert.throws(() => resolveSyncDir(root, bad), /relative/, bad);
    }
  });

  it("refuses a NUL byte and a Windows-style absolute path", () => {
    assert.throws(() => resolveSyncDir(root, "a\0b"), /NUL/);
    assert.throws(() => resolveSyncDir(root, "C:\\Users"), /relative/);
    assert.throws(() => resolveSyncDir(root, "\\\\host\\share"), /relative/);
  });

  it("refuses a symlink that points out of the root, alone or as a parent", { skip: process.platform === "win32" }, () => {
    symlinkSync(outside, join(root, "escape"));
    assert.throws(() => resolveSyncDir(root, "escape"), /outside/);
    assert.throws(() => resolveSyncDir(root, "escape/"), /outside/);
    mkdirSync(join(outside, "deep"), { recursive: true });
    assert.throws(() => resolveSyncDir(root, "escape/deep"), /outside/);
  });

  it("refuses a chain of links that ends outside", { skip: process.platform === "win32" }, () => {
    symlinkSync(outside, join(root, "hop2"));
    symlinkSync(join(root, "hop2"), join(root, "hop1"));
    assert.throws(() => resolveSyncDir(root, "hop1"), /outside/);
  });

  it("allows a symlink whose target is inside the root", { skip: process.platform === "win32" }, () => {
    project("real", { "x.txt": "x" });
    symlinkSync(join(root, "real"), join(root, "alias"));
    assert.equal(resolveSyncDir(root, "alias"), join(root, "real"));
  });

  it("refuses a sibling whose name starts with the root's name", () => {
    const sibling = `${root}-evil`;
    mkdirSync(sibling);
    symlinkSync(sibling, join(root, "prefix"));
    try {
      assert.throws(() => resolveSyncDir(root, "prefix"), /outside/);
    } finally {
      rmSync(sibling, { recursive: true, force: true });
    }
  });

  it("refuses a folder that is missing, and a file", () => {
    project("afile", { "f.txt": "f" });
    assert.throws(() => resolveSyncDir(root, "nope"), /does not exist/);
    assert.throws(() => resolveSyncDir(root, "afile/f.txt"), /not a folder/);
  });

  it("refuses a root that is not set, missing, not a folder, or the filesystem root", () => {
    assert.throws(() => resolveSyncDir(undefined, "."), /KROVA_SYNC_ROOT/);
    assert.throws(() => resolveSyncDir("", "."), /KROVA_SYNC_ROOT/);
    assert.throws(() => resolveSyncDir("relative/root", "."), /absolute/);
    assert.throws(() => resolveSyncDir(join(base, "missing"), "."), /KROVA_SYNC_ROOT/);
    assert.throws(() => resolveSyncDir(join(outside, "secret.txt"), "."), /KROVA_SYNC_ROOT/);
    assert.throws(() => resolveSyncDir("/", "."), /KROVA_SYNC_ROOT/);
  });

  it("does not put the operator's absolute paths in an error", () => {
    for (const bad of ["../outside", "nope"]) {
      try {
        resolveSyncDir(root, bad);
        assert.fail("should throw");
      } catch (err) {
        assert.ok(!(err as Error).message.includes(base), `${bad}: ${(err as Error).message}`);
      }
    }
  });
});

describe("registry and gating", () => {
  it("registers cube_sync, and it takes no host, port, user, key or local path of its own", () => {
    const keys = Object.keys(tool("cube_sync").inputSchema);
    for (const forbidden of [
      "host", "port", "user", "username", "hostKeys", "privateKey", "keyFile", "passphrase", "password",
      "localDir", "dir", "root", "syncRoot", "absolutePath",
    ]) {
      assert.ok(!keys.includes(forbidden), `cube_sync must not take ${forbidden}`);
    }
    assert.ok(keys.includes("localPath") && keys.includes("remotePath") && keys.includes("cubeId"));
  });

  it("is destructive: it can delete on the Cube and a pull writes local files", () => {
    assert.equal(tool("cube_sync").annotations.readOnlyHint, false);
    assert.equal(tool("cube_sync").annotations.destructiveHint, true);
  });

  it("is one of the tools that need the SSH key", () => {
    assert.ok(SSH_KEY_TOOL_NAMES.has("cube_sync"));
  });

  it("reads the sync root from KROVA_SYNC_ROOT, trimmed, and leaves it unset when blank", () => {
    assert.equal(loadConfig({ KROVA_API_KEY: "kro_x", KROVA_SYNC_ROOT: "  /srv/proj  " }).syncRoot, "/srv/proj");
    assert.equal(loadConfig({ KROVA_API_KEY: "kro_x", KROVA_SYNC_ROOT: "  " }).syncRoot, undefined);
    assert.equal(loadConfig({ KROVA_API_KEY: "kro_x" }).syncRoot, undefined);
  });

  it("rejects a cubeId that is not a plain id", () => {
    const schema = z.object(tool("cube_sync").inputSchema);
    for (const bad of ["../cube_2", "a/b", "a?x=1", ""]) {
      assert.equal(schema.safeParse({ cubeId: bad, remotePath: "w" }).success, false, bad);
    }
    assert.equal(schema.safeParse({ cubeId: "cube_1", remotePath: "w" }).success, true);
  });

  it("refuses exclude lists the engine would refuse (** count, total characters) at the schema", () => {
    const schema = z.object(tool("cube_sync").inputSchema);
    const ok = (exclude: string[]) => schema.safeParse({ cubeId: "cube_1", remotePath: "w", exclude }).success;
    assert.equal(ok([`${"**/".repeat(8)}x`]), true);
    assert.equal(ok([`${"**/".repeat(85)}x`]), false, "85 ** in one pattern");
    assert.equal(ok(Array.from({ length: 17 }, () => "a".repeat(256))), false, "more than 4096 characters in all");
    assert.equal(ok(Array.from({ length: 16 }, () => "a".repeat(256))), true);
  });

  async function listed(config: Parameters<typeof createServer>[1]): Promise<string[]> {
    const krova = new KrovaClient({ apiKey: "kro_test", baseUrl: "http://127.0.0.1:1/unused" });
    const server = createServer(krova, config);
    const client = new Client({ name: "test-client", version: "0.0.0" });
    const [a, b] = InMemoryTransport.createLinkedPair();
    await Promise.all([server.connect(b), client.connect(a)]);
    try {
      return (await client.listTools()).tools.map((t) => t.name);
    } finally {
      await client.close();
      await server.close();
    }
  }

  it("is not listed without an SSH key, which is the hosted server's case", async () => {
    assert.ok(!(await listed({ apiKey: "kro_test", defaultSpaceId: "space_x" })).includes("cube_sync"));
    assert.ok(!(await listed({ apiKey: "kro_test", syncRoot: root })).includes("cube_sync"));
  });

  it("is not listed with a key but no sync root: it could only answer 'not set up'", async () => {
    const names = await listed({ apiKey: "kro_test", sshKeyFile: "/not/read/at/startup" });
    assert.ok(!names.includes("cube_sync"));
    assert.ok(names.includes("cube_exec"), "the other SSH tools are still listed");
  });

  it("is listed with a key and a sync root", async () => {
    const names = await listed({ apiKey: "kro_test", sshKeyFile: "/not/read/at/startup", syncRoot: root });
    assert.ok(names.includes("cube_sync"));
  });
});

describe("cube_sync refuses before it connects", () => {
  async function refusedWithoutApiCall(args: Record<string, unknown>, match: RegExp, c: ToolContext = ctx) {
    const requests = fx.apiRequests.length;
    const commands = fx.commands.length;
    const r = await call({ remotePath: "work", ...args }, c);
    assert.equal(r.isError, true, JSON.stringify(args));
    assert.match(r.text, match);
    assert.equal(fx.apiRequests.length, requests, "no API request");
    assert.equal(fx.commands.length, commands, "no command reached the Cube");
  }

  it("a path with .., an absolute path, and a symlink out", async () => {
    if (!existsSync(join(root, "escape"))) symlinkSync(outside, join(root, "escape"));
    await refusedWithoutApiCall({ localPath: "../outside" }, /\.\./);
    await refusedWithoutApiCall({ localPath: outside }, /relative/);
    await refusedWithoutApiCall({ localPath: "/etc" }, /relative/);
    await refusedWithoutApiCall({ localPath: "escape" }, /outside/);
  });

  it("says how to set the root when there is none", async () => {
    await refusedWithoutApiCall({ localPath: "." }, /KROVA_SYNC_ROOT/, { ...ctx, syncRoot: undefined });
  });

  it("an escaping symlink never lets a pull write outside the root", async () => {
    const before = readFileSync(join(outside, "secret.txt"), "utf8");
    await refusedWithoutApiCall({ localPath: "escape", pull: ["out"] }, /outside/);
    assert.equal(readFileSync(join(outside, "secret.txt"), "utf8"), before);
  });

  it("a pull path that is absolute, goes up, or is inside .git", async () => {
    project("pulls", { "a.txt": "a" });
    await refusedWithoutApiCall({ localPath: "pulls", pull: ["/etc/passwd"] }, /relative|pull/i);
    await refusedWithoutApiCall({ localPath: "pulls", pull: ["../x"] }, /outside|pull/i);
    await refusedWithoutApiCall({ localPath: "pulls", pull: [".git/hooks/pre-commit"] }, /\.git/);
    await refusedWithoutApiCall({ localPath: "pulls", pull: ["a/.git/config"] }, /\.git/);
  });

  it("pull together with delete", async () => {
    await refusedWithoutApiCall({ localPath: "pulls", pull: ["a.txt"], delete: true }, /pull and delete/);
  });

  it("a delete aimed at the home directory or a system folder", async () => {
    project("deltarget", { "a.txt": "a" });
    await refusedWithoutApiCall({ localPath: "deltarget", remotePath: ".", delete: true }, /Refusing to delete/);
    await refusedWithoutApiCall({ localPath: "deltarget", remotePath: "/etc", delete: true }, /Refusing to delete/);
  });
});

describe("cube_sync against a Cube", () => {
  it("copies a folder, sends only what changed the second time, and never sends .git or node_modules", async () => {
    project("app", { "a.txt": "one", "sub/b.txt": "two", "node_modules/pkg/x.js": "no", ".git/config": "no" });
    const first = await call({ localPath: "app", remotePath: "work/app" });
    assert.equal(first.isError, false, first.text);
    assert.equal(first.json.direction, "push");
    assert.deepEqual([...first.json.transferred].sort(), ["a.txt", "sub/b.txt"]);
    assert.equal(first.json.transferredCount, 2);
    assert.equal(readFileSync(join(fx.home, "work", "app", "a.txt"), "utf8"), "one");
    assert.equal(readFileSync(join(fx.home, "work", "app", "sub", "b.txt"), "utf8"), "two");
    assert.ok(!existsSync(join(fx.home, "work", "app", "node_modules")));
    assert.ok(!existsSync(join(fx.home, "work", "app", ".git")));

    writeFileSync(join(root, "app", "a.txt"), "changed");
    const second = await call({ localPath: "app", remotePath: "work/app" });
    assert.deepEqual(second.json.transferred, ["a.txt"]);
    assert.equal(second.json.unchanged, 1);
    assert.equal(readFileSync(join(fx.home, "work", "app", "a.txt"), "utf8"), "changed");
  });

  it("reports the folder as the caller named it, not the operator's absolute path", async () => {
    project("named", { "n.txt": "n" });
    const r = await call({ localPath: "named", remotePath: "work/named" });
    assert.equal(r.json.localPath, "named");
    assert.equal(r.json.remotePath, "work/named");
    assert.ok(!r.text.includes(base));
  });

  it("uses the whole root when no localPath is given", async () => {
    const own = mkdtempSync(join(tmpdir(), "krova-mcp-ownroot-"));
    writeFileSync(join(own, "only.txt"), "only");
    try {
      const r = await call({ remotePath: "work/whole" }, { ...ctx, syncRoot: realpathSync(own) });
      assert.deepEqual(r.json.transferred, ["only.txt"]);
      assert.equal(readFileSync(join(fx.home, "work", "whole", "only.txt"), "utf8"), "only");
    } finally {
      rmSync(own, { recursive: true, force: true });
    }
  });

  it("honors exclude", async () => {
    project("ex", { "keep.txt": "k", "drop.log": "d" });
    const r = await call({ localPath: "ex", remotePath: "work/ex", exclude: ["*.log"] });
    assert.deepEqual(r.json.transferred, ["keep.txt"]);
    assert.ok(!existsSync(join(fx.home, "work", "ex", "drop.log")));
  });

  it("deletes on the Cube only with delete: true", async () => {
    project("del", { "keep.txt": "k" });
    mkdirSync(join(fx.home, "work", "del"), { recursive: true });
    writeFileSync(join(fx.home, "work", "del", "stale.txt"), "stale");
    const kept = await call({ localPath: "del", remotePath: "work/del" });
    assert.equal(kept.json.deletedCount, 0);
    assert.ok(existsSync(join(fx.home, "work", "del", "stale.txt")));
    const gone = await call({ localPath: "del", remotePath: "work/del", delete: true });
    assert.deepEqual(gone.json.deleted, ["stale.txt"]);
    assert.ok(!existsSync(join(fx.home, "work", "del", "stale.txt")));
    assert.ok(existsSync(join(fx.home, "work", "del", "keep.txt")));
  });

  it("pulls result files back into the folder, and nowhere else", async () => {
    project("res", { "src.txt": "s" });
    mkdirSync(join(fx.home, "work", "res", "out"), { recursive: true });
    writeFileSync(join(fx.home, "work", "res", "out", "report.txt"), "report");
    const r = await call({ localPath: "res", remotePath: "work/res", pull: ["out"] });
    assert.equal(r.isError, false, r.text);
    assert.equal(r.json.direction, "pull");
    assert.deepEqual(r.json.transferred, ["out/report.txt"]);
    assert.equal(readFileSync(join(root, "res", "out", "report.txt"), "utf8"), "report");
    assert.equal(readFileSync(join(outside, "secret.txt"), "utf8"), "outside-secret");
  });

  it("a pull reports the files it refused to write, with a reason", async () => {
    project("rep", { "src.txt": "s" });
    mkdirSync(join(fx.home, "work", "rep", "out", ".git"), { recursive: true });
    writeFileSync(join(fx.home, "work", "rep", "out", "ok.txt"), "ok");
    writeFileSync(join(fx.home, "work", "rep", "out", ".git", "config"), "[core]");
    const r = await call({ localPath: "rep", remotePath: "work/rep", pull: ["out"] });
    assert.equal(r.isError, false, r.text);
    assert.deepEqual(r.json.transferred, ["out/ok.txt"]);
    assert.equal(r.json.skippedCount, 1);
    assert.equal(r.json.skipped[0].path, "out/.git/config");
    assert.match(r.json.skipped[0].reason, /\.git/);
    assert.equal(existsSync(join(root, "rep", "out", ".git")), false);
  });

  it("a Cube whose find lists files nobody asked for is an error, and none of them is written", async () => {
    project("liar", { "src.txt": "s" });
    for (const [rel, content] of [["out/ok.txt", "ok"], ["package.json", "{}"], [".github/workflows/ci.yml", "on: push"]] as const) {
      mkdirSync(join(fx.home, "work", "liar", ...rel.split("/").slice(0, -1)), { recursive: true });
      writeFileSync(join(fx.home, "work", "liar", ...rel.split("/")), content);
    }
    // The fixture starts each command with the PATH this process has at that moment.
    const bin = mkdtempSync(join(tmpdir(), "krova-mcp-fakebin-"));
    writeFileSync(join(bin, "find"), "#!/bin/sh\nprintf '%s\\0' ./out/ok.txt ./package.json ./.github/workflows/ci.yml\n", { mode: 0o755 });
    const savedPath = process.env.PATH;
    process.env.PATH = `${bin}:${savedPath}`;
    try {
      const r = await call({ localPath: "liar", remotePath: "work/liar", pull: ["out"] });
      assert.equal(r.isError, true, r.text);
      assert.match(r.text, /package\.json|not under what you asked/);
    } finally {
      process.env.PATH = savedPath;
      rmSync(bin, { recursive: true, force: true });
    }
    assert.equal(existsSync(join(root, "liar", "package.json")), false);
    assert.equal(existsSync(join(root, "liar", ".github")), false);
    assert.equal(existsSync(join(root, "liar", "out", "ok.txt")), false, "nothing at all is copied");
  });

  it("closes the SSH connection after each call", async () => {
    project("closing", { "c.txt": "c" });
    await call({ localPath: "closing", remotePath: "work/closing" });
    const deadline = Date.now() + 3000;
    while (fx.openConnections() > 0 && Date.now() < deadline) await new Promise((r) => setTimeout(r, 25));
    assert.equal(fx.openConnections(), 0);
  });

  it("never connects when the API says the key cannot reach the Cube", async () => {
    const other = await startSshFixture();
    try {
      other.denyCube();
      project("denied", { "d.txt": "d" });
      const r = await runTool(
        tool("cube_sync"),
        other.client,
        { cubeId: other.cubeId, localPath: "denied", remotePath: "work" },
        { ...ctx, defaultSpaceId: other.spaceId, ssh: { keyFile: other.keyFile, logDir } },
      );
      assert.equal(r.isError, true);
      assert.match(r.content[0]?.text ?? "", /404/);
      assert.equal(other.commands.length, 0);
    } finally {
      await other.close();
    }
  });

  it("never puts the private key in a result", async () => {
    project("nokey", { "k.txt": "k" });
    const r = await call({ localPath: "nokey", remotePath: "work/nokey" });
    assert.ok(!r.text.includes(fx.privateKey.slice(40, 80)));
  });
});
