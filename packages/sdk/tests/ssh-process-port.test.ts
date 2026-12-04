import assert from "node:assert/strict";
import { existsSync, writeFileSync } from "node:fs";
import { createConnection, createServer } from "node:net";
import { join } from "node:path";
import { after, before, describe, test } from "node:test";
import { type CubeShell, PortWaitTimeoutError } from "../src/ssh.js";
import { type ShellServer, startShellServer } from "./helpers/shell-server.js";

// Wait until something listens on a TCP port inside the Cube: `processes.start(..., { waitForPort })`
// and `processes.waitForPort`. Real /bin/sh and python3 behind an in-process ssh2 server; the
// "Cube" is this machine, so the test can also connect to the port itself. Linux only.
const hasSetsid = ["/usr/bin/setsid", "/bin/setsid", "/usr/local/bin/setsid"].some((p) =>
  existsSync(p),
);

async function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const s = createServer();
    s.once("error", reject);
    s.listen(0, "127.0.0.1", () => {
      const port = (s.address() as { port: number }).port;
      s.close(() => resolve(port));
    });
  });
}

const canConnect = (port: number, host = "127.0.0.1") =>
  new Promise<boolean>((resolve) => {
    const c = createConnection({ port, host }, () => {
      c.destroy();
      resolve(true);
    });
    c.once("error", () => resolve(false));
  });

