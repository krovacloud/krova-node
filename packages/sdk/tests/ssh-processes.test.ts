import assert from "node:assert/strict";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, test } from "node:test";
import {
  assertProcessId,
  CubeProcesses,
  type CubeShell,
  ProcessNotFoundError,
  ProcessRunningError,
  RunTimeoutError,
  SshError,
  WaitTimeoutError,
} from "../src/ssh.js";
import { type ShellServer, startShellServer } from "./helpers/shell-server.js";

// Background processes over a real /bin/sh behind an in-process ssh2 server.
// They need `setsid` (util-linux), which macOS does not have, so run this file
// on Linux or in a container.
const hasSetsid = ["/usr/bin/setsid", "/bin/setsid", "/usr/local/bin/setsid"].some((p) =>
  existsSync(p),
);

const procDir = (server: ShellServer, id: string) => join(server.home, ".krova", "proc", id);
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
// A well-formed id that no test ever starts.
const MISSING_ID = "p000000000000";

describe("processes", { skip: hasSetsid ? false : "needs setsid (Linux)" }, () => {
  let server: ShellServer;
  let shell: CubeShell;

  before(async () => {
    server = await startShellServer();
    shell = await server.connect();
  });

  after(async () => {
    await server.close();
  });

  // A process that must be caught mid-run waits for a file the test creates, so the
  // result does not depend on how fast the machine is.
  const gate = (name: string) => join(server.home, name);
  const waitFor = (file: string) => `while [ ! -e '${file}' ]; do sleep 0.05; done`;

  test("start returns an id made of [a-z0-9-] and the pid, and writes the files the Python SDK reads too", async () => {
    const { id, pid } = await shell.processes.start("echo hello; echo oops >&2", {
      name: "greeter",
    });
    assert.match(id, /^p[0-9a-f]{12}$/);
    assert.ok(Number.isInteger(pid) && pid > 0);
    await shell.processes.wait(id, { timeoutMs: 10_000 });
    const dir = procDir(server, id);
    assert.equal(readFileSync(join(dir, "out"), "utf8"), "hello\n");
    assert.equal(readFileSync(join(dir, "err"), "utf8"), "oops\n");
    assert.equal(readFileSync(join(dir, "pid"), "utf8").trim(), String(pid));
    assert.equal(readFileSync(join(dir, "exit"), "utf8").trim(), "0");
    assert.equal(readFileSync(join(dir, "name"), "utf8").trim(), "greeter");
    // The start time is the pid file's modification time; there is no file of its own for it.
    assert.equal(existsSync(join(dir, "started")), false);
    const [info] = (await shell.processes.list()).filter((p) => p.id === id);
    assert.equal(
      Date.parse(info?.startedAt ?? ""),
      Math.floor(statSync(join(dir, "pid")).mtimeMs / 1000) * 1000,
    );
  });

  test("the process directory and its parent are private (mode 0700)", async () => {
    const { id } = await shell.processes.start("true");
    assert.equal(statSync(procDir(server, id)).mode & 0o777, 0o700);
    assert.equal(statSync(join(server.home, ".krova", "proc")).mode & 0o777, 0o700);
    await shell.processes.wait(id, { timeoutMs: 10_000 });
  });

  test("a process survives the SSH connection and a new connection can read it", async () => {
    const flag = gate("survive-gate");
    const first = await server.connect();
    const { id } = await first.processes.start(`${waitFor(flag)}; echo survived`);
    await first.close();
    const second = await server.connect();
    const [info] = (await second.processes.list()).filter((p) => p.id === id);
    assert.equal(info?.running, true);
    writeFileSync(flag, "");
    const done = await second.processes.wait(id, { timeoutMs: 10_000 });
    assert.equal(done.running, false);
    assert.equal(done.exitCode, 0);
    assert.equal((await second.processes.logs(id)).text, "survived\n");
    await second.close();
  });

  test("list reports name, pid, state, exit code and start time", async () => {
    const { id, pid } = await shell.processes.start("sleep 30", { name: "napper" });
    const exited = await shell.processes.start("exit 3", { name: "quitter" });
    await shell.processes.wait(exited.id, { timeoutMs: 10_000 });
    const all = await shell.processes.list();
    const running = all.find((p) => p.id === id);
    const quit = all.find((p) => p.id === exited.id);
    assert.equal(running?.name, "napper");
    assert.equal(running?.pid, pid);
    assert.equal(running?.running, true);
    assert.equal(running?.exitCode, null);
    assert.ok(
      Math.abs(Date.parse(running?.startedAt ?? "") - Date.now()) < 60_000,
      "startedAt is an ISO time near now",
    );
    assert.match(running?.startedAt ?? "", /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(\.\d+)?Z$/);
    assert.equal(quit?.running, false);
    assert.equal(quit?.exitCode, 3);
    assert.equal(quit?.name, "quitter");
    await shell.processes.kill(id, "KILL");
  });

  test("get returns one process, and list is oldest first", async () => {
    const a = await shell.processes.start("sleep 30");
    await sleep(1100);
    const b = await shell.processes.start("sleep 30");
    const got = await shell.processes.get(b.id);
    assert.equal(got.id, b.id);
    assert.equal(got.running, true);
    const ids = (await shell.processes.list()).map((p) => p.id);
    assert.ok(ids.indexOf(a.id) < ids.indexOf(b.id), "the older process is listed first");
    await assert.rejects(shell.processes.get(MISSING_ID), ProcessNotFoundError);
    await assert.rejects(shell.processes.get("../x"), TypeError);
    await shell.processes.kill(a.id, "KILL");
    await shell.processes.kill(b.id, "KILL");
  });

  test("list is empty on a Cube that never started a process", async () => {
    const fresh = await startShellServer();
    try {
      const s = await fresh.connect();
      assert.deepEqual(await s.processes.list(), []);
    } finally {
      await fresh.close();
    }
  });

  test("logs reads stdout and stderr and resumes from a byte offset", async () => {
    const { id } = await shell.processes.start("printf abc; sleep 0.3; printf def; printf bad >&2");
    await shell.processes.wait(id, { timeoutMs: 10_000 });
    const all = await shell.processes.logs(id);
    assert.deepEqual(all, { text: "abcdef", offset: 6 });
    const rest = await shell.processes.logs(id, { offset: 3 });
    assert.deepEqual(rest, { text: "def", offset: 6 });
    const none = await shell.processes.logs(id, { offset: 6 });
    assert.deepEqual(none, { text: "", offset: 6 });
    const err = await shell.processes.logs(id, { stream: "err" });
    assert.deepEqual(err, { text: "bad", offset: 3 });
  });

  test("logs holds back half of a multi-byte character and returns it with the next read", async () => {
    const flag = gate("utf8-gate");
    const { id } = await shell.processes.start(
      `printf 'a\\303'; ${waitFor(flag)}; printf '\\251b'`,
    );
    let first = await shell.processes.logs(id);
    for (let i = 0; i < 100 && first.offset === 0; i++) {
      await sleep(50);
      first = await shell.processes.logs(id);
    }
    assert.deepEqual(first, { text: "a", offset: 1 });
    writeFileSync(flag, "");
    await shell.processes.wait(id, { timeoutMs: 10_000 });
    const second = await shell.processes.logs(id, { offset: first.offset });
    assert.deepEqual(second, { text: "éb", offset: 4 });
  });

  test("logs limitBytes caps one read and the offset continues after it", async () => {
    const { id } = await shell.processes.start("printf 0123456789");
    await shell.processes.wait(id, { timeoutMs: 10_000 });
    const a = await shell.processes.logs(id, { limitBytes: 4 });
    assert.deepEqual(a, { text: "0123", offset: 4 });
    const b = await shell.processes.logs(id, { offset: a.offset });
    assert.deepEqual(b, { text: "456789", offset: 10 });
  });

  test("logs with follow yields output while the process runs, and ends after it exits", {
    timeout: 30_000,
  }, async () => {
    // The process cannot print its second line until the test has seen the first one,
    // so this passes only if follow yields while the process is still running.
    const flag = gate("follow-gate");
    const { id } = await shell.processes.start(
      `echo line1; ${waitFor(flag)}; echo line2; printf end`,
    );
    const chunks: string[] = [];
    let last = 0;
    for await (const chunk of shell.processes.logs(id, { follow: true })) {
      chunks.push(chunk.text);
      last = chunk.offset;
      if (chunk.text.includes("line1")) writeFileSync(flag, "");
    }
    assert.equal(chunks[0], "line1\n");
    assert.equal(chunks.join(""), "line1\nline2\nend");
    assert.equal(last, 15);
    // Once the generator ends the process has exited.
    assert.equal((await shell.processes.wait(id)).running, false);
  });

  test("logs with follow resumes from an offset", async () => {
    const { id } = await shell.processes.start("printf abc; sleep 0.3; printf def");
    const chunks: string[] = [];
    for await (const chunk of shell.processes.logs(id, { follow: true, offset: 2 })) {
      chunks.push(chunk.text);
    }
    assert.equal(chunks.join(""), "cdef");
  });

  test("logs with follow ends at once on a process that already exited", async () => {
    const { id } = await shell.processes.start("printf done");
    await shell.processes.wait(id, { timeoutMs: 10_000 });
    const chunks: string[] = [];
    for await (const chunk of shell.processes.logs(id, { follow: true })) chunks.push(chunk.text);
    assert.equal(chunks.join(""), "done");
  });

  test("wait returns the exit code and rejects on timeout", async () => {
    const quick = await shell.processes.start("exit 7");
    const info = await shell.processes.wait(quick.id, { timeoutMs: 10_000 });
    assert.equal(info.exitCode, 7);
    assert.equal(info.running, false);
    const slow = await shell.processes.start("sleep 30");
    await assert.rejects(
      shell.processes.wait(slow.id, { timeoutMs: 600 }),
      (err: unknown) => err instanceof WaitTimeoutError && err.timeoutMs === 600,
    );
    await shell.processes.kill(slow.id, "KILL");
  });

  test("kill stops the process and its children and reports the signal as exit code 128+n", async () => {
    const { id } = await shell.processes.start("sleep 30 & sleep 30; wait");
    assert.equal(await shell.processes.kill(id), true);
    const info = await shell.processes.wait(id, { timeoutMs: 10_000 });
    assert.equal(info.running, false);
    assert.equal(info.exitCode, 143);
    // Nothing is left running in that process group.
    assert.equal(await shell.processes.kill(id), false);
  });

  test("kill with KILL records exit code 137, as a shell reports it", async () => {
    const { id } = await shell.processes.start("sleep 30");
    assert.equal(await shell.processes.kill(id, "KILL"), true);
    const info = await shell.processes.wait(id, { timeoutMs: 10_000 });
    assert.equal(info.running, false);
    assert.equal(info.exitCode, 137);
  });

  test("kill takes a SIG prefix and refuses a bad signal before sending anything", async () => {
    const { id } = await shell.processes.start("sleep 30");
    const count = server.commands.length;
    for (const bad of ["", "TERM; rm -rf /", "$(id)", "9", "-9", "a b"]) {
      await assert.rejects(shell.processes.kill(id, bad), TypeError, bad);
    }
    assert.equal(server.commands.length, count);
    assert.equal(await shell.processes.kill(id, "SIGTERM"), true);
  });

  test("remove refuses a running process, then deletes a finished one", async () => {
    const { id } = await shell.processes.start("sleep 30");
    await assert.rejects(shell.processes.remove(id), ProcessRunningError);
    assert.ok(existsSync(procDir(server, id)));
    await shell.processes.kill(id, "KILL");
    await shell.processes.remove(id);
    assert.equal(existsSync(procDir(server, id)), false);
    assert.equal(
      (await shell.processes.list()).some((p) => p.id === id),
      false,
    );
  });

  test("an unknown id is ProcessNotFoundError for logs, wait, kill and remove", async () => {
    const id = MISSING_ID;
    await assert.rejects(shell.processes.logs(id), ProcessNotFoundError);
    await assert.rejects(shell.processes.wait(id), ProcessNotFoundError);
    await assert.rejects(shell.processes.kill(id), ProcessNotFoundError);
    await assert.rejects(shell.processes.remove(id), ProcessNotFoundError);
  });

  test("an id that is not p plus 12 hex digits is refused before any command is sent", async () => {
    const count = server.commands.length;
    const bad = [
      "abc-123",
      "0",
      "no-such-process",
      "p0123456789a",
      "p0123456789abc",
      "p0123456789ag",
      "P0123456789ab",
      "q0123456789ab",
      "",
      "../x",
      "a/b",
      "A",
      "-rf",
      "a b",
      "a;b",
      "$(id)",
      "a'b",
      "a\nb",
      ".",
      "..",
      "x".repeat(64),
    ];
    for (const id of bad) {
      assert.throws(() => assertProcessId(id), TypeError, JSON.stringify(id));
      await assert.rejects(shell.processes.logs(id), TypeError, JSON.stringify(id));
      await assert.rejects(shell.processes.wait(id), TypeError, JSON.stringify(id));
      await assert.rejects(shell.processes.kill(id), TypeError, JSON.stringify(id));
      await assert.rejects(shell.processes.remove(id), TypeError, JSON.stringify(id));
    }
    assert.equal(server.commands.length, count);
    assertProcessId("p0123456789ab");
    assertProcessId(MISSING_ID);
  });

  test("logs with follow refuses a bad id when the generator starts", async () => {
    const it = shell.processes.logs("../x", { follow: true });
    await assert.rejects(it.next(), TypeError);
  });

  test("start validates name, env and cwd before sending anything", async () => {
    const count = server.commands.length;
    await assert.rejects(shell.processes.start("true", { name: "a\nb" }), TypeError);
    await assert.rejects(shell.processes.start("true", { name: "x".repeat(201) }), TypeError);
    await assert.rejects(shell.processes.start("true", { env: { "A;B": "1" } }), TypeError);
    await assert.rejects(shell.processes.start("true", { cwd: "" }), TypeError);
    await assert.rejects(shell.processes.start("  "), TypeError);
    assert.equal(server.commands.length, count);
  });

  test("name, cwd, env and an argv array reach the process quoted, and cannot run code of their own", async () => {
    const marker = join(server.home, "pwned");
    const dir = join(server.home, "work dir '$(touch pwned)'");
    const { id } = await shell.processes.start(["sh", "-c", 'printf "%s|%s" "$FOO" "$PWD"'], {
      name: `it's "a" $(touch pwned) \`touch pwned\` ; touch pwned`,
      env: { FOO: "a b'c$(touch pwned)" },
      cwd: server.home,
    });
    await shell.processes.wait(id, { timeoutMs: 10_000 });
    assert.equal((await shell.processes.logs(id)).text, `a b'c$(touch pwned)|${server.home}`);
    const [info] = (await shell.processes.list()).filter((p) => p.id === id);
    assert.equal(info?.name, `it's "a" $(touch pwned) \`touch pwned\` ; touch pwned`);
    assert.equal(existsSync(marker), false);

    // A cwd that does not exist fails the process, it does not break out of the quoting.
    const bad = await shell.processes.start("true", { cwd: dir });
    const done = await shell.processes.wait(bad.id, { timeoutMs: 10_000 });
    assert.notEqual(done.exitCode, 0);
    assert.equal(existsSync(marker), false);
  });

  test("a string command runs as shell, with pipes and cwd applied to all of it", async () => {
    const { id } = await shell.processes.start("pwd; echo a | tr a b", { cwd: "/" });
    await shell.processes.wait(id, { timeoutMs: 10_000 });
    assert.equal((await shell.processes.logs(id)).text, "/\nb\n");
  });

  test("two processes get different ids", async () => {
    const a = await shell.processes.start("true");
    const b = await shell.processes.start("true");
    assert.notEqual(a.id, b.id);
  });

  test("the command runs with the Cube's own umask, not the private one the wrapper uses", async () => {
    const expected = (await shell.run("umask")).stdout.trim();
    const { id } = await shell.processes.start("umask");
    await shell.processes.wait(id, { timeoutMs: 10_000 });
    assert.equal((await shell.processes.logs(id)).text.trim(), expected);
    // Files the command creates get the mode its owner would normally get.
    const file = join(server.home, "made-by-command");
    const second = await shell.processes.start(`touch '${file}'`);
    await shell.processes.wait(second.id, { timeoutMs: 10_000 });
    assert.equal(statSync(file).mode & 0o777, 0o666 & ~Number.parseInt(expected, 8));
  });

  // Source-shape check: a TERM that arrives between the pid being written and the trap being
  // set would kill the wrapper before it can record an exit status. The pid is the signal
  // that the process is ready, so the trap must come first. A real race cannot be reproduced on demand.
  test("the wrapper sets its TERM trap before it publishes its pid", async () => {
    const before = server.commands.length;
    const { id } = await shell.processes.start("true");
    await shell.processes.wait(id, { timeoutMs: 10_000 });
    const startLine = server.commands.slice(before).find((c) => c.includes("pid.tmp")) ?? "";
    assert.ok(startLine.includes("trap"), "the start script sets a trap");
    assert.ok(startLine.indexOf("trap") < startLine.indexOf("pid.tmp"));
  });

  test("a process directory with no pid file yet reads as starting, not as ended, and is not removed", async () => {
    const id = "p0000000000a1";
    const dir = procDir(server, id);
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    writeFileSync(join(dir, "name"), "booting");
    const got = await shell.processes.get(id);
    assert.equal(got.running, true);
    assert.equal(got.pid, null);
    assert.equal(got.exitCode, null);
    assert.equal(got.name, "booting");
    assert.equal((await shell.processes.list()).find((p) => p.id === id)?.running, true);
    await assert.rejects(shell.processes.remove(id), ProcessRunningError);
    assert.ok(existsSync(dir));

    // One that never got a pid and has sat there for minutes is stale: it reads as ended and can go.
    const old = new Date(Date.now() - 10 * 60 * 1000);
    utimesSync(dir, old, old);
    assert.equal((await shell.processes.get(id)).running, false);
    await shell.processes.remove(id);
    assert.equal(existsSync(dir), false);
  });

  // Without nohup the wrapper never starts, so no pid ever appears and the start script gives up after ten seconds.
  test("a failed start leaves no directory behind", { timeout: 30_000 }, async () => {
    const fresh = await startShellServer({ withoutTools: ["nohup"] });
    try {
      const s = await fresh.connect();
      await assert.rejects(s.processes.start("true"), SshError);
      const root = join(fresh.home, ".krova", "proc");
      assert.deepEqual(existsSync(root) ? readdirSync(root) : [], []);
    } finally {
      await fresh.close();
    }
  });

  test("a process directory that is a symlink is refused, and left out of list", async () => {
    const target = mkdtempSync(join(tmpdir(), "krova-sdk-link-target-"));
    try {
      const id = "p0000000000b2";
      writeFileSync(join(target, "pid"), "1");
      writeFileSync(join(target, "exit"), "0");
      writeFileSync(join(target, "out"), "secret");
      symlinkSync(target, procDir(server, id));
      for (const call of [
        () => shell.processes.get(id),
        () => shell.processes.logs(id),
        () => shell.processes.kill(id),
        () => shell.processes.remove(id),
      ]) {
        await assert.rejects(
          call(),
          (err: unknown) => err instanceof SshError && /symbolic link/.test(err.message),
        );
      }
      assert.equal(
        (await shell.processes.list()).some((p) => p.id === id),
        false,
      );
      // Nothing was removed through the link.
      assert.ok(existsSync(join(target, "out")));
    } finally {
      rmSync(procDir(server, "p0000000000b2"), { force: true });
      rmSync(target, { recursive: true, force: true });
    }
  });

  test("a ~/.krova/proc that is a symlink is refused and nothing is written through it", async () => {
    const fresh = await startShellServer();
    const target = mkdtempSync(join(tmpdir(), "krova-sdk-link-root-"));
    try {
      mkdirSync(join(fresh.home, ".krova"));
      symlinkSync(target, join(fresh.home, ".krova", "proc"));
      const s = await fresh.connect();
      await assert.rejects(
        s.processes.start("true"),
        (err: unknown) => err instanceof SshError && /symbolic link/.test(err.message),
      );
      await assert.rejects(s.processes.list(), SshError);
      assert.deepEqual(readdirSync(target), []);
    } finally {
      await fresh.close();
      rmSync(target, { recursive: true, force: true });
    }
  });
});

