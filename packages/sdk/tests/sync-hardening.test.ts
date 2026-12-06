import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { after, before, test } from "node:test";
import type { CubeShell } from "../src/ssh.js";
import { compileExcludes, listLocalFiles } from "../src/sync.js";
import { startShellServer, type ShellServer } from "./helpers/shell-server.js";

// A Cube is not trusted. These tests play a hostile Cube (it plants .git, hooks and links in what
// a pull returns) and a careless or hostile caller (patterns that take forever, a delete aimed at
// the wrong folder), and check what the engine does to the local machine and to the Cube.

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
function tmp(files: Record<string, string> = {}): string {
  const dir = mkdtempSync(join(tmpdir(), "krova-sync-hard-"));
  cleanup.push(dir);
  put(dir, files);
  return dir;
}
let n = 0;
const remote = (name = "app") => join(server.home, `hard-${n++}`, name);

function walkNames(dir: string, base = ""): string[] {
  const out: string[] = [];
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    const rel = base === "" ? e.name : `${base}/${e.name}`;
    if (e.isDirectory()) out.push(...walkNames(join(dir, e.name), rel));
    else out.push(rel);
  }
  return out.sort();
}

const git = (dir: string, ...args: string[]) =>
  execFileSync("git", ["-c", "user.email=t@example.com", "-c", "user.name=t", ...args], { cwd: dir, stdio: "pipe" });

// ---------------------------------------------------------------------------
// H1: nothing that can run code comes back from a Cube, and local git runs none of the repo's config
// ---------------------------------------------------------------------------

test("pull: .git, node_modules, .husky, .vscode and .envrc inside a pulled folder are never written", async () => {
  const dest = remote();
  put(dest, {
    "x/ok.txt": "ok",
    "x/sub/ok2.txt": "ok2",
    "x/.git/config": "[core]\n\tfsmonitor = touch /tmp/should-never-exist\n",
    "x/.git/hooks/pre-commit": "#!/bin/sh\ntouch /tmp/should-never-exist\n",
    "x/.GIT/config": "[core]\n",
    "x/.git /config": "[core]\n",
    "x/sub/.git": "gitdir: /elsewhere\n",
    "x/node_modules/p/index.js": "x",
    "x/.husky/pre-commit": "x",
    "x/.vscode/tasks.json": "{}",
    "x/.envrc": "export A=1",
    "x/sub/.envrc": "export A=1",
  });
  const local = tmp({ "keep.txt": "k" });
  const res = await shell.files.sync(local, dest, { pull: ["x"] });
  assert.deepEqual(res.transferred, ["x/ok.txt", "x/sub/ok2.txt"]);
  assert.deepEqual(walkNames(local), ["keep.txt", "x/ok.txt", "x/sub/ok2.txt"]);
});

test("pull: a path that names one of those folders is refused before anything is read", async () => {
  const local = tmp();
  const dest = remote();
  for (const bad of [".git/config", "x/.git", "x/.GIT/hooks", "a/node_modules/p", ".husky/pre-commit", ".vscode", ".envrc", "x/.git /y"]) {
    await assert.rejects(() => shell.files.sync(local, dest, { pull: [bad] }), /never copied back/, bad);
  }
  const before = server.commands.length;
  await assert.rejects(() => shell.files.sync(local, dest, { pull: ["x/.git"] }));
  assert.equal(server.commands.length, before, "no command reached the Cube");
});

test("local git runs no command named in the repo's own config (core.fsmonitor)", async () => {
  const dir = tmp({ "a.txt": "a", "b.txt": "b" });
  git(dir, "init", "-q", ".");
  git(dir, "add", "a.txt");
  git(dir, "commit", "-q", "-m", "init");
  const marker = join(tmpdir(), `krova-fsmonitor-ran-${process.pid}-${Date.now()}`);
  cleanup.push(marker);
  const hook = join(dir, "..", `krova-fsmonitor-hook-${process.pid}-${Date.now()}.sh`);
  cleanup.push(hook);
  writeFileSync(hook, `#!/bin/sh\ntouch ${marker}\nexit 1\n`, { mode: 0o755 });
  git(dir, "config", "core.fsmonitor", hook);
  git(dir, "config", "core.hooksPath", dirname(hook));
  git(dir, "config", "core.sshCommand", hook);
  git(dir, "config", "core.pager", hook);
  git(dir, "config", "diff.external", hook);

  const list = await listLocalFiles(dir, () => false);
  assert.deepEqual(list.files, ["a.txt", "b.txt"]);
  const res = await shell.files.sync(dir, remote(), { delete: true });
  assert.deepEqual(res.transferred, ["a.txt", "b.txt"]);
  assert.equal(existsSync(marker), false, "the repo's fsmonitor command must not run");
});

