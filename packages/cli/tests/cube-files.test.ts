import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, test } from "node:test";

import type { Command } from "commander";

import { buildProgram } from "../src/program.js";
import { type SshFixture, startSshFixture } from "./helpers/ssh-fixture.js";

// `krova files ls | cat | rm` against a fake Cube: the built CLI, a mock API and an in-process
// SSH server with SFTP. They use the SDK's SSH module, not the system `ssh`.

let fx: SshFixture;
let xdg: string;

before(async () => {
  fx = await startSshFixture();
  xdg = mkdtempSync(join(tmpdir(), "krova-cli-xdg-"));
  mkdirSync(join(fx.home, "proj", "sub"), { recursive: true });
  writeFileSync(join(fx.home, "proj", "a.txt"), "alpha\n");
  writeFileSync(join(fx.home, "proj", "b.bin"), Buffer.from([0xff, 0x00, 0xfe, 0x01]));
  symlinkSync("a.txt", join(fx.home, "proj", "link"));
});
after(async () => {
  await fx.close();
  rmSync(xdg, { recursive: true, force: true });
});

const entry = join(import.meta.dirname, "..", "dist", "index.js");

function runCli(args: string[], env: Record<string, string> = {}) {
  const argv = [entry, "--api-key", "kro_test", "--space", fx.spaceId, "--base-url", fx.baseUrl, ...args];
  return new Promise<{ code: number | null; stdout: Buffer; stderr: string }>((resolve) => {
    const child = spawn(process.execPath, argv, {
      env: { PATH: process.env.PATH ?? "", HOME: "/nonexistent-krova-home", XDG_CONFIG_HOME: xdg, KROVA_API_KEY: "", ...env },
    });
    const out: Buffer[] = [];
    let stderr = "";
    child.stdout.on("data", (d: Buffer) => out.push(d));
    child.stderr.on("data", (d) => (stderr += d));
    child.on("close", (code) => resolve({ code, stdout: Buffer.concat(out), stderr }));
  });
}

describe("command tree", () => {
  test("files has ls, cat and rm, each with --identity", () => {
    const files = buildProgram().commands.find((c) => c.name() === "files");
    assert.ok(files, "krova files exists");
    for (const name of ["ls", "cat", "rm"]) {
      const sub: Command | undefined = files.commands.find((c) => c.name() === name);
      assert.ok(sub, `files ${name} exists`);
      assert.ok(
        sub.options.some((o) => o.long === "--identity"),
        `files ${name} takes --identity`,
      );
    }
  });
});

describe("files ls", () => {
  test("prints a table, sorted, with the kind of each entry", async () => {
    const r = await runCli(["files", "ls", "web", join(fx.home, "proj"), "-i", fx.keyFile]);
    assert.equal(r.code, 0, r.stderr);
    const lines = r.stdout.toString().trim().split("\n");
    assert.match(lines[0] as string, /^NAME\s+KIND\s+SIZE\s+MODIFIED\s+MODE$/);
    assert.deepEqual(lines.slice(1).map((l) => l.split(/\s+/).slice(0, 2)), [
      ["a.txt", "file"],
      ["b.bin", "file"],
      ["link", "symlink"],
      ["sub", "directory"],
    ]);
  });

  test("--json prints the entries as the SDK returns them", async () => {
    const r = await runCli(["files", "ls", "web", join(fx.home, "proj"), "-i", fx.keyFile, "--json"]);
    assert.equal(r.code, 0, r.stderr);
    const entries = JSON.parse(r.stdout.toString()) as Array<{ name: string; kind: string; sizeBytes: number; modifiedAt: string }>;
    assert.equal(entries[0]?.name, "a.txt");
    assert.equal(entries[0]?.sizeBytes, 6);
    assert.match(entries[0]?.modifiedAt ?? "", /Z$/);
  });

  test("a file name with terminal escape sequences cannot move the cursor, set a title or clear the screen", async () => {
    const dir = join(fx.home, "escapes");
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "red\u001b[31mtext\u001b]0;pwned\u0007.txt"), "x");
    writeFileSync(join(dir, "bell\u0007\u009b2J.txt"), "x");
    const r = await runCli(["files", "ls", "web", dir, "-i", fx.keyFile]);
    assert.equal(r.code, 0, r.stderr);
    const text = r.stdout.toString();
    // biome-ignore lint/suspicious/noControlCharactersInRegex: that is the point
    assert.doesNotMatch(text, /[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/, "no control character reaches the terminal");
    assert.match(text, /red/);
    // --json keeps the real names: it is data, and JSON escapes control characters itself.
    const json = await runCli(["files", "ls", "web", dir, "-i", fx.keyFile, "--json"]);
    assert.ok(json.stdout.toString().includes("\\u001b[31m"));
  });

  test("a Cube given by ID works the same as by name", async () => {
    const r = await runCli(["files", "ls", "cube_1", join(fx.home, "proj"), "-i", fx.keyFile, "--json"]);
    assert.equal(r.code, 0, r.stderr);
  });
});

