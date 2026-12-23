import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { after, before, test } from "node:test";
import type { CubeShell } from "../src/ssh.js";
import { Readable } from "node:stream";
import { compileExcludes, listLocalFiles, pullBlockedSegment, writeLocalFile } from "../src/sync.js";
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
  const pattern = `${"**a".repeat(7)}**b`;
  const excluded = compileExcludes([pattern]);
  const path = "a".repeat(30);
  const started = Date.now();
  excluded(path);
  excluded(`${path}/${path}`);
  assert.ok(Date.now() - started < 300, `took ${Date.now() - started} ms`);
  assert.equal(excluded(`${"a".repeat(7)}b`), true);
  assert.equal(excluded(`x${"a".repeat(20)}yb`), true);
  assert.equal(excluded("aaab"), false);
  assert.equal(excluded(`${"a".repeat(7)}c`), false);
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

// ---------------------------------------------------------------------------
// Second round: a Cube that lies about what a pull should return
// ---------------------------------------------------------------------------

test("pull: a Cube whose find lists files nobody asked for is an error, and nothing is written", async () => {
  const liar = await startShellServer({
    fakeTools: {
      find: "printf '%s\\0' ./out/ok.txt ./package.json ./.pre-commit-config.yaml ./.github/workflows/ci.yml",
    },
  });
  const liarShell = await liar.connect();
  try {
    const dest = join(liar.home, "liar", "app");
    put(dest, { "out/ok.txt": "ok", "package.json": "{}", ".pre-commit-config.yaml": "x", ".github/workflows/ci.yml": "x" });
    const local = tmp({ "mine.txt": "mine" });
    await assert.rejects(() => liarShell.files.sync(local, dest, { pull: ["out"] }), /package\.json.*not under/s);
    assert.deepEqual(walkNames(local), ["mine.txt"]);
  } finally {
    await liarShell.close();
    await liar.close();
  }
});

test("pull: a listed path that only starts like the requested one is not under it", async () => {
  const liar = await startShellServer({ fakeTools: { find: "printf '%s\\0' ./out/ok.txt ./out2/steal.txt" } });
  const liarShell = await liar.connect();
  try {
    const dest = join(liar.home, "liar2", "app");
    put(dest, { "out/ok.txt": "ok", "out2/steal.txt": "x" });
    const local = tmp();
    await assert.rejects(() => liarShell.files.sync(local, dest, { pull: ["out"] }), /out2\/steal\.txt/);
    assert.deepEqual(walkNames(local), []);
  } finally {
    await liarShell.close();
    await liar.close();
  }
});

test("pull: a requested file and a requested folder each allow only themselves", async () => {
  const dest = remote();
  put(dest, { "a/x.txt": "x", "a/sub/y.txt": "y", "b.txt": "b", "c/z.txt": "z" });
  const local = tmp();
  const res = await shell.files.sync(local, dest, { pull: ["a/sub", "b.txt"] });
  assert.deepEqual(res.transferred, ["a/sub/y.txt", "b.txt"]);
  assert.deepEqual(walkNames(local), ["a/sub/y.txt", "b.txt"]);
});

// ---------------------------------------------------------------------------
// Second round: other spellings of a blocked name
// ---------------------------------------------------------------------------

test("blocked names: NTFS streams and short names are blocked on every platform", () => {
  for (const name of [
    ".git::$INDEX_ALLOCATION",
    ".git:$I30:$INDEX_ALLOCATION",
    "x/.git::$INDEX_ALLOCATION/config",
    "GIT~1",
    "GIT~2",
    "git~12",
    "NODE_M~1",
    "HUSKY~1",
    "VSCODE~1",
    "ENVRC~1",
    ".envrc:stream",
    "a:b.txt",
    "g~1",
  ]) {
    assert.notEqual(pullBlockedSegment(name), undefined, name);
  }
  for (const name of ["readme~1.txt", "report.txt", "gitignore", ".gitignore", "my-git", "src/index.ts", "a~b", "notes~", "documents~1"]) {
    assert.equal(pullBlockedSegment(name), undefined, name);
  }
});

