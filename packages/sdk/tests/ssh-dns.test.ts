import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type AddressInfo, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import nodeDns from "node:dns";
import { after, before, mock, test } from "node:test";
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
  await assert.rejects(
    connectSsh({ ...connectOptions("never-published.cubes.invalid"), readyTimeoutMs: 600 }),
    /never-published\.cubes\.invalid/,
  );
});

// -- A record first, AAAA only as a last resort --
//
// While a Cube's A record flaps, `dns.resolve4` misses and `dns.resolve6` still answers. A network
// with no IPv6 route then fails with EHOSTUNREACH on the AAAA address. The server in these tests
// listens on 127.0.0.1 only, so connecting to the AAAA address `::1` is refused (or has no route
// at all in a container without IPv6): the same "the AAAA address is no good here" outcome.

test("connectSsh keeps asking for the A record when only the AAAA answers, and connects over IPv4 once it is there", async () => {
  const name = "flap-a.cubes.invalid";
  dns.publish6(name, "::1");
  setTimeout(() => dns.publish(name, "127.0.0.1"), 300);
  const shell = await connectSsh({ ...connectOptions(name), readyTimeoutMs: 6000 });
  try {
    assert.equal((await shell.run("echo hi")).stdout, "hi\n");
  } finally {
    await shell.close();
  }
  assert.ok(dns.queries(name, "A") >= 2, "the A record was asked for again");
});

test("connectSsh retries the whole lookup when the AAAA address cannot be reached", async () => {
  const name = "flap-b.cubes.invalid";
  dns.publish6(name, "::1");
  // The A record shows up after the wait for it has run out (half of 4000 ms), so the first
  // connection goes to ::1, fails at once, and the lookup has to start again.
  setTimeout(() => dns.publish(name, "127.0.0.1"), 2600);
  const shell = await connectSsh({ ...connectOptions(name), readyTimeoutMs: 4000 });
  await shell.close();
  assert.ok(dns.queries(name, "AAAA") >= 2, "the lookup ran again after the failed connection");
});

test("connectSsh gives up with the connection error when only an unreachable AAAA ever answers", async () => {
  const name = "flap-c.cubes.invalid";
  dns.publish6(name, "::1");
  const started = Date.now();
  await assert.rejects(connectSsh({ ...connectOptions(name), readyTimeoutMs: 1000 }), /flap-c|::1|ECONNREFUSED|EADDRNOTAVAIL|EHOSTUNREACH|ENETUNREACH/);
  assert.ok(Date.now() - started < 4000, "bounded by the time it was given");
});

test("connectSsh uses the AAAA address when no A record comes within the wait", async (t) => {
  const hole = createServer((s) => {
    s.on("error", () => {});
    s.resume();
  });
  const listening = await new Promise<boolean>((resolve) => {
    hole.once("error", () => resolve(false));
    hole.listen(0, "::1", () => resolve(true));
  });
  if (!listening) return t.skip("this machine has no IPv6 loopback");
  let connections = 0;
  hole.on("connection", () => connections++);
  try {
    const name = "v6-only.cubes.invalid";
    dns.publish6(name, "::1");
    await assert.rejects(
      connectSsh({ ...connectOptions(name), port: (hole.address() as AddressInfo).port, readyTimeoutMs: 1200 }),
      /SSH connection failed/,
    );
    assert.ok(connections >= 1, "it connected to the AAAA address after waiting for an A record");
  } finally {
    hole.close();
  }
});

// -- the OS resolver as the last resort, a dead A address, and the time budget --

test("connectSsh asks the OS resolver once, as the last resort, when DNS has no record for the whole wait", async () => {
  const name = "hosts-only.cubes.invalid";
  const lookup = mock.method(nodeDns.promises, "lookup", async () => ({ address: "127.0.0.1", family: 4 }));
  try {
    const shell = await connectSsh({ ...connectOptions(name), readyTimeoutMs: 2000 });
    await shell.close();
    assert.equal(lookup.mock.callCount(), 1, "dns.lookup ran once");
    assert.ok(dns.queries(name, "A") >= 2 && dns.queries(name, "AAAA") >= 2, "both record types were asked for through the whole wait");
  } finally {
    lookup.mock.restore();
  }
});

