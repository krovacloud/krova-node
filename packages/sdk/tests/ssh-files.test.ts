import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { after, before, describe, test } from "node:test";
import { type CubeShell, SshError } from "../src/ssh.js";
import { type ShellServer, startShellServer } from "./helpers/shell-server.js";

// File listing, stat, removal and bounded reads over a real SFTP subsystem (an in-process
// ssh2 server backed by a temp directory). A relative path is relative to that directory,
// the way it is relative to the login directory on a Cube.
describe("files: list, stat, remove, bounded read", () => {
  let server: ShellServer;
  let shell: CubeShell;

  before(async () => {
    server = await startShellServer();
    shell = await server.connect();
    mkdirSync(join(server.home, "proj", "sub"), { recursive: true });
    writeFileSync(join(server.home, "proj", "b.txt"), "bravo");
    writeFileSync(join(server.home, "proj", "a.txt"), "alpha!");
    symlinkSync("a.txt", join(server.home, "proj", "link"));
    utimesSync(join(server.home, "proj", "a.txt"), 1_700_000_000, 1_700_000_000);
  });

  after(async () => {
    await server.close();
  });

  test("list returns the entries sorted by name, with kind, size and an ISO UTC time", async () => {
    const entries = await shell.files.list("proj");
    assert.deepEqual(
      entries.map((e) => [e.name, e.kind]),
      [
        ["a.txt", "file"],
        ["b.txt", "file"],
        ["link", "symlink"],
        ["sub", "directory"],
      ],
    );
    const a = entries[0];
    assert.equal(a?.sizeBytes, 6);
    assert.equal(a?.modifiedAt, "2023-11-14T22:13:20.000Z");
    assert.equal(typeof a?.mode, "number");
    // The same bits as text: JSON and a model read 0644 and cannot read 420.
    assert.match(a?.permissions ?? "", /^0[0-7]{3}$/);
    assert.equal(a?.permissions, (a?.mode ?? 0).toString(8).padStart(4, "0"));
  });

  test("list of a missing directory throws an SshError that names the path", async () => {
    await assert.rejects(
      () => shell.files.list("nope"),
      (err: unknown) =>
        err instanceof SshError && /nope/.test(err.message) && /no such file/.test(err.message),
    );
  });

  test("stat follows a symlink and reports the target's kind and size", async () => {
    const info = await shell.files.stat("proj/link");
    assert.equal(info.kind, "file");
    assert.equal(info.sizeBytes, 6);
    assert.equal(info.name, "link");
    assert.equal((await shell.files.stat("proj/sub")).kind, "directory");
  });

  test("stat of a missing path throws an SshError", async () => {
    await assert.rejects(() => shell.files.stat("proj/missing"), SshError);
  });

  test("remove deletes a file", async () => {
    writeFileSync(join(server.home, "proj", "gone.txt"), "x");
    await shell.files.remove("proj/gone.txt");
    assert.equal(existsSync(join(server.home, "proj", "gone.txt")), false);
  });

  test("remove on a symlink deletes the link and leaves its target", async () => {
    symlinkSync("a.txt", join(server.home, "proj", "link2"));
    await shell.files.remove("proj/link2");
    assert.equal(existsSync(join(server.home, "proj", "link2")), false);
    assert.equal(readFileSync(join(server.home, "proj", "a.txt"), "utf8"), "alpha!");
  });

  test("remove refuses a directory and leaves it in place", async () => {
    await assert.rejects(
      () => shell.files.remove("proj/sub"),
      (err: unknown) => err instanceof SshError && /directory/i.test(err.message),
    );
    assert.equal(existsSync(join(server.home, "proj", "sub")), true);
  });

  test("remove of a missing file throws an SshError", async () => {
    await assert.rejects(() => shell.files.remove("proj/missing"), SshError);
  });

  test("read with maxBytes returns at most that many bytes", async () => {
    const data = await shell.files.read("proj/a.txt", { maxBytes: 3 });
    assert.equal(Buffer.from(data).toString("utf8"), "alp");
    const all = await shell.files.read("proj/a.txt", { maxBytes: 100 });
    assert.equal(Buffer.from(all).toString("utf8"), "alpha!");
  });

  test("read without options still reads the whole file", async () => {
    const data = await shell.files.read("proj/b.txt");
    assert.equal(Buffer.from(data).toString("utf8"), "bravo");
  });

  test("read of a missing file throws an SshError that names the path", async () => {
    await assert.rejects(
      () => shell.files.read("proj/missing.txt"),
      (err: unknown) =>
        err instanceof SshError &&
        /proj\/missing\.txt/.test(err.message) &&
        /no such file/.test(err.message),
    );
  });

  test("read of a directory is refused with an SshError, and closing afterwards does not crash", async () => {
    await assert.rejects(
      () => shell.files.read("proj/sub"),
      (err: unknown) => err instanceof SshError && /proj\/sub/.test(err.message) && /is a directory/.test(err.message),
    );
    // A real sshd lets a directory be opened and then fails the read; closing the connection
    // right after used to raise a second, unhandled 'error' on the read stream. Closing a
    // second connection here proves the process survives a refused read followed by a close.
    const second = await server.connect();
    await assert.rejects(() => second.files.read("proj/sub"), SshError);
    await second.close();
    await new Promise((resolve) => setTimeout(resolve, 100));
  });

  test("list of a file says it is not a directory, with and without maxEntries", async () => {
    for (const options of [undefined, { maxEntries: 10 }]) {
      await assert.rejects(
        () => shell.files.list("proj/a.txt", options),
        (err: unknown) =>
          err instanceof SshError && /proj\/a\.txt/.test(err.message) && /not a directory/.test(err.message),
      );
    }
    // A path that does not exist at all is still reported as missing.
    await assert.rejects(
      () => shell.files.list("proj/missing"),
      (err: unknown) => err instanceof SshError && /no such file/.test(err.message),
    );
  });

  test("read rejects a maxBytes that is not a positive whole number", async () => {
    for (const bad of [0, -1, 1.5, Number.NaN]) {
      await assert.rejects(() => shell.files.read("proj/a.txt", { maxBytes: bad }), TypeError);
    }
  });

  test("an empty path or one with a NUL byte is refused before anything is sent", async () => {
    for (const bad of ["", "a\0b"]) {
      await assert.rejects(() => shell.files.list(bad), TypeError);
      await assert.rejects(() => shell.files.stat(bad), TypeError);
      await assert.rejects(() => shell.files.remove(bad), TypeError);
    }
  });
});