test("pull: a path in a blocked stream or short-name form is refused, and one the Cube lists is dropped", async () => {
  const local = tmp();
  for (const bad of [".git::$INDEX_ALLOCATION", "x/.git:$I30:$INDEX_ALLOCATION", "GIT~2/config"]) {
    await assert.rejects(() => shell.files.sync(local, remote(), { pull: [bad] }), /never copied back/, bad);
  }
  const liar = await startShellServer({
    fakeTools: { find: "printf '%s\\0' ./x/ok.txt ./x/GIT~2/config './x/.git::$INDEX_ALLOCATION/config'" },
  });
  const liarShell = await liar.connect();
  try {
    const dest = join(liar.home, "liar3", "app");
    put(dest, { "x/ok.txt": "ok", "x/GIT~2/config": "[core]", "x/.git::$INDEX_ALLOCATION/config": "[core]" });
    const res = await liarShell.files.sync(local, dest, { pull: ["x"] });
    assert.deepEqual(res.transferred, ["x/ok.txt"]);
    assert.deepEqual(walkNames(local), ["x/ok.txt"]);
    // What the name rules dropped is reported, each with a reason, not lost without a word.
    assert.deepEqual([...res.skipped].sort(), ["x/.git::$INDEX_ALLOCATION/config", "x/GIT~2/config"]);
    assert.equal(res.skippedWhy.length, 2);
    const reasons = Object.fromEntries(res.skippedWhy.map((s) => [s.path, s.reason]));
    assert.match(reasons["x/.git::$INDEX_ALLOCATION/config"] ?? "", /colon/);
    assert.match(reasons["x/GIT~2/config"] ?? "", /\.git/);
  } finally {
    await liarShell.close();
    await liar.close();
  }
});

test("pull: files under a real .git on the Cube are reported as skipped with a reason", async () => {
  const local = tmp();
  const dest = remote();
  put(dest, { "x/ok.txt": "ok", "x/.git/config": "[core]", "x/node_modules/p/i.js": "x" });
  const res = await shell.files.sync(local, dest, { pull: ["x"] });
  assert.deepEqual(res.transferred, ["x/ok.txt"]);
  assert.deepEqual(res.skipped, ["x/.git/config", "x/node_modules/p/i.js"]);
  assert.deepEqual(
    res.skippedWhy.map((s) => s.path),
    res.skipped,
  );
  for (const s of res.skippedWhy) assert.match(s.reason, /never writes/);
});

// ---------------------------------------------------------------------------
// Second round: a git that fails is not the same as no git
// ---------------------------------------------------------------------------

function withPath<T>(prefix: string, fn: () => Promise<T>): Promise<T> {
  const saved = process.env.PATH;
  process.env.PATH = prefix;
  return fn().finally(() => {
    process.env.PATH = saved;
  });
}

test("push list: a git that fails (dubious ownership) is an error, not a quiet walk that lists a gitignored .env", async () => {
  const dir = tmp({ "a.txt": "a", ".env": "SECRET=1", ".gitignore": ".env\n" });
  git(dir, "init", "-q", ".");
  const bin = tmp();
  writeFileSync(
    join(bin, "git"),
    "#!/bin/sh\necho \"fatal: detected dubious ownership in repository at '/x'\" >&2\nexit 128\n",
    { mode: 0o755 },
  );
  await withPath(`${bin}:${process.env.PATH}`, async () => {
    await assert.rejects(() => listLocalFiles(dir, () => false), /dubious ownership/);
  });
  // The same folder with a working git: the ignored file stays out.
  const ok = await listLocalFiles(dir, () => false);
  assert.equal(ok.source, "git");
  assert.equal(ok.files.includes(".env"), false);
});

test("push list: no git program, or a folder that is not a repository, still falls back to the plain walk", async () => {
  const plain = tmp({ "a.txt": "a" });
  const notRepo = await listLocalFiles(plain, () => false);
  assert.equal(notRepo.source, "walk");
  assert.deepEqual(notRepo.files, ["a.txt"]);
  const empty = tmp();
  await withPath(empty, async () => {
    const noGit = await listLocalFiles(plain, () => false);
    assert.equal(noGit.source, "walk");
    assert.deepEqual(noGit.files, ["a.txt"]);
  });
});

