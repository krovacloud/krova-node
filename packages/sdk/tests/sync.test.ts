import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { after, before, test } from "node:test";
import type { CubeShell } from "../src/ssh.js";
import { shellSyncTransport } from "../src/sync.js";
import { startShellServer, type ShellServer } from "./helpers/shell-server.js";

// Real sh, real sha256sum, real xargs on the other end: `files.sync` talks to the
// in-process SSH server in helpers/shell-server.ts, which runs every command with /bin/sh.

let server: ShellServer;
let shell: CubeShell;
const cleanup: string[] = [];

before(async () => {
  server = await startShellServer();
  shell = await server.connect();
});
after(async () => {
  await server.close();
  for (const d of cleanup) rmSync(d, { recursive: true, force: true });
});

function put(root: string, files: Record<string, string>): void {
  for (const [name, text] of Object.entries(files)) {
    mkdirSync(dirname(join(root, name)), { recursive: true });
    writeFileSync(join(root, name), text);
  }
}

function project(files: Record<string, string>): string {
  const dir = mkdtempSync(join(tmpdir(), "krova-sync-proj-"));
  cleanup.push(dir);
  put(dir, files);
  return dir;
}

let n = 0;
/** A fresh absolute folder on the "Cube" (the server runs on this machine, under its own HOME). */
function remote(name = "app"): string {
  return join(server.home, `case-${n++}`, name);
}

const git = (dir: string, ...args: string[]) =>
  execFileSync("git", ["-c", "user.email=t@example.com", "-c", "user.name=t", ...args], { cwd: dir, stdio: "pipe" });

test("sync: the first push sends every file, the second sends none", async () => {
  const dir = project({ "a.txt": "A", "src/b.txt": "B", "src/deep/c.txt": "C" });
  const dest = remote();
  const first = await shell.files.sync(dir, dest);
  assert.deepEqual(first.transferred, ["a.txt", "src/b.txt", "src/deep/c.txt"]);
  assert.equal(first.unchanged, 0);
  assert.equal(first.direction, "push");
  assert.equal(readFileSync(join(dest, "src/deep/c.txt"), "utf8"), "C");

  const second = await shell.files.sync(dir, dest);
  assert.deepEqual(second.transferred, []);
  assert.equal(second.unchanged, 3);
});

test("sync: only the file whose content changed is sent again", async () => {
  const dir = project({ "a.txt": "A", "b.txt": "B" });
  const dest = remote();
  await shell.files.sync(dir, dest);
  writeFileSync(join(dir, "b.txt"), "B2");
  writeFileSync(join(dir, "new.txt"), "N");
  const res = await shell.files.sync(dir, dest);
  assert.deepEqual(res.transferred, ["b.txt", "new.txt"]);
  assert.equal(res.unchanged, 1);
  assert.equal(readFileSync(join(dest, "b.txt"), "utf8"), "B2");
});

test("sync: a file touched without changing its content is not sent", async () => {
  const dir = project({ "a.txt": "A" });
  const dest = remote();
  await shell.files.sync(dir, dest);
  const later = new Date(Date.now() + 60_000);
  const { utimesSync } = await import("node:fs");
  utimesSync(join(dir, "a.txt"), later, later);
  const res = await shell.files.sync(dir, dest);
  assert.deepEqual(res.transferred, []);
});

test("sync: a sent file keeps its execute bit and spaces and quotes in names survive", async () => {
  const dir = project({ "run.sh": "#!/bin/sh\necho hi\n", "odd dir/it's here.txt": "x", "-dash.txt": "d" });
  chmodSync(join(dir, "run.sh"), 0o755);
  const dest = remote("my app");
  await shell.files.sync(dir, dest);
  assert.equal(statSync(join(dest, "run.sh")).mode & 0o777, 0o755);
  assert.equal(readFileSync(join(dest, "odd dir/it's here.txt"), "utf8"), "x");
  assert.equal(readFileSync(join(dest, "-dash.txt"), "utf8"), "d");
  assert.equal(existsSync(join(dest, "run.sh.krova-sync.tmp")), false, "no temp file is left behind");
});

