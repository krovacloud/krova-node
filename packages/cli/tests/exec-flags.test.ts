import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { buildExecRemoteCommand, parseCommandTimeout } from "../src/lib/exec-command.js";
import { execInherit } from "../src/lib/ssh.js";
import { buildProgram } from "../src/program.js";

test("exec takes --cwd, --env and --command-timeout, and keeps the global --timeout for API requests", () => {
  const exec = buildProgram().commands.find((c) => c.name() === "exec");
  assert.ok(exec);
  const longs = exec.options.map((o) => o.long);
  for (const flag of ["--cwd", "--env", "--command-timeout", "--identity"]) {
    assert.ok(longs.includes(flag), `exec has ${flag}`);
  }
  // `--timeout` is the global per-request timeout; exec must not redefine it as the command's.
  assert.ok(!exec.options.some((o) => o.long === "--timeout" && o.description.includes("command")));
});

test("without --cwd and --env the command words go to ssh exactly as before", async () => {
  assert.deepEqual(await buildExecRemoteCommand(["uname", "-a"], {}), ["uname", "-a"]);
});

test("--cwd and --env build one line for the remote shell, made by the SDK's buildCommand", async () => {
  const out = await buildExecRemoteCommand(["echo", "hi"], { cwd: "/srv/app", env: ["A=1", "B=two words"] });
  assert.equal(out.length, 1);
  assert.equal(out[0], "cd -- '/srv/app' && export A='1' B='two words' && {\necho hi\n}");
});

test("a hostile --cwd or --env value stays data when a shell runs the line", async () => {
  const dir = mkdtempSync(join(tmpdir(), "krova-exec-"));
  try {
    mkdirSync(join(dir, "real dir"));
    const marker = join(dir, "pwned");
    const [line] = await buildExecRemoteCommand(['printf "%s|%s" "$PWD" "$V"'], {
      cwd: join(dir, "real dir"),
      env: [`V=$(touch ${marker}); \`touch ${marker}\` 'q'`],
    });
    const r = spawnSync("/bin/sh", ["-c", line as string], { encoding: "utf8" });
    assert.match(r.stdout, /real dir\|\$\(touch .*pwned\); `touch .*pwned` 'q'$/);
    assert.equal(existsSync(marker), false);

    const [bad] = await buildExecRemoteCommand(["true"], { cwd: `${dir}; touch ${marker}` });
    const rb = spawnSync("/bin/sh", ["-c", bad as string], { encoding: "utf8" });
    assert.notEqual(rb.status, 0, "cd to a directory that does not exist fails");
    assert.equal(existsSync(marker), false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("--env needs NAME=value with a valid name", async () => {
  await assert.rejects(() => buildExecRemoteCommand(["true"], { env: ["NOEQUALS"] }), /NAME=value/);
  await assert.rejects(() => buildExecRemoteCommand(["true"], { env: ["A B=1"] }), /environment variable name/i);
  await assert.rejects(() => buildExecRemoteCommand(["true"], { env: ["A;x=1"] }), /environment variable name/i);
  await assert.rejects(() => buildExecRemoteCommand(["true"], { cwd: "" }), /cwd/);
});

test("--command-timeout takes a duration and rejects anything else", () => {
  assert.equal(parseCommandTimeout(undefined), undefined);
  assert.equal(parseCommandTimeout("90"), 90_000);
  assert.equal(parseCommandTimeout("30s"), 30_000);
  assert.equal(parseCommandTimeout("2m"), 120_000);
  assert.equal(parseCommandTimeout("1h30m"), 5_400_000);
  assert.equal(parseCommandTimeout("500ms"), 500);
  for (const bad of ["", "abc", "0", "0s", "-5s", "5x", "1e3"]) {
    assert.throws(() => parseCommandTimeout(bad), /--command-timeout/, bad);
  }
});

test("execInherit with a timeout stops the child and reports 124, like timeout(1)", async () => {
  const started = Date.now();
  const code = await execInherit("sleep", ["30"], { timeoutMs: 200 });
  assert.equal(code, 124);
  assert.ok(Date.now() - started < 10_000);
});

test("execInherit without a timeout is unchanged: it returns the child's exit code", async () => {
  assert.equal(await execInherit("sh", ["-c", "exit 7"]), 7);
});
