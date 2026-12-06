import assert from "node:assert/strict";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { after, before, describe, test } from "node:test";

import { syncDirectory } from "@krovacloud/sdk/ssh";

import { describeSync } from "../src/commands/sync.js";
import { addInclude } from "../src/lib/docker-host.js";
import { sanitizeForTerminal } from "../src/lib/output.js";
import { readStagedPull, sshSyncTransport } from "../src/lib/sync-transport.js";
import { type OpenSsh, startOpenSsh } from "./helpers/openssh.js";

// The Cube is not trusted. These tests play a hostile sender and a hostile file name against the
// CLI's own transport, and check what lands on this machine.

let sshd: OpenSsh | undefined;
const dirs: string[] = [];
before(async () => {
  sshd = await startOpenSsh();
});
after(async () => {
  await sshd?.close();
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
});

function tmp(): string {
  const d = mkdtempSync(join(tmpdir(), "krova-cli-hard-"));
  dirs.push(d);
  return d;
}
function put(root: string, files: Record<string, string>): void {
  for (const [name, text] of Object.entries(files)) {
    mkdirSync(dirname(join(root, name)), { recursive: true });
    writeFileSync(join(root, name), text);
  }
}
function names(dir: string, base = ""): string[] {
  const out: string[] = [];
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    const rel = base === "" ? e.name : `${base}/${e.name}`;
    if (e.isDirectory()) out.push(...names(join(dir, e.name), rel));
    else out.push(rel);
  }
  return out.sort();
}
function target() {
  if (!sshd) throw new Error("no sshd");
  return {
    info: { host: sshd.host, port: sshd.port, user: sshd.username, hostKeys: sshd.hostKeys },
    knownHosts: sshd.knownHostsFile,
    identity: sshd.identityFile,
  };
}

// -- terminal escapes -----------------------------------------------------------------------

describe("sanitizeForTerminal", () => {
  test("drops escape sequences and replaces other control characters", () => {
    assert.equal(sanitizeForTerminal("plain name.txt"), "plain name.txt");
    assert.equal(sanitizeForTerminal("a\u001b[31mred\u001b[0m"), "ared");
    assert.equal(sanitizeForTerminal("a\u001b]0;title\u0007b"), "ab");
    assert.equal(sanitizeForTerminal("a\u001b]8;;http://x\u001b\\link\u001b]8;;\u001b\\"), "alink");
    assert.equal(sanitizeForTerminal("tab\there\nnew\rline"), "tab?here?new?line");
    assert.equal(sanitizeForTerminal("c1\u009b2Jend"), "c1end");
    assert.equal(sanitizeForTerminal("bell\u0007and\u007fdel\u0090x"), "bell?and?del?x");
    assert.equal(sanitizeForTerminal("ünï ✓ 日本"), "ünï ✓ 日本");
  });
});

test("the sync listing prints a hostile file name without its escape sequences", () => {
  const text = describeSync(
    {
      direction: "pull",
      transferred: ["out/\u001b[2Jcleared\u001b]0;x\u0007.txt"],
      unchanged: 0,
      deleted: [],
      skipped: [],
      skippedWhy: [],
      source: undefined,
    },
    "web",
    "app",
  );
  // biome-ignore lint/suspicious/noControlCharactersInRegex: that is the point
  assert.doesNotMatch(text.replace(/\n/g, ""), /[\u0000-\u001f\u007f-\u009f]/);
  assert.match(text, /cleared/);
});

test("a pull lists the files it did not copy, each with its reason", () => {
  const text = describeSync(
    {
      direction: "pull",
      transferred: ["out/ok.txt"],
      unchanged: 0,
      deleted: [],
      skipped: ["out/.git/config", "out/a\u001b[2J:b"],
      skippedWhy: [
        { path: "out/.git/config", reason: "a name that is, or can mean, .git, which a pull never writes" },
        { path: "out/a\u001b[2J:b", reason: "a colon in the name" },
      ],
      source: undefined,
    },
    "web",
    "app",
  );
  assert.match(text, /2 files on the Cube not copied/);
  assert.match(text, /skipped out\/\.git\/config: .*\.git/);
  assert.match(text, /a colon in the name/);
  // biome-ignore lint/suspicious/noControlCharactersInRegex: that is the point
  assert.doesNotMatch(text.replace(/\n/g, ""), /[\u0000-\u001f\u007f-\u009f]/);
});

// -- ~/.ssh/config --------------------------------------------------------------------------