describe("files cat", () => {
  test("writes the file's exact bytes to stdout, binary included", async () => {
    const text = await runCli(["files", "cat", "web", join(fx.home, "proj", "a.txt"), "-i", fx.keyFile]);
    assert.equal(text.code, 0, text.stderr);
    assert.equal(text.stdout.toString(), "alpha\n");
    const bin = await runCli(["files", "cat", "web", join(fx.home, "proj", "b.bin"), "-i", fx.keyFile]);
    assert.deepEqual([...bin.stdout], [0xff, 0x00, 0xfe, 0x01]);
  });

  test("a missing file is a one-line error and exit code 1", async () => {
    const r = await runCli(["files", "cat", "web", join(fx.home, "nope"), "-i", fx.keyFile]);
    assert.equal(r.code, 1);
    assert.match(r.stderr, /^Error: .*nope.*no such file/i);
    assert.equal(r.stdout.length, 0);
  });

  test("a directory is a one-line error and exit code 1, not a stack trace", async () => {
    const r = await runCli(["files", "cat", "web", join(fx.home, "proj", "sub"), "-i", fx.keyFile]);
    assert.equal(r.code, 1, r.stderr);
    assert.match(r.stderr, /^Error: .*proj\/sub.*is a directory/i);
    assert.doesNotMatch(r.stderr, /Unhandled|node:events|\n\s+at /);
    assert.equal(r.stdout.length, 0);
  });
});

describe("files ls of a file", () => {
  test("says it is not a directory instead of claiming it does not exist", async () => {
    const r = await runCli(["files", "ls", "web", join(fx.home, "proj", "a.txt"), "-i", fx.keyFile]);
    assert.equal(r.code, 1, r.stderr);
    assert.match(r.stderr, /^Error: .*a\.txt.*not a directory/i);
    assert.doesNotMatch(r.stderr, /no such file/i);
  });
});

describe("files rm", () => {
  test("deletes a file with --yes", async () => {
    const file = join(fx.home, "proj", "gone.txt");
    writeFileSync(file, "x");
    const r = await runCli(["files", "rm", "web", file, "--yes", "-i", fx.keyFile]);
    assert.equal(r.code, 0, r.stderr);
    assert.equal(existsSync(file), false);
    assert.match(r.stdout.toString(), /Removed /);
  });

  test("refuses a directory and leaves it", async () => {
    const r = await runCli(["files", "rm", "web", join(fx.home, "proj", "sub"), "--yes", "-i", fx.keyFile]);
    assert.equal(r.code, 1);
    assert.match(r.stderr, /directory/i);
    assert.equal(existsSync(join(fx.home, "proj", "sub")), true);
  });
});

describe("the SSH key", () => {
  test("KROVA_SSH_KEY_FILE works in place of --identity", async () => {
    const r = await runCli(["files", "cat", "web", join(fx.home, "proj", "a.txt")], { KROVA_SSH_KEY_FILE: fx.keyFile });
    assert.equal(r.code, 0, r.stderr);
    assert.equal(r.stdout.toString(), "alpha\n");
  });

  test("with neither, the error says how to give one, and no connection is tried", async () => {
    const r = await runCli(["files", "ls", "web"]);
    assert.equal(r.code, 1);
    assert.match(r.stderr, /--identity/);
    assert.match(r.stderr, /KROVA_SSH_KEY_FILE/);
  });

  test("a key other users can read is refused, as ssh does", { skip: process.platform === "win32" }, async () => {
    const dir = mkdtempSync(join(tmpdir(), "krova-cli-loose-"));
    try {
      const loose = join(dir, "key");
      writeFileSync(loose, readFileSync(fx.keyFile));
      chmodSync(loose, 0o644);
      const r = await runCli(["files", "ls", "web", "-i", loose]);
      assert.equal(r.code, 1);
      assert.match(r.stderr, /chmod 600/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("a Cube whose host key is not the pinned one is refused", async () => {
    const saved = fx.sshInfo.hostKeys;
    fx.sshInfo.hostKeys = [{ type: "ssh-ed25519", key: "AAAAC3NzaC1lZDI1NTE5AAAAIAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA" }];
    try {
      const r = await runCli(["files", "ls", "web", "-i", fx.keyFile]);
      assert.equal(r.code, 1);
      assert.match(r.stderr, /host key mismatch/i);
    } finally {
      fx.sshInfo.hostKeys = saved;
    }
  });
});