// ---------------------------------------------------------------------------
// Second round: the exclude caps hold the worst allowed input to a small cost
// ---------------------------------------------------------------------------

test("exclude: a pattern with more than 8 ** is refused, and so is more than 4096 characters in all", () => {
  assert.doesNotThrow(() => compileExcludes([`${"**/".repeat(8)}x`]));
  assert.throws(() => compileExcludes([`${"**/".repeat(9)}x`]), /at most 8/);
  assert.throws(() => compileExcludes([`${"**/".repeat(85)}x`]), /at most 8/);
  assert.throws(() => compileExcludes(["a**b**c**d**e**f**g**h**i**j"]), /at most 8/);
  assert.doesNotThrow(() => compileExcludes(["a**b**c**d**e**f**g**h**i"]));
  assert.throws(() => compileExcludes(Array.from({ length: 17 }, () => "a".repeat(256))), /4096/);
  assert.doesNotThrow(() => compileExcludes(Array.from({ length: 16 }, () => "a".repeat(256))));
});

// The CPU time of the cheapest of `runs` calls. Another process on a busy machine, or a garbage
// collection, only ever adds time, so the cheapest call is the closest to what the work itself costs.
function cheapestMs(runs: number, call: (i: number) => void): number {
  let cheapest = Number.POSITIVE_INFINITY;
  for (let i = 0; i < runs; i++) {
    const before = process.cpuUsage();
    call(i);
    const used = process.cpuUsage(before);
    cheapest = Math.min(cheapest, (used.user + used.system) / 1000);
  }
  return cheapest;
}

test("exclude: the worst input the caps allow costs a few milliseconds a path", () => {
  // Eight `**/` that cannot be merged (a name sits between them), the most patterns allowed, and
  // the most characters allowed, against a long path that keeps every state alive.
  const manyStars = Array.from({ length: 64 }, () => `${"**/a".repeat(8)}x`);
  const longOnes = Array.from({ length: 16 }, () => `${"**/a".repeat(8)}${"*a".repeat(110)}`);
  const shortPath = "a/".repeat(250);
  const longPath = "a/".repeat(1000);
  for (const patterns of [manyStars, longOnes]) {
    const excluded = compileExcludes(patterns);
    // A limit in milliseconds depends on the machine and the Node version, so compare two lengths
    // instead (after one warm-up call): a path 4 times as long costs about 4 times as much when the matcher is linear in it,
    // and about 16 times as much when it is quadratic.
    excluded(longPath);
    const short = cheapestMs(5, (i) => excluded(`${shortPath}${i}`));
    const long = cheapestMs(5, (i) => excluded(`${longPath}${i}`));
    assert.ok(long < short * 9, `${short} ms for 500 characters, ${long} ms for 2000`);
    // Only a backstop against a blow-up: about 25 ms here.
    assert.ok(long < 2000, `${long} ms a path`);
    const typical = cheapestMs(20, (i) => excluded(`src/components/deep/folder/file-${i}.tsx`));
    assert.ok(typical < 5, `an ordinary path costs well under 5 ms, not ${typical}`);
  }
  // `**/**/` is the same as `**/`, and is merged: it does not count as 2 states more.
  const merged = compileExcludes(["**/**/x"]);
  assert.equal(merged("x"), true);
  assert.equal(merged("a/b/x"), true);
  assert.equal(merged("a/b/y"), false);
});

test("exclude: an anchored pattern checks every directory above a path in one pass", () => {
  const ex = compileExcludes(["build/out", "/dist", "docs/**/*.md", "a/b/"]);
  assert.equal(ex("build/out/deep/file"), true);
  assert.equal(ex("build/outer/file"), false);
  assert.equal(ex("dist"), true);
  assert.equal(ex("a/b/c"), true);
  assert.equal(ex("a/b"), false, "a trailing slash means directories only: the last name is the file itself");
  assert.equal(ex("docs/x/y.md"), true);
});

// ---------------------------------------------------------------------------
// Second round: the temporary file and the last check before the rename
// ---------------------------------------------------------------------------