describe("addInclude", () => {
  const line = "Include /x/docker/*.conf";
  let home: string;
  let file: string;
  before(() => {
    home = tmp();
  });
  const fresh = () => {
    rmSync(join(home, ".ssh"), { recursive: true, force: true });
    mkdirSync(join(home, ".ssh"), { mode: 0o700 });
    file = join(home, ".ssh", "config");
  };

  test("an Include that sits inside a Host block does not count as present", () => {
    fresh();
    writeFileSync(file, `Host work\n  User me\n  ${line}\n`, { mode: 0o600 });
    assert.equal(addInclude(file, line), "added");
    assert.ok(readFileSync(file, "utf8").startsWith(`${line}\n`), "the new line is first, before any Host");
  });

  test("an Include after a Match block does not count either, but one before any Host does", () => {
    fresh();
    writeFileSync(file, `Match host x\n${line}\n`, { mode: 0o600 });
    assert.equal(addInclude(file, line), "added");
    fresh();
    writeFileSync(file, `# my config\nServerAliveInterval 30\n${line}\nHost a\n  User b\n`, { mode: 0o600 });
    assert.equal(addInclude(file, line), "present");
  });

  test("writes a new file and renames it into place: no partial file, no temp file left", () => {
    fresh();
    writeFileSync(file, "Host a\n", { mode: 0o640 });
    chmodSync(file, 0o640);
    const inodeBefore = statSync(file).ino;
    addInclude(file, line);
    assert.notEqual(statSync(file).ino, inodeBefore, "a new file replaced the old one");
    assert.equal(statSync(file).mode & 0o777, 0o640);
    assert.deepEqual(readdirSync(join(home, ".ssh")).sort(), ["config", "config.krova-backup"]);
  });

  test("a symlinked config keeps its link and its target is replaced atomically", { skip: process.platform === "win32" }, () => {
    fresh();
    const real = join(home, "dotfiles", "ssh_config");
    put(home, { "dotfiles/ssh_config": "Host a\n" });
    symlinkSync(real, file);
    addInclude(file, line);
    assert.ok(statSync(file).isFile());
    assert.ok(readFileSync(real, "utf8").startsWith(`${line}\n`));
    assert.equal(readdirSync(join(home, "dotfiles")).length, 1, "no temp file next to the real file");
  });
});

// -- what the Cube sends back to a pull -----------------------------------------------------

describe("readStagedPull", () => {
  test("accepts exactly the requested regular files, and refuses anything else the sender added", () => {
    const staging = tmp();
    put(staging, { "out/a.txt": "a", "out/sub/b.txt": "b" });
    assert.deepEqual(
      readStagedPull(staging, ["out/a.txt", "out/sub/b.txt"], ["out"]).map((f) => f.rel),
      ["out/a.txt", "out/sub/b.txt"],
    );
    assert.throws(() => readStagedPull(staging, ["out/a.txt"], ["out"]), /not asked for/);

    const extra = tmp();
    put(extra, { "out/a.txt": "a", "evil.txt": "e" });
    assert.throws(() => readStagedPull(extra, ["out/a.txt"], ["out"]), /evil\.txt.*not asked for/);

    const hidden = tmp();
    put(hidden, { "out/a.txt": "a", "out/.git/config": "[core]" });
    assert.throws(() => readStagedPull(hidden, ["out/a.txt"], ["out"]), /not asked for/);
  });

  test("checks against what the caller requested, not against the list the Cube gave", () => {
    const staging = tmp();
    put(staging, { "out/a.txt": "a", "package.json": "{}", ".github/workflows/ci.yml": "on: push" });
    // A lying Cube put its own extra files in the list, so they are in `files`, but nobody asked for them.
    assert.throws(
      () => readStagedPull(staging, ["out/a.txt", "package.json", ".github/workflows/ci.yml"], ["out"]),
      /package\.json.*not asked for|ci\.yml.*not asked for/,
    );
    const onlyOut = tmp();
    put(onlyOut, { "out/a.txt": "a" });
    assert.deepEqual(
      readStagedPull(onlyOut, ["out/a.txt"], ["out"]).map((f) => f.rel),
      ["out/a.txt"],
    );
    const sibling = tmp();
    put(sibling, { "outer/a.txt": "a" });
    assert.throws(() => readStagedPull(sibling, ["outer/a.txt"], ["out"]), /not asked for/, "out is not outer");
  });

  test("refuses a symlink even when its name was requested",{ skip: process.platform === "win32" }, () => {
    const staging = tmp();
    put(staging, { "out/a.txt": "a" });
    symlinkSync("/etc/passwd", join(staging, "out", "link"));
    assert.throws(() => readStagedPull(staging, ["out/a.txt", "out/link"], ["out"]), /not a regular file/);
  });
});

