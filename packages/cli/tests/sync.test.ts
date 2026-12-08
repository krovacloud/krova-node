import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { after, before, test } from "node:test";

import { syncDirectory } from "@krovacloud/sdk/ssh";

import { defaultRemotePath, parseSyncTarget } from "../src/commands/sync.js";
import { rshCommand, rsyncHost, shQuote, sshSyncTransport } from "../src/lib/sync-transport.js";
import { type OpenSsh, startOpenSsh } from "./helpers/openssh.js";

// -- unit ---------------------------------------------------------------------

test("parseSyncTarget: <cube> and <cube>:<path>", () => {
  assert.deepEqual(parseSyncTarget("db"), { cube: "db", path: undefined });
  assert.deepEqual(parseSyncTarget("db:"), { cube: "db", path: undefined });
  assert.deepEqual(parseSyncTarget("db:/srv/app"), { cube: "db", path: "/srv/app" });
  assert.deepEqual(parseSyncTarget("db:work/x"), { cube: "db", path: "work/x" });
});

test("parseSyncTarget: an empty cube name is refused", () => {
  assert.throws(() => parseSyncTarget(""), /cube/i);
  assert.throws(() => parseSyncTarget(":/srv"), /cube/i);
});

test("shQuote and rshCommand: pinned host keys, port and identity reach rsync's -e; odd paths are quoted", () => {
  assert.equal(shQuote("it's"), "'it'\\''s'");
  const cmd = rshCommand("ssh", {
    info: { host: "cube.example.test", port: 2222, user: "ubuntu", hostKeys: [] },
    knownHosts: "/cfg dir/known_hosts",
    identity: "/k/id",
  });
  assert.equal(
    cmd,
    "ssh -o 'UserKnownHostsFile=/cfg dir/known_hosts' -o StrictHostKeyChecking=yes -i /k/id -p 2222",
  );
});

test("rsyncHost: user@host, IPv6 in brackets", () => {
  assert.equal(rsyncHost({ host: "a.example.test", port: 22, user: "u", hostKeys: [] }), "u@a.example.test");
  assert.equal(rsyncHost({ host: "::1", port: 22, user: "u", hostKeys: [] }), "u@[::1]");
  assert.equal(rsyncHost({ host: "a.example.test", port: 22, user: "", hostKeys: [] }), "a.example.test");
});

// -- against a real sshd: the transport, with rsync and with the tar fallback -----

let sshd: OpenSsh | undefined;
const dirs: string[] = [];
before(async () => {
  sshd = await startOpenSsh();
});
after(async () => {
  await sshd?.close();
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
});

function tmp(): string {
  const d = mkdtempSync(join(tmpdir(), "krova-cli-sync-"));
  dirs.push(d);
  return d;
}
function put(root: string, files: Record<string, string>): void {
  for (const [name, text] of Object.entries(files)) {
    mkdirSync(dirname(join(root, name)), { recursive: true });
    writeFileSync(join(root, name), text);
  }
}
function target() {
  if (!sshd) throw new Error("no sshd");
  return {
    info: { host: sshd.host, port: sshd.port, user: sshd.username, hostKeys: sshd.hostKeys },
    knownHosts: sshd.knownHostsFile,
    identity: sshd.identityFile,
  };
}

for (const mode of ["rsync", "tar fallback"] as const) {
  test(`transport (${mode}): push, no-op second push, change, delete, pull`, async (t) => {
    if (!sshd) return t.skip("no sshd binary on this machine");
    const tools = mode === "rsync" ? {} : { rsync: "krova-no-such-rsync" };
    const transport = sshSyncTransport(target(), tools);
    const local = tmp();
    const dest = join(tmp(), "my app");
    put(local, { "a.txt": "A", "src/b.txt": "B", "bin/run.sh": "#!/bin/sh\n", "odd dir/it's.txt": "q" });
    chmodSync(join(local, "bin/run.sh"), 0o755);

    const first = await syncDirectory(transport, local, dest);
    assert.equal(first.transferred.length, 4);
    assert.equal(readFileSync(join(dest, "odd dir/it's.txt"), "utf8"), "q");
    assert.equal(statSync(join(dest, "bin/run.sh")).mode & 0o111, 0o111, "execute bit kept");

    const second = await syncDirectory(transport, local, dest);
    assert.deepEqual(second.transferred, [], "a second sync sends nothing");

    writeFileSync(join(local, "src/b.txt"), "B2");
    const third = await syncDirectory(transport, local, dest);
    assert.deepEqual(third.transferred, ["src/b.txt"]);
    assert.equal(readFileSync(join(dest, "src/b.txt"), "utf8"), "B2");

    put(dest, { "stray.txt": "s", "node_modules/x.js": "n", "out/result.xml": "<ok/>", "out/d/l.txt": "l" });
    const del = await syncDirectory(transport, local, dest, { delete: true });
    assert.deepEqual(del.deleted, ["out/d/l.txt", "out/result.xml", "stray.txt"]);
    assert.equal(existsSync(join(dest, "node_modules/x.js")), true);

    put(dest, { "out/result.xml": "<ok/>", "out/d/l.txt": "l" });
    const pulled = await syncDirectory(transport, local, dest, { pull: ["out"] });
    assert.deepEqual(pulled.transferred, ["out/d/l.txt", "out/result.xml"]);
    assert.equal(readFileSync(join(local, "out/result.xml"), "utf8"), "<ok/>");
  });
}

