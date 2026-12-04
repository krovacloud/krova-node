import assert from "node:assert/strict";
import { execFile, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  cpSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  statSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { after, before, describe, test } from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { verifyKrovaWebhook } from "@krovacloud/webhook";
import {
  COMMAND_PRELUDE,
  COMMAND_PRELUDE_SHA256,
  HOOK_BACKOFF,
  HOOK_SENDER,
  HOOK_SENDER_SHA256,
} from "../src/process-hook-sender.js";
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

const hasPython = spawnSync("python3", ["--version"]).status === 0;
const procDir = (server: ShellServer, id: string) => join(server.home, ".krova", "proc", id);
const SECRET = "whsec_test_9f2c1d7a4b6e";
const ISO = /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ$/;
const here = dirname(fileURLToPath(import.meta.url));

describe("process exit webhook sender", () => {
  test("is the very text krova-python embeds (pinned by SHA-256)", () => {
    // Change HOOK_SENDER in both repos together, and both pins with it.
    const sha = createHash("sha256").update(Buffer.from(HOOK_SENDER, "utf8")).digest("hex");
    assert.equal(sha, HOOK_SENDER_SHA256);
    assert.equal(
      HOOK_SENDER_SHA256,
      "5ef1931fb8fa904af26964ad00d4335ce25a0363dc92107c44786cc7d70f0e4b",
    );
    assert.equal(HOOK_BACKOFF, "1 5 25");
    // The two lines put in front of the user's command, also shared with krova-python.
    const prelude = createHash("sha256").update(Buffer.from(COMMAND_PRELUDE, "utf8")).digest("hex");
    assert.equal(prelude, COMMAND_PRELUDE_SHA256);
    assert.equal(
      COMMAND_PRELUDE,
      'trap : USR1 USR2 ALRM PIPE ABRT FPE ILL SEGV\ntrap "exit \\$?" TERM INT',
    );
    assert.ok(!HOOK_SENDER.includes("@{"), "an unconverted @{ is left in the script");
  });
});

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

  const eventOf = (rx: HookReceiver, index = 0) =>
    JSON.parse(rx.requests[index]?.body ?? "{}") as ProcessExitedEvent;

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
    // The delivery id is the process id.
    assert.equal(req.headers["x-krova-delivery"], id);
    assert.equal(req.headers["user-agent"], "krova-process-hook");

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

    const event = eventOf(rx);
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
    assert.match(String(event.exitedAt), ISO);
    assert.ok(Date.parse(String(event.exitedAt)) >= Date.parse(String(event.startedAt)));
    assert.ok(typeof event.cubeHostname === "string" && event.cubeHostname.length > 0);
  });

  test("a non-zero exit code is reported as it is, and a plain exit 143 is not a signal", async () => {
    const rx = await fresh();
    const { id } = await shell.processes.start("exit 7", { onExit: { url: rx.url } });
    await delivered(id);
    const event = eventOf(rx);
    assert.equal(event.exitCode, 7);
    assert.equal(event.signal, null);
    // No name was given: null, not an empty string.
    assert.equal(event.name, null);

    const rx2 = await fresh();
    const second = await shell.processes.start("exit 143", { onExit: { url: rx2.url } });
    await delivered(second.id);
    assert.equal(eventOf(rx2).exitCode, 143);
    assert.equal(eventOf(rx2).signal, null);
  });

  test("without a secret the request is not signed and there is no secret file", async () => {
    const rx = await fresh();
    const { id } = await shell.processes.start("true", { onExit: { url: rx.url } });
    await delivered(id);
    assert.equal(rx.requests[0]?.headers["x-krova-signature"], undefined);
    assert.equal(existsSync(join(procDir(server, id), "hook")), false);
  });

  test("start writes hook.url, hook and an empty hook.log, all 0600, before the process ends", async () => {
    const rx = await fresh();
    const gate = join(server.home, "files-gate");
    const { id } = await shell.processes.start(`while [ ! -e '${gate}' ]; do sleep 0.05; done`, {
      onExit: { url: rx.url, secret: SECRET },
    });
    const dir = procDir(server, id);
    assert.equal(readFileSync(join(dir, "hook.url"), "utf8"), `${rx.url}\n`);
    assert.equal(readFileSync(join(dir, "hook"), "utf8"), SECRET);
    assert.equal(readFileSync(join(dir, "hook.log"), "utf8"), "");
    for (const f of ["hook.url", "hook", "hook.log"]) {
      assert.equal(statSync(join(dir, f)).mode & 0o777, 0o600, f);
    }
    assert.equal(rx.requests.length, 0);
    writeFileSync(gate, "");
    await delivered(id);
  });

  test("the secret and the URL are deleted once delivery is over, and hook.log stays", async () => {
    const rx = await fresh();
    const { id } = await shell.processes.start("true", { onExit: { url: rx.url, secret: SECRET } });
    await delivered(id);
    const dir = procDir(server, id);
    await waitUntil(() => !existsSync(join(dir, "hook")) || undefined, "the secret to go");
    assert.equal(existsSync(join(dir, "hook.url")), false);
    assert.equal(existsSync(join(dir, "hook.body")), false);
    assert.equal(existsSync(join(dir, "hook.msg")), false);
    assert.match(readFileSync(join(dir, "hook.log"), "utf8"), /^attempt=1 tool=curl status=200 /);
  });

  test("the secret and the URL are deleted after giving up too", { timeout: 40_000 }, async () => {
    const rx = await fresh();
    rx.respond = () => ({ status: 500 });
    const { id } = await shell.processes.start("true", { onExit: { url: rx.url, secret: SECRET } });
    const dir = procDir(server, id);
    await waitUntil(
      () => /^gave_up /m.test(readFileSync(join(dir, "hook.log"), "utf8")) || undefined,
      "the give-up line",
    );
    await waitUntil(() => !existsSync(join(dir, "hook")) || undefined, "the secret to go");
    assert.equal(existsSync(join(dir, "hook.url")), false);
  });

  test("kill TERM names the signal and exits 143", async () => {
    const rx = await fresh();
    const { id } = await shell.processes.start("sleep 30", {
      onExit: { url: rx.url, secret: SECRET },
    });
    assert.equal(await shell.processes.kill(id, "TERM"), true);
    await delivered(id);
    const event = eventOf(rx);
    assert.equal(event.exitCode, 143);
    assert.equal(event.signal, "TERM");
    assert.equal(readFileSync(join(procDir(server, id), "signal"), "utf8"), "TERM\n");
  });

  test("kill KILL still sends the webhook, with signal KILL and exit code 137", async () => {
    const rx = await fresh();
    const { id } = await shell.processes.start("sleep 30", {
      onExit: { url: rx.url, secret: SECRET },
    });
    assert.equal(await shell.processes.kill(id, "KILL"), true);
    await delivered(id);
    const event = eventOf(rx);
    assert.equal(event.exitCode, 137);
    assert.equal(event.signal, "KILL");
    assert.equal(
      verifyKrovaWebhook({
        payload: rx.requests[0]?.body ?? "",
        signature: String(rx.requests[0]?.headers["x-krova-signature"]),
        secret: SECRET,
      }).valid,
      true,
    );
    const info = await shell.processes.get(id);
    assert.equal(info.running, false);
    assert.equal(info.exitCode, 137);
  });

  test("kill USR1 is lethal too: exit code 138 and the signal named", async () => {
    const rx = await fresh();
    const { id } = await shell.processes.start("sleep 30", { onExit: { url: rx.url } });
    assert.equal(await shell.processes.kill(id, "USR1"), true);
    await delivered(id);
    assert.equal(eventOf(rx).exitCode, 138);
    assert.equal(eventOf(rx).signal, "USR1");
  });

  test("every lethal signal but KILL leaves the wrapper alive, so it records the command's own exit", async () => {
    for (const [sig, code] of [
      ["ALRM", 142],
      ["PIPE", 141],
      ["USR2", 140],
    ] as const) {
      const rx = await fresh();
      const { id } = await shell.processes.start("sleep 30", { onExit: { url: rx.url } });
      assert.equal(await shell.processes.kill(id, sig), true);
      await delivered(id);
      assert.equal(eventOf(rx).exitCode, code, sig);
      assert.equal(eventOf(rx).signal, sig, sig);
    }
  });

  // A real program that handles signals, started as `python3 <script>`. dash does not exec the inner
  // `sh -c`, so a shell sits between the wrapper and the program, and a signal sent to the group used
  // to kill that shell: the process read as ended while the program kept running (orphaned).
  const pyTest = hasPython ? test : test.skip;
  const handler = (name: string, body: string) => {
    const script = join(server.home, `${name}.py`);
    const state = join(server.home, name);
    writeFileSync(
      script,
      [
        "import os, signal, sys, time",
        "state, gate = sys.argv[1], sys.argv[2]",
        "def note(text):",
        '    with open(state + ".log", "a") as f:',
        '        f.write(text + "\\n")',
        body,
        'open(state + ".pid", "w").write(str(os.getpid()))',
        "while not os.path.exists(gate):",
        "    time.sleep(0.05)",
        'note("done")',
        "",
      ].join("\n"),
    );
    const gate = `${state}.gate`;
    return {
      command: ["python3", script, state, gate],
      gate,
      log: () => (existsSync(`${state}.log`) ? readFileSync(`${state}.log`, "utf8") : ""),
      pid: () => Number(readFileSync(`${state}.pid`, "utf8")),
      ready: () => waitUntil(() => existsSync(`${state}.pid`) || undefined, "the program to start"),
    };
  };
  // Running, not gone and not a zombie (a killed orphan stays a zombie where PID 1 does not reap).
  const alive = (pid: number) => {
    try {
      const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
      return stat.slice(stat.lastIndexOf(")") + 2, stat.lastIndexOf(")") + 3) !== "Z";
    } catch {
      return false;
    }
  };

  pyTest(
    "a program that handles USR1 is not orphaned: it keeps being tracked and signaled",
    async () => {
      const rx = await fresh();
      const prog = handler("usr1", 'signal.signal(signal.SIGUSR1, lambda *a: note("usr1"))');
      const { id } = await shell.processes.start(prog.command, { onExit: { url: rx.url } });
      await prog.ready();
      assert.equal(await shell.processes.kill(id, "USR1"), true);
      await waitUntil(() => prog.log().includes("usr1") || undefined, "the handler to run");
      await new Promise((r) => setTimeout(r, 500));
      const info = await shell.processes.get(id);
      assert.equal(info.running, true, "the process reads as ended while its program still runs");
      assert.equal(info.exitCode, null);
      assert.equal(alive(prog.pid()), true);
      assert.equal(rx.requests.length, 0);
      await assert.rejects(shell.processes.remove(id), ProcessRunningError);
      // Signaled again, it handles it again: the program is still the one receiving signals.
      assert.equal(await shell.processes.kill(id, "USR1"), true);
      await waitUntil(() => prog.log().split("usr1").length > 2 || undefined, "a second USR1");
      writeFileSync(prog.gate, "");
      await delivered(id);
      assert.equal(eventOf(rx).exitCode, 0);
      assert.equal(eventOf(rx).signal, "USR1");
    },
  );

  pyTest("a program that handles TERM gracefully is tracked until it has finished", async () => {
    const rx = await fresh();
    const prog = handler(
      "term",
      [
        "def graceful(*a):",
        '    note("term")',
        "    time.sleep(1)",
        '    note("cleaned up")',
        "    sys.exit(0)",
        "signal.signal(signal.SIGTERM, graceful)",
      ].join("\n"),
    );
    const { id } = await shell.processes.start(prog.command, { onExit: { url: rx.url } });
    await prog.ready();
    assert.equal(await shell.processes.kill(id, "TERM"), true);
    await waitUntil(() => prog.log().includes("term") || undefined, "the handler to run");
    // The clean-up takes a second; until it ends, the process is still running and no webhook is sent.
    const mid = await shell.processes.get(id);
    assert.equal(mid.running, true, "reads as ended while the program is still cleaning up");
    assert.equal(rx.requests.length, 0);
    await delivered(id);
    assert.match(prog.log(), /cleaned up/);
    assert.equal(alive(prog.pid()), false);
    assert.equal(eventOf(rx).exitCode, 0);
    assert.equal(eventOf(rx).signal, "TERM");
  });

  pyTest("a program that ignores TERM stays running, and KILL then ends it with 137", async () => {
    const rx = await fresh();
    const prog = handler("ign", "signal.signal(signal.SIGTERM, signal.SIG_IGN)");
    const { id } = await shell.processes.start(prog.command, { onExit: { url: rx.url } });
    await prog.ready();
    assert.equal(await shell.processes.kill(id, "TERM"), true);
    await new Promise((r) => setTimeout(r, 700));
    assert.equal((await shell.processes.get(id)).running, true);
    assert.equal(alive(prog.pid()), true);
    assert.equal(await shell.processes.kill(id, "KILL"), true);
    await delivered(id);
    assert.equal(eventOf(rx).exitCode, 137);
    assert.equal(eventOf(rx).signal, "KILL");
    assert.equal(alive(prog.pid()), false);
  });

  test("TERM still stops a shell command that loops on its own, with exit code 143", async () => {
    const rx = await fresh();
    const { id } = await shell.processes.start("while :; do sleep 0.1; done", {
      onExit: { url: rx.url },
    });
    assert.equal(await shell.processes.kill(id, "TERM"), true);
    const info = await shell.processes.wait(id, { timeoutMs: 10_000 });
    assert.equal(info.exitCode, 143);
    await delivered(id);
    assert.equal(eventOf(rx).signal, "TERM");
  });

  test("a signal the command handles leaves it running: no exit, no webhook, remove refuses", async () => {
    const rx = await fresh();
    const gate = join(server.home, "usr1-gate");
    const marker = join(server.home, "usr1-marker");
    const { id } = await shell.processes.start(
      `trap 'echo got >> ${marker}' USR1; while [ ! -e '${gate}' ]; do sleep 0.05; done`,
      { onExit: { url: rx.url } },
    );
    assert.equal(await shell.processes.kill(id, "USR1"), true);
    await waitUntil(() => existsSync(marker) || undefined, "the handler to run");
    const info = await shell.processes.get(id);
    assert.equal(info.running, true);
    assert.equal(info.exitCode, null);
    assert.equal(rx.requests.length, 0);
    await assert.rejects(shell.processes.remove(id), ProcessRunningError);
    // It ends on its own later; the signal file says what was last requested.
    writeFileSync(gate, "");
    await delivered(id);
    assert.equal(eventOf(rx).exitCode, 0);
    assert.equal(eventOf(rx).signal, "USR1");
  });

  test("a kill that finds the process already gone writes no signal file", async () => {
    const { id } = await shell.processes.start("true");
    await shell.processes.wait(id, { timeoutMs: 10_000 });
    assert.equal(await shell.processes.kill(id, "TERM"), false);
    assert.equal(existsSync(join(procDir(server, id), "signal")), false);
  });

  test("kill HUP is ignored by the process, so it records nothing and sends nothing", async () => {
    const rx = await fresh();
    const { id } = await shell.processes.start("sleep 3", { onExit: { url: rx.url } });
    assert.equal(await shell.processes.kill(id, "HUP"), true);
    assert.equal(existsSync(join(procDir(server, id), "signal")), false);
    await delivered(id);
    assert.equal(eventOf(rx).signal, null);
    assert.equal(eventOf(rx).exitCode, 0);
  });

  test("the webhook is sent after the exit file is written", async () => {
    const rx = await fresh();
    const seen: boolean[] = [];
    rx.respond = (req) => {
      // The process id is the delivery id, so this works even if the request beats start() home.
      const id = String(req.headers["x-krova-delivery"]);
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

  test("a 500 is retried, and a later 200 counts as delivered", async () => {
    const rx = await fresh();
    rx.respond = (_req, index) => ({ status: index === 0 ? 500 : 200 });
    const { id } = await shell.processes.start("true", { onExit: { url: rx.url, secret: SECRET } });
    const hook = await delivered(id);
    assert.deepEqual(hook, { delivered: true, status: 200, attempts: 2 });
    assert.equal(rx.requests.length, 2);
    // Both attempts carry the same delivery id and a signature that verifies.
    assert.equal(rx.requests[0]?.headers["x-krova-delivery"], id);
    assert.equal(rx.requests[1]?.headers["x-krova-delivery"], id);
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
    assert.equal(log.length, 2);
    assert.match(log[0] ?? "", /^attempt=1 tool=curl status=500 at=\d+$/);
    assert.match(log[1] ?? "", /^attempt=2 tool=curl status=200 at=\d+$/);
  });

  test("it gives up after 3 attempts and logs it", { timeout: 40_000 }, async () => {
    const rx = await fresh();
    rx.respond = () => ({ status: 500 });
    const { id } = await shell.processes.start("true", { onExit: { url: rx.url } });
    const hook = await delivered(id);
    assert.deepEqual(hook, { delivered: false, status: 500, attempts: 3 });
    const log = await waitUntil(() => {
      const lines = readFileSync(join(procDir(server, id), "hook.log"), "utf8")
        .trim()
        .split("\n");
      return lines.length === 4 ? lines : undefined;
    }, "the give-up line");
    assert.match(log[3] ?? "", /^gave_up at=\d+$/);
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

  test("an unreachable URL logs attempts with status -", { timeout: 40_000 }, async () => {
    const rx = await fresh();
    const dead = rx.url;
    await rx.close();
    receiver = await startReceiver(); // keep the later `after` happy
    const { id } = await shell.processes.start("true", { onExit: { url: dead } });
    const hook = await delivered(id);
    assert.deepEqual(hook, { delivered: false, status: null, attempts: 3 });
    assert.match(
      readFileSync(join(procDir(server, id), "hook.log"), "utf8"),
      /^attempt=1 tool=curl status=- at=\d+$/m,
    );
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

  test("remove refuses only while a delivery can still be under way: no 2xx, no gave_up, exit under 120 s old", async () => {
    // A process that exited with a hook but whose sender never ran (or died): nothing in hook.log.
    const { id } = await shell.processes.start("true");
    await shell.processes.wait(id, { timeoutMs: 10_000 });
    const dir = procDir(server, id);
    const log = join(dir, "hook.log");
    const ago = (seconds: number) => {
      const at = Date.now() / 1000 - seconds;
      utimesSync(join(dir, "exit"), at, at);
    };
    const refused = () => assert.rejects(shell.processes.remove(id), ProcessRunningError);

    writeFileSync(log, "");
    ago(5);
    await refused();
    // One failed attempt and the retry still to come: still delivering.
    writeFileSync(log, "attempt=1 tool=curl status=500 at=1796400001\n");
    await refused();
    // A dead sender cannot block remove forever: past 120 s it is allowed.
    ago(121);
    // And the log of a finished delivery frees it at once, whatever the age.
    for (const done of [
      "attempt=1 tool=curl status=204 at=1796400001\n",
      "attempt=1 tool=curl status=500 at=1796400001\ngave_up at=1796400002\n",
    ]) {
      const again = await shell.processes.start("true");
      await shell.processes.wait(again.id, { timeoutMs: 10_000 });
      const againDir = procDir(server, again.id);
      writeFileSync(join(againDir, "hook.log"), done);
      await shell.processes.remove(again.id);
      assert.equal(existsSync(againDir), false, done);
    }
    await shell.processes.remove(id);
    assert.equal(existsSync(dir), false);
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

  test("hook state is read from hook.log, in the format the sender and the Python SDK write", async () => {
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
        "attempt=1 tool=python3 status=503 at=1796400001",
        "attempt=2 tool=python3 status=204 at=1796400002",
        "",
      ].join("\n"),
    );
    assert.deepEqual((await shell.processes.get(id)).hook, {
      delivered: true,
      status: 204,
      attempts: 2,
    });
    writeFileSync(
      log,
      [
        "attempt=1 tool=curl status=- at=1796400001",
        "attempt=2 tool=curl status=404 at=1796400002",
        "gave_up at=1796400003",
        "",
      ].join("\n"),
    );
    assert.deepEqual((await shell.processes.get(id)).hook, {
      delivered: false,
      status: 404,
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
      // Any @ in the authority, as krova-python refuses: a bare user, an empty one, and the
      // look-alike that sends the request to the host after the @.
      "https://user@example.com/hook",
      "https://@example.com/hook",
      "https://example.com@evil.example/hook",
      "http://user@localhost:1/hook",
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
    const url = "https://example.com/h";
    for (const secret of ["", "a\0b", "k".repeat(4097), "é".repeat(2049)]) {
      await assert.rejects(
        shell.processes.start("true", { onExit: { url, secret } }),
        TypeError,
        `secret of ${secret.length} characters`,
      );
    }
    assert.equal(server.commands.length, count);
  });

  test("https and http to localhost or 127.0.0.1 are accepted by the check, and a 4096-byte secret is too", async () => {
    // Nothing listens on these ports; the process still starts, and the delivery just fails later.
    for (const url of [
      "https://example.com/hook?x=1",
      "http://localhost:1/hook",
      "http://127.0.0.1:1/hook",
    ]) {
      const { id } = await shell.processes.start("sleep 30", { onExit: { url } });
      await shell.processes.kill(id, "KILL");
    }
    const big = await shell.processes.start("sleep 30", {
      onExit: { url: "http://127.0.0.1:1/hook", secret: "é".repeat(2048) },
    });
    assert.equal(statSync(join(procDir(server, big.id), "hook")).size, 4096);
    await shell.processes.kill(big.id, "KILL");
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

  const verified = (req: { body: string; headers: Record<string, unknown> }, secret = SECRET) =>
    verifyKrovaWebhook({
      payload: req.body,
      signature: String(req.headers["x-krova-signature"]),
      secret,
    }).valid;

  // Run one process with a hook on a Cube built from `options`, and return what happened once the
  // sender is done: it delivered (a 2xx line) or gave up.
  const runHook = async (
    options: Parameters<typeof startShellServer>[0],
    hook: { secret?: string; query?: string; before?: (home: string) => void } = {},
  ) => {
    const server = await startShellServer(options);
    const rx = await startReceiver();
    try {
      hook.before?.(server.home);
      const shell = await server.connect();
      const { id } = await shell.processes.start("true", {
        onExit: {
          url: `${rx.url}${hook.query ?? ""}`,
          ...(hook.secret === undefined ? {} : { secret: hook.secret }),
        },
      });
      const log = join(procDir(server, id), "hook.log");
      const text = await waitUntil(() => {
        const t = existsSync(log) ? readFileSync(log, "utf8") : "";
        return /status=2\d\d |^gave_up /m.test(t) ? t : undefined;
      }, "the sender to finish");
      return {
        rx,
        text,
        info: await shell.processes.get(id),
        wgetCalled: existsSync(join(server.home, "wget-called")),
      };
    } finally {
      await server.close();
      await rx.close();
    }
  };

  test("curl ignores ~/.curlrc and does not glob the URL", async () => {
    const { rx, text } = await runHook(
      {},
      {
        // A curlrc that would corrupt the status curl prints, and a URL curl would try to expand.
        before: (home) => writeFileSync(join(home, ".curlrc"), 'write-out = "JUNK"\n'),
        query: "?a[]=1&b={x,y}",
      },
    );
    assert.match(text, /^attempt=1 tool=curl status=200 at=\d+$/m);
    assert.equal(rx.requests.length, 1);
    assert.equal(rx.requests[0]?.url, "/hook?a[]=1&b={x,y}");
  });

  test("a wget that is not GNU Wget is never used: python3 takes over, or tool=none", async () => {
    // BusyBox wget has no --version and cannot refuse redirects; this one only says what it is.
    const busybox = `case "$1" in --version) echo "BusyBox v1.36.1 multi-call binary" >&2; exit 1;; esac; echo called >> "$HOME/wget-called"; exit 1`;
    const withPython = await runHook(
      { withoutTools: ["curl"], fakeTools: { wget: busybox } },
      { secret: SECRET },
    );
    assert.match(withPython.text, /^attempt=1 tool=python3 status=200 /m);
    assert.equal(withPython.wgetCalled, false);

    const without = await runHook(
      { withoutTools: ["curl", "python3"], fakeTools: { wget: busybox } },
      { secret: SECRET },
    );
    assert.match(without.text, /^attempt=1 tool=none status=- at=\d+$/m);
    assert.match(without.text, /^gave_up at=\d+$/m);
    assert.equal(without.wgetCalled, false);
    assert.equal(without.rx.requests.length, 0);
  });

  test("GNU Wget is still used when it says so", async () => {
    const { text, rx } = await runHook({ withoutTools: ["curl", "python3"] }, { secret: SECRET });
    assert.match(text, /^attempt=1 tool=wget status=200 /m);
    assert.equal(rx.requests.length, 1);
  });

  test("with a secret and no od, sha256sum or date the sender sends nothing and says why", async () => {
    for (const missing of ["od", "sha256sum"]) {
      const { text, rx, info } = await runHook({ withoutTools: [missing] }, { secret: SECRET });
      assert.equal(rx.requests.length, 0, missing);
      const lines = text.trim().split("\n");
      assert.equal(lines.length, 2, missing);
      assert.match(
        lines[0] ?? "",
        new RegExp(`^attempt=1 tool=none status=- at=\\d+ reason=missing_${missing}$`),
      );
      assert.match(lines[1] ?? "", /^gave_up at=\d+$/);
      // The reader still understands it: one attempt, no status, not delivered.
      assert.deepEqual(info.hook, { delivered: false, status: null, attempts: 1 });
    }
  });

  test("without a secret the sender needs neither od nor sha256sum", async () => {
    const { rx, text } = await runHook({ withoutTools: ["od", "sha256sum"] });
    assert.match(text, /^attempt=1 tool=curl status=200 /m);
    assert.equal(rx.requests[0]?.headers["x-krova-signature"], undefined);
  });

  test("python3 is used when curl and wget are missing, and the signature still verifies", async () => {
    const { hook, rx, log } = await deliverWithout(["curl", "wget"]);
    assert.deepEqual(hook, { delivered: true, status: 200, attempts: 1 });
    assert.match(log, /tool=python3/);
    const req = rx.requests[0];
    assert.ok(req);
    assert.equal(req.headers["x-krova-event"], "process.exited");
    assert.equal(verified(req), true);
  });

  test("wget is used when curl is missing, and the signature still verifies", async () => {
    // The sender takes whichever of curl, wget and python3 it finds, in that order.
    const { hook, rx, log } = await deliverWithout(["curl"]);
    assert.deepEqual(hook, { delivered: true, status: 200, attempts: 1 });
    assert.match(log, /tool=wget/);
    const req = rx.requests[0];
    assert.ok(req);
    assert.equal(req.method, "POST");
    assert.equal(req.headers["content-type"], "application/json");
    assert.equal(verified(req), true);
  });

  test("the signature needs no python3 or openssl: sha256sum alone is enough", async () => {
    const { hook, rx } = await deliverWithout(["python3", "openssl"]);
    assert.deepEqual(hook, { delivered: true, status: 200, attempts: 1 });
    const req = rx.requests[0];
    assert.ok(req);
    assert.equal(verified(req), true);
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
      assert.equal(verified(req, long), true);
    } finally {
      await server.close();
      await rx.close();
    }
  });

  test("with no HTTP tool at all it logs tool=none, gives up, and never claims delivery", async () => {
    const server = await startShellServer({ withoutTools: ["curl", "wget", "python3"] });
    try {
      const shell = await server.connect();
      const { id } = await shell.processes.start("true", {
        onExit: { url: "http://127.0.0.1:1/hook" },
      });
      const log = join(procDir(server, id), "hook.log");
      await waitUntil(
        () => /^gave_up at=\d+$/m.test(readFileSync(log, "utf8")) || undefined,
        "the give-up line",
      );
      const lines = readFileSync(log, "utf8").trim().split("\n");
      assert.equal(lines.length, 2);
      assert.match(lines[0] ?? "", /^attempt=1 tool=none status=- at=\d+$/);
      assert.deepEqual((await shell.processes.get(id)).hook, {
        delivered: false,
        status: null,
        attempts: 1,
      });
    } finally {
      await server.close();
    }
  });
});

// A process directory that krova-python's own scripts wrote (tests/fixtures/python-proc, made by
// running the START wrapper, a TERM kill and the sender from krova-python#13 in a container),
// read by this SDK and fed to the sender, so the two SDKs agree on the files.
describe("process directories written by the Python SDK", {
  skip: hasSetsid ? false : "needs setsid (Linux)",
}, () => {
  const EXITED = "p00000000a001";
  const KILLED = "p00000000a002";
  const fixtures = join(here, "fixtures", "python-proc");
  const STARTED = Date.parse("2026-12-04T10:00:00Z") / 1000;
  let server: ShellServer;
  let shell: CubeShell;

  before(async () => {
    server = await startShellServer();
    shell = await server.connect();
    mkdirSync(join(server.home, ".krova"), { recursive: true });
    cpSync(fixtures, join(server.home, ".krova", "proc"), { recursive: true });
    for (const id of [EXITED, KILLED]) {
      const dir = procDir(server, id);
      utimesSync(join(dir, "pid"), STARTED, STARTED);
      utimesSync(join(dir, "exit"), STARTED + 5, STARTED + 5);
    }
  });

  after(async () => {
    await server.close();
  });

  test("get reads the pid, exit, name and hook.log the Python scripts wrote", async () => {
    assert.deepEqual(await shell.processes.get(EXITED), {
      id: EXITED,
      name: "py exit three",
      pid: 480,
      running: false,
      exitCode: 3,
      startedAt: "2026-12-04T10:00:00.000Z",
      hook: { delivered: false, status: null, attempts: 3 },
    });
    const killed = await shell.processes.get(KILLED);
    assert.equal(killed.exitCode, 143);
    assert.equal(killed.running, false);
    assert.equal(killed.name, "py killed");
  });

  test("list shows both, and logs reads their output", async () => {
    const all = await shell.processes.list();
    assert.deepEqual(all.map((p) => p.id).sort(), [EXITED, KILLED]);
    assert.equal((await shell.processes.logs(EXITED)).text, "hello\n");
    assert.equal((await shell.processes.logs(EXITED, { stream: "err" })).text, "oops\n");
  });

  test("the sender builds the payload from the files Python wrote, and the signature verifies", async () => {
    // Run the sender on a copy of the directory, pointed at a local receiver.
    const rx = await startReceiver();
    try {
      const copy = join(server.home, "sender-copy", KILLED);
      mkdirSync(dirname(copy), { recursive: true });
      cpSync(procDir(server, KILLED), copy, { recursive: true });
      writeFileSync(join(copy, "hook.url"), `${rx.url}\n`);
      writeFileSync(join(copy, "hook"), "fixture-secret-value", { mode: 0o600 });
      utimesSync(join(copy, "pid"), STARTED, STARTED);
      utimesSync(join(copy, "exit"), STARTED + 5, STARTED + 5);
      await promisify(execFile)("sh", ["-c", HOOK_SENDER, "krova-hook", copy, "1 5 25"]);
      const req = rx.requests[0];
      assert.ok(req);
      assert.equal(req.headers["x-krova-delivery"], KILLED);
      assert.equal(
        verifyKrovaWebhook({
          payload: req.body,
          signature: String(req.headers["x-krova-signature"]),
          secret: "fixture-secret-value",
        }).valid,
        true,
      );
      const event = JSON.parse(req.body) as ProcessExitedEvent;
      assert.equal(event.processId, KILLED);
      assert.equal(event.name, "py killed");
      assert.equal(event.exitCode, 143);
      assert.equal(event.signal, "TERM");
      assert.equal(event.startedAt, "2026-12-04T10:00:00Z");
      assert.equal(event.exitedAt, "2026-12-04T10:00:05Z");
    } finally {
      await rx.close();
    }
  });
});
