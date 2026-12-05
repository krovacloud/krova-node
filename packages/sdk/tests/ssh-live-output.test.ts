import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { after, before, test } from "node:test";
import type { CubeShell } from "../src/ssh.js";
import { type ShellServer, startShellServer } from "./helpers/shell-server.js";

// Live output: `run` callbacks and `spawn`, against a real /bin/sh behind an
// in-process ssh2 server.

let server: ShellServer;
let shell: CubeShell;

before(async () => {
  server = await startShellServer();
  shell = await server.connect();
});

after(async () => {
  await server.close();
});

const readAll = async (stream: NodeJS.ReadableStream): Promise<string> => {
  const chunks: Buffer[] = [];
  for await (const chunk of stream) chunks.push(Buffer.from(chunk as Buffer));
  return Buffer.concat(chunks).toString("utf8");
};

// The command waits for a file that the test creates only after it has seen the first
// output, so the test passes only if output reaches the callback while the command runs.
// It does not depend on timing: output delivered only at the end would hang until the
// test's own timeout.
const gate = (name: string) => join(server.home, name);
const waitFor = (file: string) => `while [ ! -e '${file}' ]; do sleep 0.05; done`;

test("run: onStdout gets each chunk while the command is still running", {
  timeout: 20_000,
}, async () => {
  const flag = gate("run-gate");
  const seen: string[] = [];
  const result = await shell.run(`echo one; ${waitFor(flag)}; echo two`, {
    onStdout: (chunk) => {
      seen.push(chunk);
      if (chunk.includes("one")) writeFileSync(flag, "");
    },
  });
  assert.deepEqual(seen, ["one\n", "two\n"]);
  assert.equal(result.stdout, "one\ntwo\n");
  assert.equal(result.exitCode, 0);
});

test("run: onStderr gets stderr and onStdout does not", async () => {
  const out: string[] = [];
  const err: string[] = [];
  const result = await shell.run("echo to-out; echo to-err >&2; exit 2", {
    onStdout: (c) => out.push(c),
    onStderr: (c) => err.push(c),
  });
  assert.equal(out.join(""), "to-out\n");
  assert.equal(err.join(""), "to-err\n");
  assert.equal(result.stdout, "to-out\n");
  assert.equal(result.stderr, "to-err\n");
  assert.equal(result.exitCode, 2);
});

// The two bytes of the character are written 0.3 seconds apart, so they normally arrive as
// two chunks; if a loaded machine delivers them together the output is still checked whole.
test("run: a multi-byte character split across chunks arrives whole", async () => {
  const out: string[] = [];
  const result = await shell.run("printf '\\303'; sleep 0.3; printf '\\251'", {
    onStdout: (c) => out.push(c),
  });
  assert.equal(out.join(""), "é");
  assert.ok(!out.join("").includes("�"));
  assert.equal(result.stdout, "é");
});

test("run: a callback that throws rejects the run with that error and the connection survives", async () => {
  const boom = new Error("callback failed");
  await assert.rejects(
    shell.run("echo hi; sleep 5", {
      onStdout: () => {
        throw boom;
      },
    }),
    (err: unknown) => err === boom,
  );
  assert.equal((await shell.run("echo still-here")).stdout, "still-here\n");
});

test("run without callbacks is unchanged", async () => {
  assert.deepEqual(await shell.run("echo plain"), { stdout: "plain\n", stderr: "", exitCode: 0 });
});

test("spawn: stdout and stderr are separate streams and wait gives the exit code", async () => {
  const proc = await shell.spawn("echo to-out; echo to-err >&2; exit 3");
  const [out, err, done] = await Promise.all([
    readAll(proc.stdout),
    readAll(proc.stderr),
    proc.wait(),
  ]);
  assert.equal(out, "to-out\n");
  assert.equal(err, "to-err\n");
  assert.deepEqual(done, { exitCode: 3 });
});

test("spawn: write and closeStdin feed the command's stdin", async () => {
  const proc = await shell.spawn("cat");
  const out = readAll(proc.stdout);
  await proc.write("abc ");
  await proc.write(new Uint8Array([100, 101, 102]));
  proc.closeStdin();
  assert.equal(await out, "abc def");
  assert.deepEqual(await proc.wait(), { exitCode: 0 });
});