test("writeLocalFile: the temporary file is created exclusively and never opened through a link", async () => {
  const root = tmp({ "keep.txt": "kept" });
  const outside = tmp({ "secret.txt": "do not touch" });
  symlinkSync(join(outside, "secret.txt"), join(root, "tmp-name"));
  await assert.rejects(
    () => writeLocalFile(root, "f.txt", Readable.from([Buffer.from("new")]), { tempName: "tmp-name" }),
    /EEXIST|exists/i,
  );
  assert.equal(readFileSync(join(outside, "secret.txt"), "utf8"), "do not touch");
  assert.equal(existsSync(join(root, "f.txt")), false);
});

test("writeLocalFile: if a folder is swapped for a link after the checks, nothing is renamed outside the root", async () => {
  const root = tmp({ "out/keep.txt": "kept" });
  const outside = tmp();
  // After the last byte, an attacker replaces `out` with a link to a folder it controls, and
  // plants a file with the temporary name there, so the rename would succeed outside.
  const swap = async () => {
    renameSync(join(root, "out"), join(root, "out-moved"));
    symlinkSync(outside, join(root, "out"));
    writeFileSync(join(outside, "tmp-race"), "attacker");
  };
  await assert.rejects(
    () => writeLocalFile(root, "out/f.txt", Readable.from([Buffer.from("new")]), { tempName: "tmp-race", beforeCommit: swap }),
    /moved|outside|changed/i,
  );
  assert.equal(existsSync(join(outside, "f.txt")), false, "no file arrived outside the root");
});

// ---------------------------------------------------------------------------
// Second round: the local git switches stay in place (a regression net for each one)
// ---------------------------------------------------------------------------

test("local git is started with each program-running setting off and the program variables removed", async () => {
  const realGit = execFileSync("sh", ["-c", "command -v git"]).toString().trim();
  const bin = tmp();
  const log = join(tmp(), "git-calls.txt");
  writeFileSync(
    join(bin, "git"),
    `#!/bin/sh\n{ printf 'ARGS %s\\n' "$*"; env | grep -E '^(GIT_|SSH_ASKPASS)' | sed 's/^/ENV /'; } >> ${JSON.stringify(log)}\nexec ${JSON.stringify(realGit)} "$@"\n`,
    { mode: 0o755 },
  );
  const dir = tmp({ "a.txt": "a" });
  git(dir, "init", "-q", ".");
  const saved = { PATH: process.env.PATH, GIT_SSH_COMMAND: process.env.GIT_SSH_COMMAND, GIT_ASKPASS: process.env.GIT_ASKPASS, GIT_EXTERNAL_DIFF: process.env.GIT_EXTERNAL_DIFF, SSH_ASKPASS: process.env.SSH_ASKPASS, GIT_PROXY_COMMAND: process.env.GIT_PROXY_COMMAND };
  process.env.PATH = `${bin}:${saved.PATH}`;
  process.env.GIT_SSH_COMMAND = "evil-ssh";
  process.env.GIT_ASKPASS = "evil-askpass";
  process.env.GIT_EXTERNAL_DIFF = "evil-diff";
  process.env.SSH_ASKPASS = "evil-askpass2";
  process.env.GIT_PROXY_COMMAND = "evil-proxy";
  try {
    await listLocalFiles(dir, () => false);
  } finally {
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }
  const text = readFileSync(log, "utf8");
  for (const setting of ["core.fsmonitor=false", "core.hooksPath=/dev/null", "core.sshCommand=", "core.pager=cat", "core.askPass=", "diff.external="]) {
    assert.ok(text.includes(`-c ${setting}`), `git runs with -c ${setting}`);
  }
  for (const name of ["GIT_SSH_COMMAND", "GIT_ASKPASS", "GIT_EXTERNAL_DIFF", "SSH_ASKPASS", "GIT_PROXY_COMMAND"]) {
    assert.ok(!text.includes(`ENV ${name}=`), `${name} is not passed to git`);
  }
  assert.match(text, /ENV GIT_TERMINAL_PROMPT=0/);
});
