import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, it } from "node:test";
import { z } from "zod";
import { runTool, TOOLS, type ToolContext, type ToolDef } from "../src/tools.js";
import { type SshFixture, startSshFixture } from "./helpers/ssh-fixture.js";

const NEW_TOOLS = [
  "cube_exec",
  "cube_read_file",
  "cube_write_file",
  "cube_list_files",
  "cube_remove_file",
  "cube_docker_host",
];

let fx: SshFixture;
let logDir: string;
let ctx: ToolContext;

before(async () => {
  fx = await startSshFixture();
  logDir = mkdtempSync(join(tmpdir(), "krova-mcp-logs-"));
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
  const result = await runTool(tool(name), fx.client, args, c);
  const text = result.content[0]?.text ?? "";
  return { isError: result.isError === true, text, json: result.isError ? undefined : JSON.parse(text) };
}

const withCube = (args: Record<string, unknown>) => ({ cubeId: fx.cubeId, ...args });

describe("registry", () => {
  it("registers the six Cube SSH tools and nothing that picks a host", () => {
    const names = TOOLS.map((t) => t.name);
    for (const n of NEW_TOOLS) assert.ok(names.includes(n), `${n} is registered`);
    assert.equal(new Set(names).size, names.length, "tool names are unique");
    for (const n of NEW_TOOLS) {
      const keys = Object.keys(tool(n).inputSchema);
      for (const forbidden of ["host", "port", "user", "username", "hostKeys", "privateKey", "keyFile", "passphrase", "password"]) {
        assert.ok(!keys.includes(forbidden), `${n} must not take ${forbidden}`);
      }
    }
  });

  it("annotates: read and list are read-only, exec, write and remove are destructive", () => {
    for (const n of ["cube_read_file", "cube_list_files", "cube_docker_host"]) {
      assert.equal(tool(n).annotations.readOnlyHint, true, n);
    }
    for (const n of ["cube_exec", "cube_write_file", "cube_remove_file"]) {
      assert.equal(tool(n).annotations.readOnlyHint, false, n);
      assert.equal(tool(n).annotations.destructiveHint, true, n);
    }
  });

  it("rejects a cubeId that is not a plain id, so it cannot change the API path", () => {
    const schema = z.object(tool("cube_exec").inputSchema);
    for (const bad of ["../cube_2", "a/b", "a?x=1", "a b", ""]) {
      assert.equal(schema.safeParse({ cubeId: bad, command: "true" }).success, false, bad);
    }
    assert.equal(schema.safeParse({ cubeId: "cube_1", command: "true" }).success, true);
  });
});

describe("setup errors", () => {
  it("says how to set up SSH when no key is configured, and does not call the API", async () => {
    const before = fx.apiRequests.length;
    const r = await call("cube_exec", withCube({ command: "true" }), { defaultSpaceId: fx.spaceId });
    assert.equal(r.isError, true);
    assert.match(r.text, /KROVA_SSH_KEY_FILE/);
    assert.equal(fx.apiRequests.length, before);
  });

  it("refuses a key file other users can read", { skip: process.platform === "win32" }, async () => {
    const dir = mkdtempSync(join(tmpdir(), "krova-mcp-badkey-"));
    const loose = join(dir, "key");
    writeFileSync(loose, fx.privateKey);
    chmodSync(loose, 0o644);
    try {
      const r = await call("cube_exec", withCube({ command: "true" }), { defaultSpaceId: fx.spaceId, ssh: { keyFile: loose, logDir } });
      assert.equal(r.isError, true);
      assert.match(r.text, /chmod 600/);
      assert.ok(!r.text.includes(fx.privateKey.slice(40, 80)), "never echoes key text");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("reports a missing key file without printing its path", async () => {
    const r = await call("cube_exec", withCube({ command: "true" }), { defaultSpaceId: fx.spaceId, ssh: { keyFile: "/nonexistent/secret-dir/key", logDir } });
    assert.equal(r.isError, true);
    assert.doesNotMatch(r.text, /secret-dir/);
  });
});

describe("reaching a Cube", () => {
  it("never connects when the API says the key cannot reach the Cube", async () => {
    const other = await startSshFixture();
    try {
      other.denyCube();
      const before = other.commands.length;
      const r = await runTool(tool("cube_exec"), other.client, withCube({ command: "echo hi" }), { defaultSpaceId: other.spaceId, ssh: { keyFile: other.keyFile, logDir } });
      assert.equal(r.isError, true);
      assert.match(r.content[0]?.text ?? "", /404/);
      assert.equal(other.commands.length, before, "no command reached the server");
    } finally {
      await other.close();
    }
  });

  it("refuses a Cube whose host key is not the one the API pinned, and runs nothing", async () => {
    const other = await startSshFixture();
    try {
      other.setApiInfo({ hostKeys: [{ type: "ssh-ed25519", key: "AAAAC3NzaC1lZDI1NTE5AAAAIAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA" }] });
      const r = await runTool(tool("cube_exec"), other.client, withCube({ command: "echo hi" }), { defaultSpaceId: other.spaceId, ssh: { keyFile: other.keyFile, logDir } });
      assert.equal(r.isError, true);
      assert.match(r.content[0]?.text ?? "", /host key mismatch/i);
      assert.equal(other.commands.length, 0);
    } finally {
      await other.close();
    }
  });

  it("refuses a Cube with no pinned host keys", async () => {
    const other = await startSshFixture();
    try {
      other.setApiInfo({ hostKeys: [] });
      const r = await runTool(tool("cube_exec"), other.client, withCube({ command: "echo hi" }), { defaultSpaceId: other.spaceId, ssh: { keyFile: other.keyFile, logDir } });
      assert.equal(r.isError, true);
      assert.equal(other.commands.length, 0);
    } finally {
      await other.close();
    }
  });
});

describe("cube_exec", () => {
  it("runs a command line and returns stdout, stderr and the exit code", async () => {
    const r = await call("cube_exec", withCube({ command: "echo out; echo err >&2; exit 3" }));
    assert.equal(r.isError, false);
    assert.equal(r.json.exitCode, 3);
    assert.equal(r.json.stdout, "out\n");
    assert.equal(r.json.stderr, "err\n");
    assert.equal(r.json.timedOut, false);
    assert.equal(r.json.truncated, false);
    assert.equal(r.json.logDir, undefined);
  });

  it("closes the SSH connection after each call, on success and on failure", async () => {
    await call("cube_exec", withCube({ command: "echo 1" }));
    await call("cube_exec", withCube({ command: "sleep 30", timeoutSeconds: 1 }));
    await call("cube_read_file", withCube({ path: join(fx.home, "does-not-exist") }));
    // The server sees the close a moment after the client sends it.
    for (let i = 0; i < 50 && fx.openConnections() > 0; i++) await new Promise((r) => setTimeout(r, 20));
    assert.equal(fx.openConnections(), 0);
  });

  it("quotes cwd: a cwd with shell syntax is a directory name, never code", async () => {
    const marker = join(fx.home, "pwned");
    const r = await call("cube_exec", withCube({ command: "true", cwd: `/tmp; touch ${marker}` }));
    assert.equal(r.isError, false);
    assert.notEqual(r.json.exitCode, 0, "cd into a directory that does not exist fails");
    assert.equal(existsSync(marker), false);
  });

  it("applies cwd", async () => {
    mkdirSync(join(fx.home, "work dir"), { recursive: true });
    const r = await call("cube_exec", withCube({ command: "pwd", cwd: join(fx.home, "work dir") }));
    assert.match(r.json.stdout, /work dir\n$/);
  });

  it("passes env values literally, even with $(...) and quotes", async () => {
    const marker = join(fx.home, "env-pwned");
    const r = await call("cube_exec", withCube({ command: 'printf %s "$NOTE"', env: { NOTE: `$(touch ${marker}) 'q' "d" \`id\`` } }));
    assert.equal(r.json.stdout, `$(touch ${marker}) 'q' "d" \`id\``);
    assert.equal(existsSync(marker), false);
  });

  it("rejects an env name that is not a shell variable name", async () => {
    const r = await call("cube_exec", withCube({ command: "true", env: { "A; touch x": "1" } }));
    assert.equal(r.isError, true);
    assert.match(r.text, /environment variable name/i);
  });

  it("runs argv as exact arguments: metacharacters are data", async () => {
    const marker = join(fx.home, "argv-pwned");
    const r = await call("cube_exec", withCube({ argv: ["printf", "%s|", "a;touch " + marker, "$(id)", "x y"] }));
    assert.equal(r.json.stdout, `a;touch ${marker}|$(id)|x y|`);
    assert.equal(existsSync(marker), false);
  });

  it("needs exactly one of command and argv", async () => {
    assert.equal((await call("cube_exec", withCube({}))).isError, true);
    assert.equal((await call("cube_exec", withCube({ command: "true", argv: ["true"] }))).isError, true);
  });

  it("caps output, keeps the head and the tail, and writes the full output to a private log", async () => {
    const small: ToolContext = { defaultSpaceId: fx.spaceId, ssh: { keyFile: fx.keyFile, logDir, maxOutputBytes: 1000 } };
    const r = await call("cube_exec", withCube({ command: "i=0; while [ $i -lt 3000 ]; do echo line-$i; i=$((i+1)); done" }), small);
    assert.equal(r.isError, false);
    assert.equal(r.json.truncated, true);
    assert.ok(Buffer.byteLength(r.json.stdout) < 1200, "stdout is capped");
    assert.match(r.json.stdout, /^line-0\n/);
    assert.match(r.json.stdout, /line-2999\n$/);
    assert.match(r.json.stdout, /omitted/);
    const dir = r.json.logDir as string;
    assert.ok(dir.startsWith(logDir), "logs go under the configured log directory");
    const full = readFileSync(join(dir, "stdout.log"), "utf8");
    assert.equal(full.split("\n").length - 1, 3000);
    if (process.platform !== "win32") {
      assert.equal(statSync(join(dir, "stdout.log")).mode & 0o077, 0, "log file is private");
      assert.equal(statSync(dir).mode & 0o077, 0, "log directory is private");
    }
  });

  it("refuses a log directory that other users can write to, and runs nothing", { skip: process.platform === "win32" }, async () => {
    // On a shared /tmp another user could create the directory first and swap what is in it.
    const loose = mkdtempSync(join(tmpdir(), "krova-mcp-loose-"));
    chmodSync(loose, 0o777);
    const before = fx.commands.length;
    try {
      const r = await call("cube_exec", withCube({ command: "echo hi" }), { defaultSpaceId: fx.spaceId, ssh: { keyFile: fx.keyFile, logDir: loose } });
      assert.equal(r.isError, true);
      assert.match(r.text, /log directory/i);
      assert.equal(fx.commands.length, before, "nothing ran");
    } finally {
      rmSync(loose, { recursive: true, force: true });
    }
  });

  it("keeps no log when nothing was cut", async () => {
    const before = readdirSync(logDir).length;
    await call("cube_exec", withCube({ command: "echo small" }));
    assert.equal(readdirSync(logDir).length, before);
  });

  it("stops a command that writes more than the log limit", async () => {
    const tight: ToolContext = { defaultSpaceId: fx.spaceId, ssh: { keyFile: fx.keyFile, logDir, maxOutputBytes: 100, maxLogBytes: 50_000 } };
    const r = await call("cube_exec", withCube({ command: "yes", timeoutSeconds: 60 }), tight);
    assert.equal(r.isError, false);
    assert.equal(r.json.outputLimitExceeded, true);
    assert.equal(r.json.timedOut, false);
    const size = statSync(join(r.json.logDir, "stdout.log")).size;
    assert.ok(size <= 50_000 + 65_536, `log stayed near its limit, was ${size}`);
  });

  it("stops a command at the timeout", async () => {
    const started = Date.now();
    const r = await call("cube_exec", withCube({ command: "sleep 30; echo late", timeoutSeconds: 1 }));
    assert.equal(r.isError, false);
    assert.equal(r.json.timedOut, true);
    assert.ok(Date.now() - started < 15_000, "returned long before the command would have");
    assert.doesNotMatch(r.json.stdout, /late/);
  });

  it("bounds the arguments: timeout range, env count, command size", () => {
    const schema = z.object(tool("cube_exec").inputSchema);
    assert.equal(schema.safeParse({ cubeId: "c", command: "true", timeoutSeconds: 0 }).success, false);
    assert.equal(schema.safeParse({ cubeId: "c", command: "true", timeoutSeconds: 3601 }).success, false);
    assert.equal(schema.safeParse({ cubeId: "c", command: "x".repeat(200_000) }).success, false);
    // The whole argv is capped like a command, not only each argument.
    assert.equal(schema.safeParse({ cubeId: "c", argv: ["x".repeat(100_000), "y".repeat(100_000)] }).success, false);
    assert.equal(schema.safeParse({ cubeId: "c", argv: ["echo", "hi"] }).success, true);
    const env = Object.fromEntries(Array.from({ length: 65 }, (_, i) => [`V${i}`, "1"]));
    assert.equal(schema.safeParse({ cubeId: "c", command: "true", env }).success, false);
  });

  it("never puts the private key in a result, even when the command prints its own environment", async () => {
    const r = await call("cube_exec", withCube({ command: "env; echo done" }));
    assert.ok(!r.text.includes(fx.privateKey.slice(40, 80)));
  });
});

describe("file tools", () => {
  it("writes a file, creating parents, and reads it back", async () => {
    const path = join(fx.home, "proj", "deep", "note.txt");
    const w = await call("cube_write_file", withCube({ path, content: "héllo\nworld\n" }));
    assert.equal(w.isError, false);
    assert.equal(w.json.bytesWritten, Buffer.byteLength("héllo\nworld\n"));
    assert.equal(readFileSync(path, "utf8"), "héllo\nworld\n");
    const r = await call("cube_read_file", withCube({ path }));
    assert.equal(r.json.content, "héllo\nworld\n");
    assert.equal(r.json.sizeBytes, Buffer.byteLength("héllo\nworld\n"));
    assert.equal(r.json.truncated, false);
    assert.equal(r.json.binary, false);
  });

  it("does not create parents when asked not to", async () => {
    const path = join(fx.home, "no-parent", "x.txt");
    const w = await call("cube_write_file", withCube({ path, content: "x", createParents: false }));
    assert.equal(w.isError, true);
    assert.equal(existsSync(join(fx.home, "no-parent")), false);
  });

  it("treats a path with shell syntax as a file name when it makes parents", async () => {
    const marker = join(fx.home, "path-pwned");
    const path = join(fx.home, `d; touch ${marker}`, "f.txt");
    const w = await call("cube_write_file", withCube({ path, content: "x" }));
    assert.equal(w.isError, false);
    assert.equal(existsSync(marker), false);
    assert.equal(readFileSync(path, "utf8"), "x");
  });

  it("caps what a read returns and says so", async () => {
    const path = join(fx.home, "big.txt");
    writeFileSync(path, "a".repeat(5000));
    const r = await call("cube_read_file", withCube({ path, maxBytes: 1024 }));
    assert.equal(r.json.truncated, true);
    assert.equal(r.json.content.length, 1024);
    assert.equal(r.json.sizeBytes, 5000);
  });

  it("does not return the bytes of a binary file", async () => {
    const path = join(fx.home, "bin.dat");
    writeFileSync(path, Buffer.from([1, 2, 0, 3]));
    const r = await call("cube_read_file", withCube({ path }));
    assert.equal(r.json.binary, true);
    assert.equal(r.json.content, undefined);
  });

  it("refuses to read a directory", async () => {
    const r = await call("cube_read_file", withCube({ path: fx.home }));
    assert.equal(r.isError, true);
    assert.match(r.text, /directory/i);
  });

  it("limits the size of a write", () => {
    const schema = z.object(tool("cube_write_file").inputSchema);
    assert.equal(schema.safeParse({ cubeId: "c", path: "/a", content: "x".repeat(1_048_577) }).success, false);
    assert.equal(schema.safeParse({ cubeId: "c", path: "", content: "x" }).success, false);
  });

  it("lists a directory, sorted, with kinds", async () => {
    const dir = join(fx.home, "listing");
    mkdirSync(join(dir, "sub"), { recursive: true });
    writeFileSync(join(dir, "b.txt"), "bb");
    writeFileSync(join(dir, "a.txt"), "a");
    symlinkSync("a.txt", join(dir, "ln"));
    const r = await call("cube_list_files", withCube({ path: dir }));
    assert.deepEqual(r.json.entries.map((e: { name: string; kind: string }) => [e.name, e.kind]), [["a.txt", "file"], ["b.txt", "file"], ["ln", "symlink"], ["sub", "directory"]]);
    assert.equal(r.json.truncated, false);
  });

  it("lists the login directory when no path is given", async () => {
    writeFileSync(join(fx.home, "in-home.txt"), "x");
    const r = await call("cube_list_files", withCube({}));
    assert.ok(r.json.entries.some((e: { name: string }) => e.name === "in-home.txt"));
  });

  it("caps a listing at maxEntries and says so", async () => {
    const dir = join(fx.home, "many");
    mkdirSync(dir, { recursive: true });
    for (let i = 0; i < 30; i++) writeFileSync(join(dir, `f${String(i).padStart(2, "0")}`), "");
    const r = await call("cube_list_files", withCube({ path: dir, maxEntries: 10 }));
    assert.equal(r.json.entries.length, 10);
    assert.equal(r.json.truncated, true);
    assert.equal(r.json.totalEntries, 30);
  });

  it("removes a file, but never a directory", async () => {
    const file = join(fx.home, "rm-me.txt");
    writeFileSync(file, "x");
    assert.equal((await call("cube_remove_file", withCube({ path: file }))).isError, false);
    assert.equal(existsSync(file), false);
    const dir = join(fx.home, "keep-dir");
    mkdirSync(dir);
    const r = await call("cube_remove_file", withCube({ path: dir }));
    assert.equal(r.isError, true);
    assert.match(r.text, /directory/i);
    assert.equal(existsSync(dir), true);
  });

  it("only ever touches the Cube: a path is never a local path", async () => {
    // This test process runs on the same machine as the fixture, so the Cube's filesystem and
    // the local one are the same here; what it shows is that the tools address files through
    // SFTP on the connection (the fixture serves relative paths from its own home), not by
    // opening the path themselves.
    const r = await call("cube_write_file", withCube({ path: "relative.txt", content: "r" }));
    assert.equal(r.isError, false);
    assert.equal(readFileSync(join(fx.home, "relative.txt"), "utf8"), "r");
    assert.equal(existsSync(join(process.cwd(), "relative.txt")), false);
  });
});

describe("cube_docker_host", () => {
  it("returns the url, env line, ssh config and pinned known_hosts, and writes nothing", async () => {
    const r = await call("cube_docker_host", withCube({}));
    assert.equal(r.isError, false);
    assert.equal(r.json.url, "ssh://krova-cube-1");
    assert.equal(r.json.env, "DOCKER_HOST=ssh://krova-cube-1");
    assert.match(r.json.sshConfig, /^Host krova-cube-1\n {2}HostName 127\.0\.0\.1\n/);
    assert.match(r.json.sshConfig, /StrictHostKeyChecking yes/);
    assert.match(r.json.knownHosts, /^\[127\.0\.0\.1\]:\d+ ssh-ed25519 \S+\n$/);
    assert.doesNotMatch(r.json.sshConfig, /IdentityFile/);
    assert.match(r.json.instructions, /Include/);
  });

  it("puts the identity file in the config only when the caller names one", async () => {
    const r = await call("cube_docker_host", withCube({ identityFile: "/home/u/.ssh/id_ed25519" }));
    assert.match(r.json.sshConfig, /IdentityFile "\/home\/u\/\.ssh\/id_ed25519"/);
  });

  it("refuses a host from the API that would add config lines", async () => {
    const other = await startSshFixture();
    try {
      other.setApiInfo({ host: "a.example\n  ProxyCommand touch x" });
      const r = await runTool(tool("cube_docker_host"), other.client, withCube({}), { defaultSpaceId: other.spaceId });
      assert.equal(r.isError, true);
    } finally {
      await other.close();
    }
  });

  it("needs no SSH key: it only reads the Cube's SSH info", async () => {
    const r = await call("cube_docker_host", withCube({}), { defaultSpaceId: fx.spaceId });
    assert.equal(r.isError, false);
  });
});