test("transport: the rsync path really uses rsync (it works with no tar, and the fallback fails with no rsync and no tar)", async (t) => {
  if (!sshd) return t.skip("no sshd binary on this machine");
  const local = tmp();
  put(local, { "a.txt": "A" });
  const viaRsync = sshSyncTransport(target(), { tar: "krova-no-such-tar" });
  const dest = join(tmp(), "app");
  await syncDirectory(viaRsync, local, dest);
  assert.equal(readFileSync(join(dest, "a.txt"), "utf8"), "A");

  const neither = sshSyncTransport(target(), { rsync: "krova-no-such-rsync", tar: "krova-no-such-tar" });
  await assert.rejects(() => syncDirectory(neither, local, join(tmp(), "app2")), /krova-no-such-tar/);
});

test("transport: a host key that is not pinned is refused (nothing is sent)", async (t) => {
  if (!sshd) return t.skip("no sshd binary on this machine");
  const wrongKnownHosts = join(tmp(), "known_hosts");
  writeFileSync(
    wrongKnownHosts,
    `[${sshd.host}]:${sshd.port} ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIHfH5Z0Q5r0Xw8m1m6m4e3Ew3m0f1f8m5b3Y5b0xYh0Q\n`,
  );
  const transport = sshSyncTransport({ ...target(), knownHosts: wrongKnownHosts });
  const local = tmp();
  put(local, { "a.txt": "A" });
  const dest = join(tmp(), "app");
  await assert.rejects(() => syncDirectory(transport, local, dest), /host key|verification|mkdir/i);
  assert.equal(existsSync(dest), false);
});

// -- end to end: the built CLI, a mock API, a real sshd and the real ssh -----------

let api: Server;
let baseUrl: string;
let xdg: string;
const entry = join(import.meta.dirname, "..", "dist", "index.js");

before(async () => {
  xdg = tmp();
  api = createServer((req, res) => {
    const url = (req.url ?? "").split("?")[0] as string;
    res.writeHead(200, { "content-type": "application/json" });
    if (url.endsWith("/cubes")) res.end(JSON.stringify({ cubes: [{ id: "cube_1", name: "db" }] }));
    else if (url.endsWith("/cubes/cube_1/ssh")) {
      res.end(
        JSON.stringify({
          host: sshd?.host,
          port: sshd?.port,
          user: sshd?.username,
          hostKeys: sshd?.hostKeys ?? [],
        }),
      );
    } else {
      res.writeHead(404);
      res.end("{}");
    }
  });
  await new Promise<void>((resolve) => api.listen(0, "127.0.0.1", resolve));
  baseUrl = `http://127.0.0.1:${(api.address() as AddressInfo).port}/api/v1`;
});
after(async () => {
  await new Promise<void>((resolve) => api.close(() => resolve()));
});

function cli(args: string[], cwd?: string) {
  return new Promise<{ code: number | null; stdout: string; stderr: string }>((resolve) => {
    const child = spawn(
      process.execPath,
      [entry, "--api-key", "kro_test", "--space", "space_1", "--base-url", baseUrl, ...args],
      { cwd, env: { ...process.env, HOME: "/nonexistent-krova-home", XDG_CONFIG_HOME: xdg, KROVA_API_KEY: "" } },
    );
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (d) => (stdout += d));
    child.stderr.on("data", (d) => (stderr += d));
    child.on("close", (code) => resolve({ code, stdout, stderr }));
  });
}

