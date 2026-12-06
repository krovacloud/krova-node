import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { connectSsh, type RunJobClient, runJob } from "../src/ssh.js";
import { type ShellServer, startShellServer } from "./helpers/shell-server.js";
import { startTcpProxy, type TcpProxy } from "./helpers/tcp-proxy.js";

// What the SDK does when the connection under it goes bad: a frozen host or a partition (nothing
// comes back, nothing is closed), and a connection that is cut. The proxy in helpers/tcp-proxy.ts
// sits between the client and the in-process SSH server and plays the network.

let server: ShellServer;
const scratch: string[] = [];
const proxies: TcpProxy[] = [];

before(async () => {
  server = await startShellServer();
});
after(async () => {
  for (const p of proxies) await p.close();
  await server.close();
  for (const d of scratch) rmSync(d, { recursive: true, force: true });
});

async function proxy(): Promise<TcpProxy> {
  const p = await startTcpProxy(server.address.port);
  proxies.push(p);
  return p;
}

const options = (port: number) => ({
  host: "127.0.0.1",
  port,
  username: server.address.user,
  privateKey: server.privateKey,
  hostKeys: server.address.hostKeys,
});

const tick = (ms: number) => new Promise((r) => setTimeout(r, ms));

test("close() gives up on a connection that never answers, and destroys it", async () => {
  const p = await proxy();
  const shell = await connectSsh(options(p.port));
  p.freeze();
  const started = Date.now();
  await shell.close({ timeoutMs: 300 });
  assert.ok(Date.now() - started < 2000, "close did not wait for an answer that never comes");
  await assert.rejects(shell.run("true"), /closed/);
});

test("close() waits at most 3 seconds by default", async () => {
  const p = await proxy();
  const shell = await connectSsh(options(p.port));
  p.freeze();
  const started = Date.now();
  await shell.close();
  const took = Date.now() - started;
  assert.ok(took >= 2500 && took < 5000, `took ${took} ms`);
});

test("a keepalive notices a connection that went silent, and a running command ends as connection lost", async () => {
  const p = await proxy();
  const shell = await connectSsh({ ...options(p.port), keepaliveIntervalMs: 100 });
  const running = shell.run("sleep 30");
  await tick(300);
  p.freeze();
  const started = Date.now();
  const result = await running;
  assert.ok(Date.now() - started < 3000, "noticed within a few keepalive intervals");
  assert.equal(result.exitCode, null);
  assert.equal(result.signal, undefined);
  assert.equal(result.connectionLost, true);
  await shell.close();
});

test("a connection cut in the middle of a command is reported as connectionLost, with the output so far", async () => {
  const p = await proxy();
  const shell = await connectSsh(options(p.port));
  const running = shell.run("echo before; sleep 30");
  await tick(400);
  p.drop();
  const result = await running;
  assert.equal(result.exitCode, null);
  assert.equal(result.connectionLost, true);
  assert.equal(result.stdout, "before\n");
  await shell.close();
});

test("a normal exit, a failing exit and a command killed by a signal are not connectionLost", async () => {
  const shell = await server.connect();
  try {
    assert.equal((await shell.run("true")).connectionLost, undefined);
    const failed = await shell.run("exit 3");
    assert.equal(failed.exitCode, 3);
    assert.equal(failed.connectionLost, undefined);
    const killed = await shell.run("kill -9 $$");
    assert.equal(killed.exitCode, null);
    assert.ok(killed.signal);
    assert.equal(killed.connectionLost, undefined);
  } finally {
    await shell.close();
  }
});

// -- runJob --

function api(port: number, state: { deleted: string[] }): RunJobClient {
  return {
    cubes: {
      async create(_space: string, body: Record<string, unknown>) {
        server.allowKey(body.sshPublicKey as string);
        return { id: "cube_life", state: "pending" } as never;
      },
      async get() {
        return { id: "cube_life", state: "running" } as never;
      },
      async delete(_space: string, id: string) {
        state.deleted.push(id);
        return {} as never;
      },
      async ssh() {
        return { ...server.address, host: "127.0.0.1", port } as never;
      },
    },
  };
}

function localDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "krova-life-"));
  scratch.push(dir);
  writeFileSync(join(dir, "a.txt"), "x");
  return dir;
}

test("runJob: a connection lost during the command says so, skips the pull and still deletes the Cube it created", async () => {
  const p = await proxy();
  const state = { deleted: [] as string[] };
  const result = await runJob(
    api(p.port, state),
    { spaceId: "s", image: "ubuntu-24.04", pollIntervalMs: 20, localDir: localDir(), remotePath: join(server.home, "life-1") },
    "echo started; sleep 30",
    {
      pull: ["out"],
      onStdout: (c) => {
        if (c.includes("started")) setTimeout(() => p.drop(), 100);
      },
    },
  );
  assert.equal(result.connectionLost, true);
  assert.equal(result.exitCode, null);
  assert.equal(result.pulled, undefined);
  assert.equal(result.pullError, undefined, "no pull was tried on a dead connection");
  assert.equal(result.deleted, true);
  assert.deepEqual(state.deleted, ["cube_life"]);
});

test("runJob: a connection lost on an existing Cube leaves that Cube alone", async () => {
  const p = await proxy();
  const state = { deleted: [] as string[] };
  const result = await runJob(
    api(p.port, state),
    { spaceId: "s", cubeId: "cube_life", privateKey: server.privateKey, pollIntervalMs: 20, localDir: localDir(), remotePath: join(server.home, "life-2") },
    "echo started; sleep 30",
    {
      onStdout: (c) => {
        if (c.includes("started")) setTimeout(() => p.drop(), 100);
      },
    },
  );
  assert.equal(result.connectionLost, true);
  assert.equal(result.created, false);
  assert.equal(result.deleted, false);
  assert.deepEqual(state.deleted, []);
});

test("runJob: a normal run has no connectionLost", async () => {
  const p = await proxy();
  const state = { deleted: [] as string[] };
  const result = await runJob(
    api(p.port, state),
    { spaceId: "s", image: "ubuntu-24.04", pollIntervalMs: 20, localDir: localDir(), remotePath: join(server.home, "life-3") },
    "true",
  );
  assert.equal(result.connectionLost, undefined);
  assert.equal(result.exitCode, 0);
});

test("runJob: an abort on a frozen connection still deletes the Cube after the close gives up", async () => {
  const p = await proxy();
  const state = { deleted: [] as string[] };
  const ac = new AbortController();
  const started = Date.now();
  await assert.rejects(
    runJob(
      api(p.port, state),
      { spaceId: "s", image: "ubuntu-24.04", pollIntervalMs: 20, localDir: localDir(), remotePath: join(server.home, "life-4") },
      "echo started; sleep 30",
      {
        signal: ac.signal,
        onStdout: (c) => {
          if (c.includes("started")) {
            p.freeze();
            setTimeout(() => ac.abort(), 100);
          }
        },
      },
    ),
    (err: unknown) => (err as { aborted?: boolean }).aborted === true && (err as { deleted?: boolean }).deleted === true,
  );
  assert.deepEqual(state.deleted, ["cube_life"]);
  assert.ok(Date.now() - started < 8000, "the Cube was deleted without waiting for the frozen connection");
});
