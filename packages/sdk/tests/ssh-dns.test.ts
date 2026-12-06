import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type AddressInfo, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { connectSsh, HostKeyMismatchError, RunJobError, type RunJobClient, runJob } from "../src/ssh.js";
import { type DnsStub, startDnsStub } from "./helpers/dns-stub.js";
import { type ShellServer, startShellServer } from "./helpers/shell-server.js";

// A new Cube's SSH host name has no DNS record for its first seconds. If the OS resolver
// (dns.lookup, what ssh2 uses) looks it up in that window it caches the NXDOMAIN for the zone's
// SOA minimum (900 seconds), so a wait-for-SSH never succeeds. These tests serve a name only
// through dns.resolve* (see helpers/dns-stub.ts): dns.lookup cannot find it, a direct query can.

let server: ShellServer;
let dns: DnsStub;
const scratch: string[] = [];

before(async () => {
  server = await startShellServer();
  dns = await startDnsStub();
});
after(async () => {
  await dns.close();
  await server.close();
  for (const d of scratch) rmSync(d, { recursive: true, force: true });
});

const connectOptions = (host: string) => ({
  host,
  port: server.address.port,
  username: server.address.user,
  privateKey: server.privateKey,
  hostKeys: server.address.hostKeys,
});

test("connectSsh finds a host name through a direct DNS query, not the OS resolver", async () => {
  dns.publish("fresh-cube.cubes.invalid", "127.0.0.1");
  const shell = await connectSsh(connectOptions("fresh-cube.cubes.invalid"));
  try {
    assert.equal(shell.host, "fresh-cube.cubes.invalid", "the shell still names the host it was asked for");
    assert.equal((await shell.run("echo hi")).stdout, "hi\n");
  } finally {
    await shell.close();
  }
});

test("connectSsh by name still pins the host key", async () => {
  dns.publish("pinned-cube.cubes.invalid", "127.0.0.1");
  const other = await startShellServer();
  try {
    await assert.rejects(
      connectSsh({ ...connectOptions("pinned-cube.cubes.invalid"), hostKeys: other.address.hostKeys }),
      (err: unknown) => {
        assert.ok(err instanceof HostKeyMismatchError);
        assert.match(err.message, /pinned-cube\.cubes\.invalid/);
        return true;
      },
    );
  } finally {
    await other.close();
  }
});

test("connectSsh by name that has no record says so and does not hang", async () => {
  await assert.rejects(connectSsh(connectOptions("never-published.cubes.invalid")), /never-published\.cubes\.invalid/);
});

function api(host: string): RunJobClient {
  return {
    cubes: {
      async create(_space: string, body: Record<string, unknown>) {
        server.allowKey(body.sshPublicKey as string);
        return { id: "cube_dns", state: "pending" } as never;
      },
      async get() {
        return { id: "cube_dns", state: "running" } as never;
      },
      async delete() {
        return {} as never;
      },
      async ssh() {
        return { ...server.address, host } as never;
      },
    },
  };
}

test("runJob keeps trying until the Cube's host name has a record, then connects", async () => {
  const name = "late-cube.cubes.invalid";
  const dir = mkdtempSync(join(tmpdir(), "krova-dns-job-"));
  scratch.push(dir);
  writeFileSync(join(dir, "a.txt"), "x");
  const remotePath = join(server.home, "dns-job", "work");
  setTimeout(() => dns.publish(name, "127.0.0.1"), 400);
  const res = await runJob(
    api(name),
    { spaceId: "s", image: "ubuntu-24.04", pollIntervalMs: 50, localDir: dir, remotePath },
    "echo connected",
    { waitTimeoutMs: 10_000 },
  );
  assert.equal(res.stdout, "connected\n");
  assert.equal(res.deleted, true);
});

// -- Abort while the connection is being made --

/** A TCP server that accepts and says nothing, so an SSH handshake against it just waits. */
async function blackhole(): Promise<{ port: number; sockets: Socket[]; closed(): Promise<void>; close(): Promise<void> }> {
  const sockets: Socket[] = [];
  const srv = createServer((s) => {
    sockets.push(s);
    s.on("error", () => {});
    s.resume(); // read and drop what the client sends, so a close from its side is seen
  });
  await new Promise<void>((resolve) => srv.listen(0, "127.0.0.1", resolve));
  return {
    port: (srv.address() as AddressInfo).port,
    sockets,
    async closed() {
      const deadline = Date.now() + 2000;
      while (Date.now() < deadline) {
        if (sockets.length > 0 && sockets.every((s) => s.destroyed || s.readableEnded)) return;
        await new Promise((r) => setTimeout(r, 20));
      }
      throw new Error("the connection to the server was left open");
    },
    close: () =>
      new Promise<void>((resolve) => {
        for (const s of sockets) s.destroy();
        srv.close(() => resolve());
      }),
  };
}

test("connectSsh: aborting drops the half-open connection at once", async () => {
  const hole = await blackhole();
  try {
    const ac = new AbortController();
    const started = Date.now();
    const p = connectSsh({ ...connectOptions("127.0.0.1"), port: hole.port, readyTimeoutMs: 30_000, signal: ac.signal });
    setTimeout(() => ac.abort(), 150);
    await assert.rejects(p, /abort/i);
    assert.ok(Date.now() - started < 3000, "it did not wait for the handshake timeout");
    await hole.closed();
  } finally {
    await hole.close();
  }
});

test("connectSsh: an already aborted signal never opens a connection", async () => {
  const hole = await blackhole();
  try {
    const ac = new AbortController();
    ac.abort();
    await assert.rejects(connectSsh({ ...connectOptions("127.0.0.1"), port: hole.port, signal: ac.signal }), /abort/i);
    await new Promise((r) => setTimeout(r, 100));
    assert.equal(hole.sockets.length, 0);
  } finally {
    await hole.close();
  }
});

test("runJob: aborting while it connects closes that connection and deletes the Cube", async () => {
  const hole = await blackhole();
  try {
    const dir = mkdtempSync(join(tmpdir(), "krova-dns-job-"));
    scratch.push(dir);
    const ac = new AbortController();
    const fake = api("127.0.0.1");
    let deleted = 0;
    fake.cubes.delete = async () => {
      deleted++;
      return {} as never;
    };
    fake.cubes.ssh = async () => ({ ...server.address, host: "127.0.0.1", port: hole.port }) as never;
    const p = runJob(fake, { spaceId: "s", image: "ubuntu-24.04", pollIntervalMs: 20, localDir: dir }, "true", {
      signal: ac.signal,
      onStatus: (m) => {
        if (m.startsWith("waiting for Cube")) setTimeout(() => ac.abort(), 250);
      },
    });
    await assert.rejects(p, (err: unknown) => {
      assert.ok(err instanceof RunJobError);
      assert.equal(err.aborted, true);
      assert.equal(err.deleted, true);
      return true;
    });
    assert.equal(deleted, 1);
    await hole.closed();
  } finally {
    await hole.close();
  }
});
