import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import {
  assertDeleteTarget,
  assertPullPath,
  assertRemoteRoot,
  compileExcludes,
  listLocalFiles,
} from "../src/sync.js";

function tree(files: Record<string, string>): string {
  const dir = mkdtempSync(join(tmpdir(), "krova-sync-"));
  for (const [name, text] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, name)), { recursive: true });
    writeFileSync(join(dir, name), text);
  }
  return dir;
}

const git = (dir: string, ...args: string[]) =>
  execFileSync("git", ["-c", "user.email=t@example.com", "-c", "user.name=t", ...args], {
    cwd: dir,
    stdio: "pipe",
  });

// -- exclude patterns --------------------------------------------------------

test("exclude: a pattern with no slash matches that name at any depth", () => {
  const ex = compileExcludes(["*.log", "tmp"]);
  assert.equal(ex("a.log"), true);
  assert.equal(ex("deep/dir/b.log"), true);
  assert.equal(ex("src/tmp/file.txt"), true, "everything under a matching directory is excluded");
  assert.equal(ex("src/tmpx/file.txt"), false);
  assert.equal(ex("src/main.ts"), false);
});

test("exclude: a pattern with a slash is anchored to the sync root", () => {
  const ex = compileExcludes(["build/out", "/dist", "docs/*.md"]);
  assert.equal(ex("build/out/a.js"), true);
  assert.equal(ex("x/build/out/a.js"), false);
  assert.equal(ex("dist/a.js"), true);
  assert.equal(ex("x/dist/a.js"), false);
  assert.equal(ex("docs/readme.md"), true);
  assert.equal(ex("docs/sub/readme.md"), false, "* does not cross a slash");
});

test("exclude: ** crosses slashes and a trailing slash means directories only", () => {
  const ex = compileExcludes(["docs/**/*.md", "cache/"]);
  assert.equal(ex("docs/a/b/c.md"), true);
  assert.equal(ex("docs/c.md"), true);
  assert.equal(ex("cache/x"), true);
  assert.equal(ex("cache"), false, "a file named cache is not a directory");
  assert.equal(ex("src/cache/x"), true);
});

test("exclude: ? matches one character, regex characters are literal", () => {
  const ex = compileExcludes(["a?.txt", "x+y(1).js"]);
  assert.equal(ex("ab.txt"), true);
  assert.equal(ex("a.txt"), false);
  assert.equal(ex("x+y(1).js"), true);
  assert.equal(ex("xxy(1).js"), false);
});

test("exclude: negation and empty patterns are refused", () => {
  assert.throws(() => compileExcludes(["!keep.txt"]), /negat/i);
  assert.throws(() => compileExcludes([""]), /empty/i);
  assert.throws(() => compileExcludes(["a\0b"]), /NUL/);
});

test("exclude: a path too long to check is treated as excluded, so it is never sent or deleted", () => {
  const ex = compileExcludes(["*.log"]);
  assert.equal(ex(`dir/${"x".repeat(5000)}`), true);
  assert.equal(ex("dir/short.txt"), false);
});

// -- remote path rules -------------------------------------------------------

test("remote root: empty, ~ forms and NUL are refused; plain and absolute paths pass", () => {
  assert.throws(() => assertRemoteRoot(""), /empty/i);
  assert.throws(() => assertRemoteRoot("~"), /~/);
  assert.throws(() => assertRemoteRoot("~/proj"), /~/);
  assert.throws(() => assertRemoteRoot("a\0b"), /NUL/);
  assert.equal(assertRemoteRoot("proj"), "proj");
  assert.equal(assertRemoteRoot("/srv/app/"), "/srv/app");
  assert.equal(assertRemoteRoot("./a/../b"), "b");
});

test("delete target: / , the home directory and its spellings are refused", () => {
  for (const bad of ["/", ".", "", "$HOME", "${HOME}", "~", "~/", "/root", "/root/", "/home/ubuntu", "/home", "//", "/./"]) {
    assert.throws(() => assertDeleteTarget(bad), /delete/i, `refused: ${JSON.stringify(bad)}`);
  }
  assert.throws(() => assertDeleteTarget(".."), /delete/i);
  assert.throws(() => assertDeleteTarget("a/../.."), /delete/i);
  for (const ok of ["proj", "/srv/app", "/home/ubuntu/proj", "/root/proj", "work/x"]) {
    assert.doesNotThrow(() => assertDeleteTarget(ok), `allowed: ${ok}`);
  }
});

test("delete target: a system folder is refused", () => {
  for (const bad of ["/etc", "/usr", "/var", "/home/other"]) {
    assert.throws(() => assertDeleteTarget(bad), /delete/i, bad);
  }
});