// `wait` polls with one short script after another. Each script has its own timeout, and
// that must not let a wait run past the timeout it was given.
describe("processes.wait deadline", () => {
  test("a poll that hangs does not push wait past its timeout", { timeout: 8_000 }, async () => {
    const polls: number[] = [];
    const hanging = new CubeProcesses((_line, options) => {
      polls.push(options.timeoutMs ?? 0);
      return new Promise((_resolve, reject) => {
        setTimeout(() => reject(new RunTimeoutError(options.timeoutMs ?? 0)), options.timeoutMs);
      });
    });
    const started = Date.now();
    await assert.rejects(
      hanging.wait(MISSING_ID, { timeoutMs: 400 }),
      (err: unknown) => err instanceof WaitTimeoutError && err.timeoutMs === 400,
    );
    assert.ok(Date.now() - started < 4_000, `took ${Date.now() - started} ms`);
    assert.ok(
      polls.every((ms) => ms < 30_000),
      `each poll is shorter than the script timeout: ${polls}`,
    );
  });
});

describe("processes without setsid", { skip: hasSetsid ? false : "needs setsid (Linux)" }, () => {
  test("start says setsid is missing instead of pretending to start", async () => {
    const lacking = await startShellServer({ withoutTools: ["setsid"] });
    try {
      const s = await lacking.connect();
      await assert.rejects(
        s.processes.start("true"),
        (err: unknown) => err instanceof SshError && /setsid/.test(err.message),
      );
      assert.deepEqual(await s.processes.list(), []);
    } finally {
      await lacking.close();
    }
  });
});