// ---------------------------------------------------------------------------
// M2: the pull writes only through real folders, and never harms a file it did not replace
// ---------------------------------------------------------------------------

test("pull: a symlink already inside the local folder is not followed", async () => {
  const dest = remote();
  put(dest, { "out/f.txt": "from the cube", "ok/f.txt": "fine" });
  const outside = tmp({ "keep.txt": "outside" });
  const local = tmp();
  symlinkSync(outside, join(local, "out"));
  await assert.rejects(() => shell.files.sync(local, dest, { pull: ["out"] }), /symbolic link|symlink/i);
  assert.equal(existsSync(join(outside, "f.txt")), false, "nothing was written through the link");
  assert.deepEqual(walkNames(outside), ["keep.txt"]);
});

test("pull: a link in the middle of the path is refused too, and a file link is replaced, not followed", async () => {
  const dest = remote();
  put(dest, { "a/b/f.txt": "x", "same.txt": "new" });
  const outside = tmp({ "target.txt": "original" });
  const local = tmp({ "a/keep": "k" });
  symlinkSync(outside, join(local, "a", "b"));
  await assert.rejects(() => shell.files.sync(local, dest, { pull: ["a"] }), /symbolic link|symlink/i);
  assert.equal(existsSync(join(outside, "f.txt")), false);

  symlinkSync(join(outside, "target.txt"), join(local, "same.txt"));
  await shell.files.sync(local, dest, { pull: ["same.txt"] });
  assert.equal(readFileSync(join(outside, "target.txt"), "utf8"), "original", "the link's target is untouched");
  assert.equal(readFileSync(join(local, "same.txt"), "utf8"), "new");
});

test("pull: a copy that fails half way leaves the local file that was already there, and no temp file", async () => {
  const flaky = await startShellServer({ fakeTools: { cat: "printf partial; exit 3" } });
  const flakyShell = await flaky.connect();
  try {
    const dest = join(flaky.home, "flaky", "app");
    put(dest, { "out/report.txt": "remote" });
    const local = tmp({ "out/report.txt": "my own local copy" });
    await assert.rejects(() => flakyShell.files.sync(local, dest, { pull: ["out"] }), /report\.txt/);
    assert.equal(readFileSync(join(local, "out", "report.txt"), "utf8"), "my own local copy");
    assert.deepEqual(walkNames(local), ["out/report.txt"], "no temp file is left");
  } finally {
    await flakyShell.close();
    await flaky.close();
  }
});

// ---------------------------------------------------------------------------
// M4: exclude patterns cannot take the machine down
// ---------------------------------------------------------------------------

test("exclude: a pattern built to backtrack matches in linear time", () => {
  const pattern = `${"**a".repeat(14)}**b`;
  const excluded = compileExcludes([pattern]);
  const path = "a".repeat(30);
  const started = Date.now();
  excluded(path);
  excluded(`${path}/${path}`);
  assert.ok(Date.now() - started < 300, `took ${Date.now() - started} ms`);
  assert.equal(excluded(`${"a".repeat(14)}b`), true);
  assert.equal(excluded(`x${"a".repeat(20)}yb`), true);
  assert.equal(excluded("aaab"), false);
  assert.equal(excluded(`${"a".repeat(14)}c`), false);
});

test("exclude: still means what it meant (names, anchors, directories, ** and ?)", () => {
  const ex = compileExcludes(["*.log", "/dist", "docs/**/*.md", "tmp/", "?.x", "**/gen"]);
  assert.equal(ex("a.log"), true);
  assert.equal(ex("deep/er/a.log"), true);
  assert.equal(ex("dist/app.js"), true);
  assert.equal(ex("sub/dist/app.js"), false);
  assert.equal(ex("docs/a.md"), true);
  assert.equal(ex("docs/x/y/a.md"), true);
  assert.equal(ex("docs/a.txt"), false);
  assert.equal(ex("tmp/file"), true);
  assert.equal(ex("tmp"), false);
  assert.equal(ex("q.x"), true);
  assert.equal(ex("qq.x"), false);
  assert.equal(ex("a/b/gen"), true);
  assert.equal(ex("gen"), true);
  assert.equal(ex("a.[x]"), false);
});