test("pull path: must stay under the sync root", () => {
  assert.equal(assertPullPath("out/results.xml"), "out/results.xml");
  assert.equal(assertPullPath("./out/"), "out");
  assert.throws(() => assertPullPath("../etc/passwd"), /outside|\.\./);
  assert.throws(() => assertPullPath("a/../../x"), /outside|\.\./);
  assert.throws(() => assertPullPath("/etc/passwd"), /relative/);
  assert.throws(() => assertPullPath(""), /empty/i);
  assert.throws(() => assertPullPath("."), /root|empty|whole/i);
  assert.throws(() => assertPullPath("a\nb"), /control/);
});

// -- local file list ---------------------------------------------------------

test("list: a git repo gives tracked and untracked files, never ignored ones, .git or node_modules", async () => {
  const dir = tree({
    "src/a.ts": "a",
    "src/b.ts": "b",
    ".gitignore": "dist/\n*.log\n",
    "dist/out.js": "x",
    "run.log": "x",
    "node_modules/pkg/index.js": "x",
    "sub/node_modules/pkg/index.js": "x",
  });
  try {
    git(dir, "init", "-q");
    git(dir, "add", "src/a.ts");
    writeFileSync(join(dir, "untracked.txt"), "u");
    const res = await listLocalFiles(dir, compileExcludes([]));
    assert.equal(res.source, "git");
    assert.deepEqual(res.files, [".gitignore", "src/a.ts", "src/b.ts", "untracked.txt"]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("list: a file tracked and then deleted from disk is left out", async () => {
  const dir = tree({ "keep.txt": "k", "gone.txt": "g" });
  try {
    git(dir, "init", "-q");
    git(dir, "add", ".");
    git(dir, "commit", "-q", "-m", "x");
    rmSync(join(dir, "gone.txt"));
    const res = await listLocalFiles(dir, compileExcludes([]));
    assert.deepEqual(res.files, ["keep.txt"]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("list: a folder inside a repo lists only its own files, relative to it", async () => {
  const dir = tree({ "top.txt": "t", "pkg/a.txt": "a", "pkg/deep/b.txt": "b" });
  try {
    git(dir, "init", "-q");
    const res = await listLocalFiles(join(dir, "pkg"), compileExcludes([]));
    assert.equal(res.source, "git");
    assert.deepEqual(res.files, ["a.txt", "deep/b.txt"]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("list: outside a git repo the walker skips .git and node_modules at any depth", async () => {
  const dir = tree({
    "a.txt": "a",
    "d/b.txt": "b",
    ".git/config": "x",
    "node_modules/p/i.js": "x",
    "d/node_modules/p/i.js": "x",
    "ignored.log": "x",
  });
  try {
    const res = await listLocalFiles(dir, compileExcludes(["*.log"]));
    assert.equal(res.source, "walk");
    assert.deepEqual(res.files, ["a.txt", "d/b.txt"]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("list: symlinks are reported as skipped, not followed", async () => {
  const dir = tree({ "real.txt": "r" });
  try {
    symlinkSync(join(dir, "real.txt"), join(dir, "link.txt"));
    const res = await listLocalFiles(dir, compileExcludes([]));
    assert.deepEqual(res.files, ["real.txt"]);
    assert.deepEqual(res.skipped, ["link.txt"]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("list: user excludes also apply inside a git repo", async () => {
  const dir = tree({ "a.ts": "a", "gen/x.ts": "x", "notes.md": "n" });
  try {
    git(dir, "init", "-q");
    const res = await listLocalFiles(dir, compileExcludes(["gen/", "*.md"]));
    assert.deepEqual(res.files, ["a.ts"]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("list: a missing or non-directory localDir is a clear error", async () => {
  await assert.rejects(() => listLocalFiles(join(tmpdir(), "krova-sync-nope-xyz"), compileExcludes([])), /not a directory|ENOENT|exist/i);
});

test("delete target: the system folders under /usr and /var are refused, projects beside them are not", () => {
  for (const bad of [
    "/usr/bin", "/usr/sbin", "/usr/lib", "/usr/lib64", "/usr/lib32", "/usr/libx32", "/usr/libexec",
    "/usr/lib/systemd", "/usr/bin/x", "//usr//bin/", "/srv/../usr/lib", "/usr/local", "/usr/local/bin",
    "/usr/local/lib", "/usr/share", "/usr/include", "/usr/src", "/usr/games", "/var/lib", "/var/log",
    "/var/cache", "/var/spool", "/var/run", "/var/lock", "/run/lock", "/boot/efi", "/proc/1", "/sys/kernel",
    "/lib32", "/libx32", "/mnt", "/media", "/snap", "/lost+found",
  ]) {
    assert.throws(() => assertDeleteTarget(bad), /system folder/, bad);
  }
  for (const ok of [
    "/opt", "/srv", "/usr/src/app", "/usr/share/nginx/html", "/usr/local/app", "/var/www/app", "/var/lib/myapp",
    "/opt/app", "/srv/app", "/mnt/data/app", "usr/bin", "lib",
  ]) {
    assert.doesNotThrow(() => assertDeleteTarget(ok), `allowed: ${ok}`);
  }
});
