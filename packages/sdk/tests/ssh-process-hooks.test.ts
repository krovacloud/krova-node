import assert from "node:assert/strict";
import { existsSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { after, before, describe, test } from "node:test";
import { verifyKrovaWebhook } from "@krovacloud/webhook";
import { type CubeShell, type ProcessExitedEvent, ProcessRunningError } from "../src/ssh.js";
import { type HookReceiver, startReceiver, waitUntil } from "./helpers/hook-receiver.js";
import { type ShellServer, startShellServer } from "./helpers/shell-server.js";

// The exit webhook: when a background process ends, the wrapper on the Cube POSTs
// `process.exited` to the URL, signed with the scheme `@krovacloud/webhook` verifies.
// Real /bin/sh, real curl, wget and python3 behind an in-process ssh2 server, and a real
// HTTP receiver in this process. Linux only, like the other process tests.
const hasSetsid = ["/usr/bin/setsid", "/bin/setsid", "/usr/local/bin/setsid"].some((p) =>
  existsSync(p),
);

const procDir = (server: ShellServer, id: string) => join(server.home, ".krova", "proc", id);
const SECRET = "whsec_test_9f2c1d7a4b6e";
const ISO = /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ$/;

describe("process exit webhook", { skip: hasSetsid ? false : "needs setsid (Linux)" }, () => {
  let server: ShellServer;
  let shell: CubeShell;
  let receiver: HookReceiver;

  before(async () => {
    server = await startShellServer();
    shell = await server.connect();
  });

  after(async () => {
    await server.close();
  });

  // Each test gets a receiver of its own, so counts never leak between tests.
  const fresh = async () => {
    if (receiver) await receiver.close();
    receiver = await startReceiver();
    return receiver;
  };
  after(async () => {
    if (receiver) await receiver.close();
  });

  const delivered = (id: string) =>
    waitUntil(async () => {
      const info = await shell.processes.get(id);
      return info.hook && (info.hook.delivered || info.hook.attempts >= 3) ? info.hook : undefined;
    }, "the webhook to finish");

  test("delivers one signed process.exited that the @krovacloud/webhook verifier accepts", async () => {
    const rx = await fresh();
    const name = `Job "quoted" \\ back 'single' é`;
    const { id } = await shell.processes.start("echo done", {
      name,
      onExit: { url: rx.url, secret: SECRET },
    });
    const hook = await delivered(id);
    assert.deepEqual(hook, { delivered: true, status: 200, attempts: 1 });
    assert.equal(rx.requests.length, 1);

    const [req] = rx.requests;
    assert.ok(req);
    assert.equal(req.method, "POST");
    assert.equal(req.url, "/hook");
    assert.equal(req.headers["content-type"], "application/json");
    assert.equal(req.headers["x-krova-event"], "process.exited");
    assert.match(String(req.headers["x-krova-delivery"]), /^dlv_[A-Za-z0-9_-]+$/);

    // The real verifier, on the raw bytes, with the secret.
    const verdict = verifyKrovaWebhook({
      payload: req.body,
      signature: String(req.headers["x-krova-signature"]),
      secret: SECRET,
    });
    assert.deepEqual(verdict.valid, true, JSON.stringify(verdict));
    // And it rejects a wrong secret, so the check above means something.
    assert.equal(
      verifyKrovaWebhook({
        payload: req.body,
        signature: String(req.headers["x-krova-signature"]),
        secret: "wrong",
      }).valid,
      false,
    );

    const event = JSON.parse(req.body) as ProcessExitedEvent;
    assert.deepEqual(Object.keys(event), [
      "type",
      "processId",
      "name",
      "exitCode",
      "signal",
      "startedAt",
      "exitedAt",
      "cubeHostname",
    ]);
    assert.equal(event.type, "process.exited");
    assert.equal(event.processId, id);
    assert.equal(event.name, name);
    assert.equal(event.exitCode, 0);
    assert.equal(event.signal, null);
    const info = await shell.processes.get(id);
    assert.equal(event.startedAt, info.startedAt.replace(/\.\d+Z$/, "Z"));
    assert.match(event.exitedAt, ISO);
    assert.ok(Date.parse(event.exitedAt) >= Date.parse(event.startedAt as string));
    assert.ok(typeof event.cubeHostname === "string" && event.cubeHostname.length > 0);
    assert.equal(req.headers["x-krova-delivery"], `dlv_${id}`);
  });

  test("a non-zero exit code is reported as it is", async () => {
    const rx = await fresh();
    const { id } = await shell.processes.start("exit 7", { onExit: { url: rx.url } });
    await delivered(id);
    const event = JSON.parse(rx.requests[0]?.body ?? "{}") as ProcessExitedEvent;
    assert.equal(event.exitCode, 7);
    assert.equal(event.signal, null);
    assert.equal(event.name, "");
  });

  test("without a secret the request is not signed, and no secret file is written", async () => {
    const rx = await fresh();
    const { id } = await shell.processes.start("true", { onExit: { url: rx.url } });
    await delivered(id);
    assert.equal(rx.requests[0]?.headers["x-krova-signature"], undefined);
    assert.equal(existsSync(join(procDir(server, id), "hook")), false);
  });

  test("a kill still produces the webhook, with the signal", async () => {
    const rx = await fresh();
    const { id } = await shell.processes.start("sleep 30", {
      onExit: { url: rx.url, secret: SECRET },
    });
    assert.equal(await shell.processes.kill(id, "TERM"), true);
    await delivered(id);
    const event = JSON.parse(rx.requests[0]?.body ?? "{}") as ProcessExitedEvent;
    assert.equal(event.exitCode, 143);
    assert.equal(event.signal, "TERM");
  });

  test("KILL takes the wrapper down with the process, so no webhook is sent (a documented limit)", async () => {
    const rx = await fresh();
    const { id } = await shell.processes.start("sleep 30", { onExit: { url: rx.url } });
    assert.equal(await shell.processes.kill(id, "KILL"), true);
    await new Promise((r) => setTimeout(r, 2000));
    assert.equal(rx.requests.length, 0);
    assert.deepEqual((await shell.processes.get(id)).hook, {
      delivered: false,
      status: null,
      attempts: 0,
    });
  });

  test("the webhook is sent after the exit file is written", async () => {
    const rx = await fresh();
    const seen: boolean[] = [];
    rx.respond = (req) => {
      // The process id is in the delivery id, so this works even if the request beats start() home.
      const id = String(req.headers["x-krova-delivery"]).replace(/^dlv_/, "");
      seen.push(existsSync(join(procDir(server, id), "exit")));
      return { status: 200 };
    };
    const started = await shell.processes.start("true", { onExit: { url: rx.url } });
    await delivered(started.id);
    assert.deepEqual(seen, [true]);
  });

  test("the secret is never on a command line: not the SSH commands, not in ps while it runs or while it delivers", async () => {
    const rx = await fresh();
    rx.respond = () => ({ status: 200, delayMs: 1500 });
    const gate = join(server.home, "secret-gate");
    const { id } = await shell.processes.start(`while [ ! -e '${gate}' ]; do sleep 0.05; done`, {
      onExit: { url: rx.url, secret: SECRET },
    });
    const everyCmdline = () =>
      readdirSync("/proc")
        .filter((p) => /^\d+$/.test(p))
        .map((p) => {
          try {
            return readFileSync(`/proc/${p}/cmdline`, "utf8");
          } catch {
            return "";
          }
        });
    // While the process runs.
    assert.ok(
      !everyCmdline().some((c) => c.includes(SECRET)),
      "secret in a command line while running",
    );
    // The file holds it, readable only by its owner.
    const file = join(procDir(server, id), "hook");
    assert.equal(readFileSync(file, "utf8"), SECRET);
    assert.equal(statSync(file).mode & 0o777, 0o600);
    writeFileSync(gate, "");
    // While the delivery is in flight: the receiver holds the reply for 1.5 seconds.
    await waitUntil(() => rx.requests.length > 0, "the request to arrive");
    assert.ok(
      !everyCmdline().some((c) => c.includes(SECRET)),
      "secret in a command line while delivering",
    );
    await delivered(id);
    assert.ok(
      server.commands.every((c) => !c.includes(SECRET)),
      "secret in an SSH command",
    );
  });

  test("the secret file is removed once delivery is over", async () => {
    const rx = await fresh();
    const { id } = await shell.processes.start("true", { onExit: { url: rx.url, secret: SECRET } });
    await delivered(id);
    await waitUntil(() => !existsSync(join(procDir(server, id), "hook")), "the secret file to go");
  });

  test("a 500 is retried, and a later 200 counts as delivered", async () => {
    const rx = await fresh();
    rx.respond = (_req, index) => ({ status: index === 0 ? 500 : 200 });
    const { id } = await shell.processes.start("true", { onExit: { url: rx.url, secret: SECRET } });
    const hook = await delivered(id);
    assert.deepEqual(hook, { delivered: true, status: 200, attempts: 2 });
    assert.equal(rx.requests.length, 2);
    // Both attempts carry the same delivery id and a signature that verifies.
    assert.equal(
      rx.requests[0]?.headers["x-krova-delivery"],
      rx.requests[1]?.headers["x-krova-delivery"],
    );
    for (const req of rx.requests) {
      assert.equal(
        verifyKrovaWebhook({
          payload: req.body,
          signature: String(req.headers["x-krova-signature"]),
          secret: SECRET,
        }).valid,
        true,
      );
    }
    const log = readFileSync(join(procDir(server, id), "hook.log"), "utf8")
      .trim()
      .split("\n");
    assert.match(log[0] ?? "", /^attempt=1 tool=curl status=500 at=\d{4}-/);
    assert.match(log[1] ?? "", /^attempt=2 tool=curl status=200 at=\d{4}-/);
    assert.equal(log[2], "result=delivered");
  });

  test("it gives up after 3 attempts and logs it", { timeout: 40_000 }, async () => {
    const rx = await fresh();
    rx.respond = () => ({ status: 500 });
    const { id } = await shell.processes.start("true", { onExit: { url: rx.url } });
    const hook = await delivered(id);
    assert.deepEqual(hook, { delivered: false, status: 500, attempts: 3 });
    const log = readFileSync(join(procDir(server, id), "hook.log"), "utf8")
      .trim()
      .split("\n");
    assert.equal(log.length, 4);
    assert.equal(log[3], "result=gave-up");
    // Wait past the longest backoff to prove there is no fourth attempt.
    await new Promise((r) => setTimeout(r, 1500));
    assert.equal(rx.requests.length, 3);
  });

  test("a redirect is not followed", { timeout: 40_000 }, async () => {
    const rx = await fresh();
    rx.respond = (req) =>
      req.url === "/hook" ? { status: 302, headers: { location: "/elsewhere" } } : { status: 200 };
    const { id } = await shell.processes.start("true", { onExit: { url: rx.url } });
    const hook = await delivered(id);
    assert.deepEqual(hook, { delivered: false, status: 302, attempts: 3 });
    assert.ok(
      rx.requests.every((r) => r.url === "/hook"),
      "something followed the redirect",
    );
  });

  test("an unreachable URL logs attempts with no status", { timeout: 40_000 }, async () => {
    const rx = await fresh();
    const dead = rx.url;
    await rx.close();
    receiver = await startReceiver(); // keep the later `after` happy
    const { id } = await shell.processes.start("true", { onExit: { url: dead } });
    const hook = await delivered(id);
    assert.deepEqual(hook, { delivered: false, status: null, attempts: 3 });
    assert.match(readFileSync(join(procDir(server, id), "hook.log"), "utf8"), /status=none/);
  });

  test("remove refuses while the webhook is still being delivered", async () => {
    const rx = await fresh();
    rx.respond = () => ({ status: 200, delayMs: 2000 });
    const { id } = await shell.processes.start("true", { onExit: { url: rx.url } });
    await shell.processes.wait(id, { timeoutMs: 10_000 });
    await waitUntil(() => rx.requests.length > 0, "the request to arrive");
    await assert.rejects(shell.processes.remove(id), ProcessRunningError);
    await delivered(id);
    await waitUntil(async () => {
      try {
        await shell.processes.remove(id);
        return true;
      } catch (e) {
        if (e instanceof ProcessRunningError) return false;
        throw e;
      }
    }, "remove to be allowed once delivery is over");
    assert.equal(existsSync(procDir(server, id)), false);
  });

  test("get and list show hook state only for a process that has a hook", async () => {
    const rx = await fresh();
    const plain = await shell.processes.start("true");
    const hooked = await shell.processes.start("true", { onExit: { url: rx.url } });
    await delivered(hooked.id);
    await shell.processes.wait(plain.id, { timeoutMs: 10_000 });
    assert.equal((await shell.processes.get(plain.id)).hook, undefined);
    const all = await shell.processes.list();
    assert.equal(all.find((p) => p.id === plain.id)?.hook, undefined);
    assert.deepEqual(all.find((p) => p.id === hooked.id)?.hook, {
      delivered: true,
      status: 200,
      attempts: 1,
    });
  });

  test("hook state is read from hook.log, so a log written by another SDK is understood", async () => {
    const { id } = await shell.processes.start("true");
    await shell.processes.wait(id, { timeoutMs: 10_000 });
    const log = join(procDir(server, id), "hook.log");
    writeFileSync(log, "");
    assert.deepEqual((await shell.processes.get(id)).hook, {
      delivered: false,
      status: null,
      attempts: 0,
    });
    writeFileSync(
      log,
      [
        "attempt=1 tool=python3 status=503 at=2026-12-04T10:00:01Z",
        "attempt=2 tool=python3 status=204 at=2026-12-04T10:00:02Z",
        "result=delivered",
        "",
      ].join("\n"),
    );
    assert.deepEqual((await shell.processes.get(id)).hook, {
      delivered: true,
      status: 204,
      attempts: 2,
    });
  });

  test("onExit urls that are not https, or http to localhost, are refused before anything is sent", async () => {
    const count = server.commands.length;
    const bad = [
      "http://example.com/hook",
      "http://localhost.evil.com/hook",
      "http://127.0.0.1.evil.com/hook",
      "http://[::1]/hook",
      "ftp://example.com/hook",
      "file:///etc/passwd",
      "https://user:pass@example.com/hook",
      "https://example.com/hook\nX: y",
      "https://example.com/ho ok",
      "not a url",
      "",
    ];
    for (const url of bad) {
      await assert.rejects(
        shell.processes.start("true", { onExit: { url } }),
        TypeError,
        JSON.stringify(url),
      );
    }
    await assert.rejects(
      shell.processes.start("true", { onExit: { url: "https://example.com/h", secret: "" } }),
      TypeError,
    );
    await assert.rejects(
      shell.processes.start("true", { onExit: { url: "https://example.com/h", secret: "a\0b" } }),
      TypeError,
    );
    assert.equal(server.commands.length, count);
  });

  test("https and http to localhost or 127.0.0.1 are accepted by the check", async () => {
    // Nothing listens on these ports; the process still starts, and the delivery just fails later.
    for (const url of [
      "https://example.com/hook?x=1",
      "http://localhost:1/hook",
      "http://127.0.0.1:1/hook",
    ]) {
      const { id } = await shell.processes.start("sleep 30", { onExit: { url } });
      await shell.processes.kill(id, "KILL");
    }
  });
});

describe("process exit webhook: delivery tools", {
  skip: hasSetsid ? false : "needs setsid (Linux)",
}, () => {
  const deliverWithout = async (without: string[]) => {
    const server = await startShellServer({ withoutTools: without });
    const rx = await startReceiver();
    try {
      const shell = await server.connect();
      const { id } = await shell.processes.start("true", {
        onExit: { url: rx.url, secret: SECRET },
      });
      const hook = await waitUntil(async () => {
        const info = await shell.processes.get(id);
        return info.hook && (info.hook.delivered || info.hook.attempts >= 3)
          ? info.hook
          : undefined;
      }, "the webhook to finish");
      const log = readFileSync(join(procDir(server, id), "hook.log"), "utf8");
      return { hook, rx, log };
    } finally {
      await server.close();
      await rx.close();
    }
  };

  test("wget is used when curl is missing, and the signature still verifies", async () => {
    const { hook, rx, log } = await deliverWithout(["curl"]);
    assert.deepEqual(hook, { delivered: true, status: 200, attempts: 1 });
    assert.match(log, /tool=wget/);
    const req = rx.requests[0];
    assert.ok(req);
    assert.equal(req.method, "POST");
    assert.equal(req.headers["content-type"], "application/json");
    assert.equal(
      verifyKrovaWebhook({
        payload: req.body,
        signature: String(req.headers["x-krova-signature"]),
        secret: SECRET,
      }).valid,
      true,
    );
  });

  test("python3 is used when curl and wget are missing, and the signature still verifies", async () => {
    const { hook, rx, log } = await deliverWithout(["curl", "wget"]);
    assert.deepEqual(hook, { delivered: true, status: 200, attempts: 1 });
    assert.match(log, /tool=python3/);
    const req = rx.requests[0];
    assert.ok(req);
    assert.equal(req.headers["x-krova-event"], "process.exited");
    assert.equal(
      verifyKrovaWebhook({
        payload: req.body,
        signature: String(req.headers["x-krova-signature"]),
        secret: SECRET,
      }).valid,
      true,
    );
  });

  test("the signature needs no python3 or openssl: sha256sum alone is enough", async () => {
    const { hook, rx } = await deliverWithout(["python3", "openssl"]);
    assert.deepEqual(hook, { delivered: true, status: 200, attempts: 1 });
    const req = rx.requests[0];
    assert.ok(req);
    assert.equal(
      verifyKrovaWebhook({
        payload: req.body,
        signature: String(req.headers["x-krova-signature"]),
        secret: SECRET,
      }).valid,
      true,
    );
  });

  test("a secret longer than the HMAC block size is hashed first, as the verifier does", async () => {
    const server = await startShellServer();
    const rx = await startReceiver();
    try {
      const shell = await server.connect();
      const long = "k".repeat(100);
      const { id } = await shell.processes.start("true", { onExit: { url: rx.url, secret: long } });
      await waitUntil(
        async () => (await shell.processes.get(id)).hook?.delivered || undefined,
        "delivery",
      );
      const req = rx.requests[0];
      assert.ok(req);
      assert.equal(
        verifyKrovaWebhook({
          payload: req.body,
          signature: String(req.headers["x-krova-signature"]),
          secret: long,
        }).valid,
        true,
      );
    } finally {
      await server.close();
      await rx.close();
    }
  });

  test("with no HTTP tool at all it logs that it gave up and never claims delivery", async () => {
    const server = await startShellServer({ withoutTools: ["curl", "wget", "python3"] });
    try {
      const shell = await server.connect();
      const { id } = await shell.processes.start("true", {
        onExit: { url: "http://127.0.0.1:1/hook" },
      });
      await waitUntil(
        () =>
          /result=gave-up/.test(readFileSync(join(procDir(server, id), "hook.log"), "utf8")) ||
          undefined,
        "the give-up line",
      );
      assert.deepEqual((await shell.processes.get(id)).hook, {
        delivered: false,
        status: null,
        attempts: 0,
      });
    } finally {
      await server.close();
    }
  });
});