test("exclude: too many patterns, or a pattern that is too long, is refused", () => {
  assert.throws(() => compileExcludes(Array.from({ length: 65 }, (_, i) => `p${i}`)), /at most 64/);
  assert.doesNotThrow(() => compileExcludes(Array.from({ length: 64 }, (_, i) => `p${i}`)));
  assert.throws(() => compileExcludes(["a".repeat(257)]), /256/);
  assert.doesNotThrow(() => compileExcludes(["a".repeat(256)]));
});

// ---------------------------------------------------------------------------
// M5: delete cannot wipe a Cube folder by accident
// ---------------------------------------------------------------------------

test("delete: refused when there is nothing to send, and the Cube folder is untouched", async () => {
  const dest = remote();
  put(dest, { "precious/a.txt": "a", "b.txt": "b" });
  const empty = tmp();
  const before = server.commands.length;
  await assert.rejects(() => shell.files.sync(empty, dest, { delete: true }), /nothing to send/i);
  assert.deepEqual(walkNames(dest), ["b.txt", "precious/a.txt"]);
  // everything excluded is the same as empty
  const local = tmp({ "only.log": "x" });
  await assert.rejects(() => shell.files.sync(local, dest, { delete: true, exclude: ["*.log"] }), /nothing to send/i);
  assert.deepEqual(walkNames(dest), ["b.txt", "precious/a.txt"]);
  assert.ok(server.commands.length >= before);
});

test("delete: more than maxDeletes files is refused before anything is sent or removed, unless raised", async () => {
  const dest = remote();
  const stale: Record<string, string> = {};
  for (let i = 0; i < 205; i++) stale[`old/f${i}.txt`] = "x";
  put(dest, stale);
  const local = tmp({ "new.txt": "n" });
  await assert.rejects(() => shell.files.sync(local, dest, { delete: true }), /maxDeletes/);
  assert.equal(walkNames(dest).length, 205, "nothing was deleted");
  assert.equal(existsSync(join(dest, "new.txt")), false, "nothing was sent either");

  await assert.rejects(() => shell.files.sync(local, dest, { delete: true, maxDeletes: 10 }), /maxDeletes/);
  const res = await shell.files.sync(local, dest, { delete: true, maxDeletes: 1000 });
  assert.equal(res.deleted.length, 205);
  assert.deepEqual(walkNames(dest), ["new.txt"]);
});

test("delete: a few stale files are still removed with the defaults", async () => {
  const dest = remote();
  put(dest, { "stale.txt": "s", "keep.txt": "k" });
  const local = tmp({ "keep.txt": "k" });
  const res = await shell.files.sync(local, dest, { delete: true });
  assert.deepEqual(res.deleted, ["stale.txt"]);
});

test("delete: maxDeletes must be a whole number of at least 0", async () => {
  const local = tmp({ "a.txt": "a" });
  for (const bad of [-1, 1.5, Number.NaN]) {
    await assert.rejects(() => shell.files.sync(local, remote(), { delete: true, maxDeletes: bad }), /maxDeletes/);
  }
});

// ---------------------------------------------------------------------------
// Smaller things
// ---------------------------------------------------------------------------

test("a local file whose name has a backslash is not sent", async () => {
  const local = tmp({ "ok.txt": "ok", "we\\ird.txt": "x", "d\\..\\e.txt": "y" });
  const dest = remote();
  const res = await shell.files.sync(local, dest);
  assert.deepEqual(res.transferred, ["ok.txt"]);
});

test("files.list stops reading a directory at maxEntries", async () => {
  const dir = join(server.home, `list-${n++}`);
  const files: Record<string, string> = {};
  for (let i = 0; i < 60; i++) files[`f${String(i).padStart(2, "0")}`] = "x";
  put(dir, files);
  assert.equal((await shell.files.list(dir)).length, 60);
  const capped = await shell.files.list(dir, { maxEntries: 10 });
  assert.equal(capped.length, 10);
  assert.equal((await shell.files.list(dir, { maxEntries: 500 })).length, 60, "a limit above the size lists everything");
  await assert.rejects(() => shell.files.list(dir, { maxEntries: 0 }), /maxEntries/);
});