test("krova sync: sends the project, then only the change, then pulls results back", async (t) => {
  if (!sshd) return t.skip("no sshd binary on this machine");
  const local = tmp();
  const dest = join(tmp(), "proj");
  put(local, { "a.txt": "A", "b/c.txt": "C" });
  const id = ["-i", sshd.identityFile];

  const first = await cli(["sync", `db:${dest}`, local, ...id]);
  assert.equal(first.code, 0, first.stderr);
  assert.match(first.stdout, /Synced 2 files/);
  assert.equal(readFileSync(join(dest, "b/c.txt"), "utf8"), "C");

  const second = await cli(["sync", `db:${dest}`, local, ...id]);
  assert.equal(second.code, 0, second.stderr);
  assert.match(second.stdout, /Synced 0 files/);
  assert.match(second.stdout, /2 unchanged/);

  writeFileSync(join(local, "a.txt"), "A2");
  const third = await cli(["sync", `db:${dest}`, local, ...id, "--json"]);
  assert.equal(third.code, 0, third.stderr);
  const body = JSON.parse(third.stdout) as { transferred: string[]; unchanged: number; direction: string };
  assert.deepEqual(body.transferred, ["a.txt"]);
  assert.equal(body.direction, "push");

  put(dest, { "results/r.xml": "<r/>", "results/x/y.txt": "y" });
  const pulled = await cli(["sync", `db:${dest}`, local, ...id, "--pull", "results"]);
  assert.equal(pulled.code, 0, pulled.stderr);
  assert.match(pulled.stdout, /Copied 2 files back/);
  assert.equal(readFileSync(join(local, "results/x/y.txt"), "utf8"), "y");
});

test("krova sync: refuses --delete on the home directory and --pull with --delete or --watch", async (t) => {
  if (!sshd) return t.skip("no sshd binary on this machine");
  const local = tmp();
  put(local, { "a.txt": "A" });
  const home = await cli(["sync", "db:/root", local, "--delete", "-i", sshd.identityFile]);
  assert.notEqual(home.code, 0);
  assert.match(home.stderr, /Refusing to delete/);
  const both = await cli(["sync", "db:/tmp/x-krova", local, "--delete", "--pull", "out"]);
  assert.notEqual(both.code, 0);
  assert.match(both.stderr, /cannot be combined/);
  const watchPull = await cli(["sync", "db:/tmp/x-krova", local, "--watch", "--pull", "out"]);
  assert.notEqual(watchPull.code, 0);
  assert.match(watchPull.stderr, /--watch/);
});

test("krova sync --watch: syncs again after a local change and stops on Ctrl-C", async (t) => {
  if (!sshd) return t.skip("no sshd binary on this machine");
  const local = tmp();
  const dest = join(tmp(), "proj");
  put(local, { "a.txt": "A" });
  const child = spawn(
    process.execPath,
    [entry, "--api-key", "kro_test", "--space", "space_1", "--base-url", baseUrl, "sync", `db:${dest}`, local, "--watch", "-i", sshd.identityFile],
    { env: { ...process.env, HOME: "/nonexistent-krova-home", XDG_CONFIG_HOME: xdg, KROVA_API_KEY: "" } },
  );
  let stdout = "";
  let stderr = "";
  child.stdout.on("data", (d) => (stdout += d));
  child.stderr.on("data", (d) => (stderr += d));
  const until = async (test: () => boolean, what: string) => {
    for (let i = 0; i < 100 && !test(); i++) await new Promise((r) => setTimeout(r, 100));
    assert.ok(test(), `${what}\nstdout: ${stdout}\nstderr: ${stderr}`);
  };
  const exited = new Promise<number | null>((resolve) => child.on("close", (code) => resolve(code)));
  await until(() => stderr.includes("Watching"), "the watcher starts");
  writeFileSync(join(local, "b.txt"), "B");
  await until(() => stdout.split("Synced 1 file to").length === 3, "the first run and then the change are synced");
  assert.equal(readFileSync(join(dest, "b.txt"), "utf8"), "B");
  child.kill("SIGINT");
  assert.equal(await exited, 0);
});

test("defaultRemotePath: the folder is named after the local folder, so it is never the home directory", () => {
  assert.equal(defaultRemotePath("/Users/me/work/my-project"), "my-project");
  assert.equal(defaultRemotePath("/Users/me/work/my-project/"), "my-project");
  assert.throws(() => defaultRemotePath("/"), /name the remote folder/);
});