test("sync push: chmod gets no `--`, which BSD chmod reads as a file name", async () => {
  const dir = project({ "a.txt": "A" });
  chmodSync(join(dir, "a.txt"), 0o644);
  const lines: string[] = [];
  const transport = shellSyncTransport({
    async run(command) {
      lines.push(typeof command === "string" ? command : command.join(" "));
      return { stdout: "", stderr: "", exitCode: 0 };
    },
    async spawn() {
      throw new Error("a push never spawns");
    },
  });
  await transport.push("/remote", dir, ["a.txt"]);
  const line = lines.find((l) => l.includes("chmod "));
  assert.ok(line, "a chmod ran");
  assert.match(line, /chmod 644 '\.\/a\.txt\.krova-sync\.tmp'/);
});

test("sync: a git repo sends tracked and untracked files but not ignored ones, .git or node_modules", async () => {
  const dir = project({
    "src/a.ts": "a",
    ".gitignore": "dist/\n",
    "dist/out.js": "x",
    "node_modules/p/i.js": "x",
  });
  git(dir, "init", "-q");
  const dest = remote();
  const res = await shell.files.sync(dir, dest);
  assert.equal(res.source, "git");
  assert.deepEqual(res.transferred, [".gitignore", "src/a.ts"]);
  assert.equal(existsSync(join(dest, "dist")), false);
  assert.equal(existsSync(join(dest, "node_modules")), false);
  assert.equal(existsSync(join(dest, ".git")), false);
});

test("sync: exclude patterns keep files off the Cube", async () => {
  const dir = project({ "a.ts": "a", "x.log": "l", "tmp/t.txt": "t" });
  const dest = remote();
  const res = await shell.files.sync(dir, dest, { exclude: ["*.log", "tmp/"] });
  assert.deepEqual(res.transferred, ["a.ts"]);
});

test("sync: a symlink is skipped and reported, not followed", async () => {
  const dir = project({ "real.txt": "r" });
  symlinkSync(join(dir, "real.txt"), join(dir, "link.txt"));
  const dest = remote();
  const res = await shell.files.sync(dir, dest);
  assert.deepEqual(res.transferred, ["real.txt"]);
  assert.deepEqual(res.skipped, ["link.txt"]);
  assert.equal(existsSync(join(dest, "link.txt")), false);
});

test("sync: without delete, extra files on the Cube stay", async () => {
  const dir = project({ "a.txt": "A" });
  const dest = remote();
  put(dest, { "extra.txt": "E" });
  const res = await shell.files.sync(dir, dest);
  assert.deepEqual(res.deleted, []);
  assert.equal(existsSync(join(dest, "extra.txt")), true);
});

test("sync delete: removes extra files, keeps node_modules, .git, excluded and gitignored ones", async () => {
  const dir = project({ "a.txt": "A", ".gitignore": "built/\n" });
  git(dir, "init", "-q");
  const dest = remote();
  put(dest, {
    "extra.txt": "E",
    "old/dir/gone.txt": "G",
    "node_modules/p/i.js": "N",
    "sub/node_modules/p/i.js": "N",
    ".git/HEAD": "H",
    "built/out.js": "B",
    "keep.log": "K",
  });
  const res = await shell.files.sync(dir, dest, { delete: true, exclude: ["*.log"] });
  assert.deepEqual(res.deleted, ["extra.txt", "old/dir/gone.txt"]);
  assert.equal(existsSync(join(dest, "extra.txt")), false);
  assert.equal(existsSync(join(dest, "old/dir/gone.txt")), false);
  assert.equal(existsSync(join(dest, "node_modules/p/i.js")), true);
  assert.equal(existsSync(join(dest, "sub/node_modules/p/i.js")), true);
  assert.equal(existsSync(join(dest, ".git/HEAD")), true);
  assert.equal(existsSync(join(dest, "built/out.js")), true, "ignored locally, so left alone");
  assert.equal(existsSync(join(dest, "keep.log")), true, "excluded, so left alone");
  assert.equal(readFileSync(join(dest, "a.txt"), "utf8"), "A");
});

test("sync delete: a file removed locally is removed on the Cube on the next run", async () => {
  const dir = project({ "a.txt": "A", "b.txt": "B" });
  const dest = remote();
  await shell.files.sync(dir, dest, { delete: true });
  rmSync(join(dir, "b.txt"));
  const res = await shell.files.sync(dir, dest, { delete: true });
  assert.deepEqual(res.deleted, ["b.txt"]);
  assert.equal(existsSync(join(dest, "b.txt")), false);
});