test("connectSsh does not ask the OS resolver while DNS has an answer", async () => {
  const name = "dns-has-it.cubes.invalid";
  dns.publish(name, "127.0.0.1");
  const lookup = mock.method(nodeDns.promises, "lookup", async () => {
    throw new Error("must not be called");
  });
  try {
    const shell = await connectSsh(connectOptions(name));
    await shell.close();
    assert.equal(lookup.mock.callCount(), 0);
  } finally {
    lookup.mock.restore();
  }
});

test("connectSsh keeps waiting when one DNS query fails, instead of taking the OS resolver shortcut", async () => {
  const name = "flaky.cubes.invalid";
  dns.failOnce(name, "AAAA");
  const lookup = mock.method(nodeDns.promises, "lookup", async () => ({ address: "127.0.0.1", family: 4 }));
  try {
    const shell = await connectSsh({ ...connectOptions(name), readyTimeoutMs: 1200 });
    await shell.close();
    assert.equal(lookup.mock.callCount(), 1, "the OS resolver is still asked once, as the last resort");
    assert.ok(dns.queries(name, "A") >= 2, "the A record was asked again while the AAAA query had failed");
  } finally {
    lookup.mock.restore();
  }
});

test("connectSsh reports a name that DNS and the OS resolver both lack", async () => {
  const name = "nowhere.cubes.invalid";
  const lookup = mock.method(nodeDns.promises, "lookup", async () => {
    throw Object.assign(new Error("getaddrinfo ENOTFOUND"), { code: "ENOTFOUND" });
  });
  try {
    await assert.rejects(connectSsh({ ...connectOptions(name), readyTimeoutMs: 600 }), /nowhere\.cubes\.invalid/);
    assert.equal(lookup.mock.callCount(), 1);
  } finally {
    lookup.mock.restore();
  }
});

// macOS does not refuse a connection to 127.0.0.2 the way Linux does (CI runs Linux), so the
// "unreachable A address" this test relies on does not exist there.
test("connectSsh looks the name up again when the A address cannot be reached", {
  skip: process.platform === "darwin" && "127.0.0.2 is not refused on macOS, so the A address is not unreachable; runs on Linux (CI)",
}, async () => {
  const name = "dead-a.cubes.invalid";
  // 127.0.0.2 is a loopback address nothing listens on: the connection is refused (or not assignable).
  dns.publish(name, "127.0.0.2");
  setTimeout(() => dns.publish(name, "127.0.0.1"), 400);
  const shell = await connectSsh({ ...connectOptions(name), readyTimeoutMs: 5000 });
  await shell.close();
  assert.ok(dns.queries(name, "A") >= 2, "the lookup ran again after the refused connection");
});

test("connectSsh gives up on an A address that never works once the time it was given has gone", async () => {
  const name = "dead-forever.cubes.invalid";
  dns.publish(name, "127.0.0.2");
  const started = Date.now();
  await assert.rejects(connectSsh({ ...connectOptions(name), readyTimeoutMs: 1000 }), /SSH connection failed/);
  const took = Date.now() - started;
  assert.ok(took >= 500 && took < 2500, `took ${took} ms`);
});

test("connectSsh: the time it was given is a cap for the wait for the record and the handshake together", async () => {
  const hole = createServer((s) => {
    s.on("error", () => {});
    s.resume();
  });
  await new Promise<void>((resolve) => hole.listen(0, "127.0.0.1", resolve));
  const name = "slow-record.cubes.invalid";
  setTimeout(() => dns.publish(name, "127.0.0.1"), 400);
  const started = Date.now();
  try {
    await assert.rejects(
      connectSsh({ ...connectOptions(name), port: (hole.address() as AddressInfo).port, readyTimeoutMs: 1000 }),
      /SSH connection failed/,
    );
    // Before: about 400 ms for the record plus a full 1000 ms handshake wait.
    assert.ok(Date.now() - started < 1250, `took ${Date.now() - started} ms`);
  } finally {
    hole.close();
  }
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