describe("pull with a hostile rsync sender", () => {
  function fakeRsync(body: string): { program: string; argsFile: string } {
    const dir = tmp();
    const argsFile = join(dir, "args.txt");
    const program = join(dir, "rsync");
    writeFileSync(
      program,
      `#!/bin/sh\nfor a in "$@"; do last="$a"; printf '%s\\n' "$a" >> ${JSON.stringify(argsFile)}; done\ncat > /dev/null\n${body}\n`,
      { mode: 0o755 },
    );
    return { program, argsFile };
  }
  function cube(files: Record<string, string>): string {
    const dest = join(tmp(), "app");
    put(dest, files);
    return dest;
  }

  test("an honest sender: the files arrive, the execute bit stays, and rsync gets the no-links options", async (t) => {
    if (!sshd) return t.skip("no sshd binary on this machine");
    const { program, argsFile } = fakeRsync(
      'mkdir -p "$last/out" && printf "report" > "$last/out/r.txt" && printf "#!/bin/sh" > "$last/out/run.sh" && chmod 755 "$last/out/run.sh"',
    );
    const dest = cube({ "out/r.txt": "report", "out/run.sh": "#!/bin/sh" });
    const local = tmp();
    const res = await syncDirectory(sshSyncTransport(target(), { rsync: program }), local, dest, { pull: ["out"] });
    assert.deepEqual(res.transferred, ["out/r.txt", "out/run.sh"]);
    assert.equal(readFileSync(join(local, "out", "r.txt"), "utf8"), "report");
    assert.equal(statSync(join(local, "out", "run.sh")).mode & 0o111, 0o111);
    const args = readFileSync(argsFile, "utf8").split("\n");
    for (const flag of ["--no-links", "--no-perms", "--no-owner", "--no-group", "--no-devices", "--no-specials"]) {
      assert.ok(args.includes(flag), `rsync is run with ${flag}`);
    }
    assert.ok(!args.includes(`${local}/`), "rsync never writes into the local folder itself");
  });

  test("a sender that adds a symlink, an unrequested file or a .git: nothing at all is written locally", async (t) => {
    if (!sshd) return t.skip("no sshd binary on this machine");
    const { program } = fakeRsync(
      'mkdir -p "$last/out/.git/hooks" && printf "ok" > "$last/out/r.txt" && printf "[core]" > "$last/out/.git/config" && ln -s /etc/passwd "$last/out/link" && printf "x" > "$last/evil.txt"',
    );
    const dest = cube({ "out/r.txt": "ok" });
    const local = tmp();
    put(local, { "mine.txt": "mine" });
    await assert.rejects(
      () => syncDirectory(sshSyncTransport(target(), { rsync: program }), local, dest, { pull: ["out"] }),
      /not asked for|not a regular file/,
    );
    assert.deepEqual(names(local), ["mine.txt"]);
  });

  test("a symlink already in the local folder is not followed, with rsync or without it", async (t) => {
    if (!sshd) return t.skip("no sshd binary on this machine");
    for (const tools of [{}, { rsync: "krova-no-such-rsync" }]) {
      const outside = tmp();
      const local = tmp();
      symlinkSync(outside, join(local, "out"));
      const dest = cube({ "out/f.txt": "from the cube" });
      await assert.rejects(
        () => syncDirectory(sshSyncTransport(target(), tools), local, dest, { pull: ["out"] }),
        /symbolic link/,
        JSON.stringify(tools),
      );
      assert.equal(existsSync(join(outside, "f.txt")), false, JSON.stringify(tools));
    }
  });

  test("a pulled .git, hooks and node_modules never arrive, with rsync or without it", async (t) => {
    if (!sshd) return t.skip("no sshd binary on this machine");
    for (const tools of [{}, { rsync: "krova-no-such-rsync" }]) {
      const dest = cube({
        "x/ok.txt": "ok",
        "x/.git/config": "[core]\n\tfsmonitor = touch /tmp/never\n",
        "x/.git/hooks/pre-commit": "#!/bin/sh\n",
        "x/node_modules/p/i.js": "x",
        "x/.husky/pre-commit": "x",
      });
      const local = tmp();
      const res = await syncDirectory(sshSyncTransport(target(), tools), local, dest, { pull: ["x"] });
      assert.deepEqual(res.transferred, ["x/ok.txt"], JSON.stringify(tools));
      assert.deepEqual(names(local), ["x/ok.txt"], JSON.stringify(tools));
    }
  });
});

// -- tar push: a file name that looks like an option ------------------------------------------

test("push by tar sends a file whose name starts with a dash as a file, not as an option", async (t) => {
  if (!sshd) return t.skip("no sshd binary on this machine");
  const local = tmp();
  put(local, { "--version": "v", "-C": "c", "ok.txt": "ok" });
  const dest = join(tmp(), "app");
  const res = await syncDirectory(sshSyncTransport(target(), { rsync: "krova-no-such-rsync" }), local, dest);
  assert.deepEqual([...res.transferred].sort(), ["--version", "-C", "ok.txt"]);
  assert.equal(readFileSync(join(dest, "--version"), "utf8"), "v");
  assert.equal(readFileSync(join(dest, "-C"), "utf8"), "c");
});