describe("wait for a port", { skip: hasSetsid ? false : "needs setsid (Linux)" }, () => {
  let server: ShellServer;
  let shell: CubeShell;

  before(async () => {
    server = await startShellServer();
    shell = await server.connect();
  });

  after(async () => {
    await server.close();
  });

  const gate = (name: string) => join(server.home, name);

  test("start with waitForPort returns only once the server listens", {
    timeout: 40_000,
  }, async () => {
    const port = await freePort();
    const { id } = await shell.processes.start(`python3 -m http.server ${port} --bind 127.0.0.1`, {
      waitForPort: { port, timeoutMs: 30_000 },
    });
    // The very first connect after start() returned must work: that is the point.
    assert.equal(await canConnect(port), true);
    await shell.processes.kill(id, "KILL");
  });

  test("a server bound to every address counts for the default host", {
    timeout: 40_000,
  }, async () => {
    const port = await freePort();
    const { id } = await shell.processes.start(`python3 -m http.server ${port}`, {
      waitForPort: { port, timeoutMs: 30_000 },
    });
    assert.equal(await canConnect(port), true);
    await shell.processes.kill(id, "KILL");
  });

  test("start with waitForPort rejects with PortWaitTimeoutError when nothing listens in time", async () => {
    const port = await freePort();
    const started = Date.now();
    let caught: unknown;
    try {
      await shell.processes.start("sleep 30", { waitForPort: { port, timeoutMs: 1200 } });
    } catch (e) {
      caught = e;
    }
    assert.ok(caught instanceof PortWaitTimeoutError, String(caught));
    assert.equal(caught.reason, "timeout");
    assert.equal(caught.port, port);
    assert.equal(caught.host, "127.0.0.1");
    assert.equal(caught.timeoutMs, 1200);
    assert.equal(caught.exitCode, undefined);
    assert.match(caught.message, new RegExp(String(port)));
    assert.ok(Date.now() - started < 8000, `took ${Date.now() - started} ms`);
    // The process is not killed: the error says which one it is.
    assert.match(caught.processId ?? "", /^p[0-9a-f]{12}$/);
    const info = await shell.processes.get(caught.processId as string);
    assert.equal(info.running, true);
    await shell.processes.kill(caught.processId as string, "KILL");
  });

  test("it rejects at once when the process exits first, with its exit code and stderr", async () => {
    const port = await freePort();
    const started = Date.now();
    let caught: unknown;
    try {
      await shell.processes.start("echo boom >&2; exit 3", {
        waitForPort: { port, timeoutMs: 30_000 },
      });
    } catch (e) {
      caught = e;
    }
    assert.ok(caught instanceof PortWaitTimeoutError, String(caught));
    assert.equal(caught.reason, "process-exited");
    assert.equal(caught.exitCode, 3);
    assert.equal(caught.stderr, "boom\n");
    assert.match(caught.message, /exited with code 3/);
    assert.ok(Date.now() - started < 10_000, `took ${Date.now() - started} ms`);
  });

  test("the stderr it reports is the last 4 KB", async () => {
    const port = await freePort();
    let caught: unknown;
    try {
      await shell.processes.start(
        "head -c 10000 /dev/zero | tr '\\0' 'x' >&2; echo END >&2; exit 1",
        {
          waitForPort: { port, timeoutMs: 30_000 },
        },
      );
    } catch (e) {
      caught = e;
    }
    assert.ok(caught instanceof PortWaitTimeoutError, String(caught));
    assert.equal(caught.stderr?.length, 4096);
    assert.ok(caught.stderr?.endsWith("xxxEND\n"));
  });

  test("a process killed by a signal reports exit code 128 plus the signal", async () => {
    const port = await freePort();
    let caught: unknown;
    try {
      await shell.processes.start("kill -9 $$", { waitForPort: { port, timeoutMs: 30_000 } });
    } catch (e) {
      caught = e;
    }
    assert.ok(caught instanceof PortWaitTimeoutError, String(caught));
    assert.equal(caught.reason, "process-exited");
    assert.equal(caught.exitCode, 137);
  });

  test("a port that is already up counts, even if the process that started it has exited", async () => {
    const port = await freePort();
    const holder = await shell.processes.start(`python3 -m http.server ${port} --bind 127.0.0.1`, {
      waitForPort: { port, timeoutMs: 30_000 },
    });
    // A launcher that exits while its daemon keeps the port: the wait is over when the port is up.
    const launcher = await shell.processes.start("true", {
      waitForPort: { port, timeoutMs: 10_000 },
    });
    assert.ok(launcher.id);
    await shell.processes.kill(holder.id, "KILL");
  });

  test("waitForPort resolves once a server that was started elsewhere comes up", {
    timeout: 40_000,
  }, async () => {
    const port = await freePort();
    const flag = gate("late-gate");
    const waiting = shell.processes.waitForPort(port, { timeoutMs: 30_000 });
    let resolved = false;
    void waiting.then(() => {
      resolved = true;
    });
    await new Promise((r) => setTimeout(r, 800));
    assert.equal(resolved, false, "resolved before anything listened");
    const { id } = await shell.processes.start(
      `while [ ! -e '${flag}' ]; do sleep 0.05; done; exec python3 -m http.server ${port} --bind 127.0.0.1`,
    );
    writeFileSync(flag, "");
    await waiting;
    assert.equal(await canConnect(port), true);
    await shell.processes.kill(id, "KILL");
  });

  test("waitForPort rejects with PortWaitTimeoutError after timeoutMs", async () => {
    const port = await freePort();
    await assert.rejects(
      shell.processes.waitForPort(port, { timeoutMs: 700 }),
      (err: unknown) =>
        err instanceof PortWaitTimeoutError &&
        err.reason === "timeout" &&
        err.port === port &&
        err.timeoutMs === 700 &&
        err.processId === undefined,
    );
  });

  test("the whole wait is one SSH command, not one per poll", async () => {
    const port = await freePort();
    const before = server.commands.length;
    await assert.rejects(
      shell.processes.waitForPort(port, { timeoutMs: 1500 }),
      PortWaitTimeoutError,
    );
    assert.equal(server.commands.length - before, 1);
  });

  test("host decides which listening address counts", { timeout: 40_000 }, async () => {
    const port = await freePort();
    // Bound to 127.0.0.2 only: the default host 127.0.0.1 does not reach it.
    const { id } = await shell.processes.start(`python3 -m http.server ${port} --bind 127.0.0.2`);
    await assert.rejects(
      shell.processes.waitForPort(port, { timeoutMs: 1500 }),
      (err: unknown) => err instanceof PortWaitTimeoutError && err.host === "127.0.0.1",
    );
    await shell.processes.waitForPort(port, { host: "127.0.0.2", timeoutMs: 30_000 });
    await shell.processes.kill(id, "KILL");
  });

  test("a connection that is not listening does not count", { timeout: 40_000 }, async () => {
    const port = await freePort();
    const { id } = await shell.processes.start(`python3 -m http.server ${port} --bind 127.0.0.1`, {
      waitForPort: { port },
    });
    await shell.processes.kill(id, "KILL");
    // Once the server is gone only TIME_WAIT or closed sockets remain, never LISTEN.
    await assert.rejects(
      shell.processes.waitForPort(port, { timeoutMs: 1200 }),
      PortWaitTimeoutError,
    );
  });

  test("the port and host are checked before anything is sent", async () => {
    const count = server.commands.length;
    for (const port of [0, -1, 65536, 1.5, Number.NaN, "80" as unknown as number]) {
      await assert.rejects(shell.processes.waitForPort(port), TypeError, String(port));
      await assert.rejects(
        shell.processes.start("true", { waitForPort: { port } }),
        TypeError,
        String(port),
      );
    }
    for (const host of [
      "",
      "a b",
      "x;rm -rf /",
      "$(id)",
      "-h",
      "example.com",
      "1.2.3",
      "1.2.3.256",
      "::ffff",
      // Only an IPv4 address or localhost, as in krova-python.
      "::1",
      "::",
      "0:0:0:0:0:0:0:1",
      "[::1]",
    ]) {
      await assert.rejects(shell.processes.waitForPort(80, { host }), TypeError, host);
    }
    // timeoutMs plus the 15 s the SSH command is given on top must stay under 2^31 ms, the largest a timer takes.
    for (const timeoutMs of [
      0,
      -5,
      Number.NaN,
      Number.POSITIVE_INFINITY,
      2 ** 31 - 15_000,
      2 ** 31,
      Number.MAX_SAFE_INTEGER,
    ]) {
      await assert.rejects(
        shell.processes.waitForPort(80, { timeoutMs }),
        TypeError,
        String(timeoutMs),
      );
    }
    assert.equal(server.commands.length, count);
  });

  test("localhost and IPv4 addresses are accepted as hosts", async () => {
    const port = await freePort();
    for (const host of ["localhost", "127.0.0.1", "0.0.0.0", "10.1.2.3"]) {
      await assert.rejects(
        shell.processes.waitForPort(port, { host, timeoutMs: 300 }),
        PortWaitTimeoutError,
        host,
      );
    }
  });
});