test("spawn: output arrives before the command ends", { timeout: 20_000 }, async () => {
  const flag = gate("spawn-gate");
  const proc = await shell.spawn(`echo first; ${waitFor(flag)}; echo second`);
  const chunks: string[] = [];
  const ended = new Promise<void>((resolve) => proc.stdout.once("end", () => resolve()));
  proc.stdout.on("data", (c: Buffer) => {
    chunks.push(c.toString("utf8"));
    if (chunks.length === 1) writeFileSync(flag, "");
  });
  proc.stderr.resume();
  const [, done] = await Promise.all([ended, proc.wait()]);
  assert.deepEqual(chunks, ["first\n", "second\n"]);
  assert.deepEqual(done, { exitCode: 0 });
});

test("spawn: an argv array is quoted, and cwd and env apply", async () => {
  const proc = await shell.spawn(["sh", "-c", 'printf "%s|%s" "$FOO" "$PWD"'], {
    cwd: "/",
    env: { FOO: "a b'c$(echo pwned)" },
  });
  assert.equal(await readAll(proc.stdout), "a b'c$(echo pwned)|/");
  await proc.wait();
});

test("spawn: kill sends the signal and wait reports it", async () => {
  const before = server.signals.length;
  const proc = await shell.spawn("sleep 30");
  proc.kill("TERM");
  const done = await proc.wait();
  assert.equal(done.exitCode, null);
  // ssh2 reports the exit signal with a SIG prefix, here and in `run`.
  assert.equal(done.signal, "SIGTERM");
  assert.deepEqual(server.signals.slice(before), ["TERM"]);
});

test("spawn: kill defaults to TERM and takes a SIG prefix", async () => {
  const before = server.signals.length;
  const a = await shell.spawn("sleep 30");
  a.kill();
  await a.wait();
  const b = await shell.spawn("sleep 30");
  b.kill("SIGINT");
  await b.wait();
  assert.deepEqual(server.signals.slice(before), ["TERM", "INT"]);
});

test("spawn: kill refuses a signal name that is not an SSH signal", async () => {
  const proc = await shell.spawn("sleep 30");
  assert.throws(() => proc.kill("NOPE"), TypeError);
  assert.throws(() => proc.kill("TERM; rm -rf /"), TypeError);
  proc.kill("KILL");
  await proc.wait();
});

test("spawn: kill still sends the signal after closeStdin", async () => {
  const before = server.signals.length;
  const proc = await shell.spawn("sleep 30");
  proc.closeStdin();
  proc.kill("TERM");
  const done = await proc.wait();
  assert.equal(done.exitCode, null);
  assert.equal(done.signal, "SIGTERM");
  assert.deepEqual(server.signals.slice(before), ["TERM"]);
});

test("spawn: kill after the command has ended does nothing", async () => {
  const before = server.signals.length;
  const proc = await shell.spawn("true");
  await proc.wait();
  proc.kill("TERM");
  assert.deepEqual(server.signals.slice(before), []);
});

// The command writes more than the stream buffers hold to stderr, and the test reads stderr only
// after stdout has ended and the command has finished. Nothing may be lost or cut short.
test("spawn: all of stderr arrives when it is read only after stdout ends", {
  timeout: 20_000,
}, async () => {
  const total = 300_000;
  const proc = await shell.spawn(`head -c ${total} /dev/zero >&2; echo done`);
  assert.equal(await readAll(proc.stdout), "done\n");
  await proc.wait();
  const err = await readAll(proc.stderr);
  assert.equal(err.length, total);
});

test("spawn: a bad env name is refused before anything is sent", async () => {
  const count = server.commands.length;
  await assert.rejects(shell.spawn("true", { env: { "A;B": "1" } }), TypeError);
  assert.equal(server.commands.length, count);
});

test("spawn: wait still resolves when nobody reads the streams of a short command", async () => {
  const proc = await shell.spawn("echo small");
  assert.deepEqual(await proc.wait(), { exitCode: 0 });
});