test("sync delete: refuses / and the home directory before sending anything", async () => {
  const dir = project({ "a.txt": "A" });
  const before = server.commands.length;
  for (const target of ["/", ".", "/root", "/home/ubuntu", "$HOME"]) {
    await assert.rejects(() => shell.files.sync(dir, target, { delete: true }), /delete/i, target);
  }
  assert.equal(server.commands.length, before, "no command reached the Cube");
});

test("sync delete: a symlinked remote root cannot point the delete at the login directory", async () => {
  const dir = project({ "a.txt": "A" });
  // a.txt is the same on both sides, so a delete would remove important.txt and nothing would be sent.
  mkdirSync(join(server.home, "victim"), { recursive: true });
  writeFileSync(join(server.home, "victim", "a.txt"), "A");
  writeFileSync(join(server.home, "victim", "important.txt"), "keep me");
  const link = join(server.home, "home-link");
  symlinkSync(server.home, link);
  // The spelling of `home-link` is harmless; only the resolved path shows it is the login directory.
  await assert.rejects(shell.files.sync(dir, link, { delete: true }), /login directory/i);
  assert.equal(readFileSync(join(server.home, "victim", "important.txt"), "utf8"), "keep me");
});

test("sync: a ~ path is refused instead of becoming a folder named ~", async () => {
  const dir = project({ "a.txt": "A" });
  await assert.rejects(() => shell.files.sync(dir, "~/proj"), /~/);
});

test("sync pull: copies the named files and folders back into the local folder", async () => {
  const dir = project({ "keep.txt": "K" });
  const dest = remote();
  put(dest, { "out/results.xml": "<r/>", "out/sub/more.txt": "M", "cov/lcov.info": "L", "other.txt": "O" });
  const res = await shell.files.sync(dir, dest, { pull: ["out", "cov/lcov.info"] });
  assert.equal(res.direction, "pull");
  assert.deepEqual(res.transferred, ["cov/lcov.info", "out/results.xml", "out/sub/more.txt"]);
  assert.equal(readFileSync(join(dir, "out/results.xml"), "utf8"), "<r/>");
  assert.equal(readFileSync(join(dir, "out/sub/more.txt"), "utf8"), "M");
  assert.equal(readFileSync(join(dir, "cov/lcov.info"), "utf8"), "L");
  assert.equal(existsSync(join(dir, "other.txt")), false, "only the named paths come back");
  assert.equal(readFileSync(join(dir, "keep.txt"), "utf8"), "K");
});

test("sync pull: a missing path is an error that names it, and nothing is pushed", async () => {
  const dir = project({ "a.txt": "A" });
  const dest = remote();
  put(dest, {});
  mkdirSync(dest, { recursive: true });
  await assert.rejects(() => shell.files.sync(dir, dest, { pull: ["nope/results.xml"] }), /nope\/results\.xml/);
});

test("sync pull: .. and absolute paths are refused, and so is combining it with delete", async () => {
  const dir = project({ "a.txt": "A" });
  const dest = remote();
  await assert.rejects(() => shell.files.sync(dir, dest, { pull: ["../secret"] }), /outside/);
  await assert.rejects(() => shell.files.sync(dir, dest, { pull: ["/etc/passwd"] }), /relative/);
  await assert.rejects(() => shell.files.sync(dir, dest, { pull: ["out"], delete: true }), /cannot be combined/);
});

test("sync: a local folder that does not exist is a clear error", async () => {
  await assert.rejects(() => shell.files.sync(join(tmpdir(), "krova-no-such-dir-xyz"), remote()), /does not exist/);
});

test("sync: an empty folder succeeds and sends nothing", async () => {
  const dir = project({});
  const res = await shell.files.sync(dir, remote());
  assert.deepEqual(res.transferred, []);
});

// On Ubuntu and Debian /bin, /sbin, /lib and /lib64 are links into /usr, so `pwd -P` answers
// with the /usr path. maxDeletes 0 keeps the test harmless if the guard ever lets one through.
test("sync delete: a link to /bin, /sbin, /lib or /lib64 is refused where it really lands", async () => {
  const dir = project({ "a.txt": "A" });
  for (const target of ["/bin", "/sbin", "/lib", "/lib64"].filter((t) => existsSync(t))) {
    const link = join(server.home, `link${target.slice(1)}`);
    symlinkSync(target, link);
    await assert.rejects(shell.files.sync(dir, link, { delete: true, maxDeletes: 0 }), /system folder/, target);
  }
});
