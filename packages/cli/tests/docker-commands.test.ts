import assert from "node:assert/strict";
import { spawn } from "node:child_process";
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
import { join } from "node:path";
import { after, before, beforeEach, describe, test } from "node:test";

import { buildDockerHost } from "@krovacloud/sdk/docker";

import { addInclude, includeLine, writeDockerHostFiles } from "../src/lib/docker-host.js";
import { buildProgram } from "../src/program.js";
import { type SshFixture, startSshFixture } from "./helpers/ssh-fixture.js";

const info = {
  host: "cube.example.test",
  port: 2222,
  user: "ubuntu",
  hostKeys: [{ type: "ssh-ed25519", key: "AAAAC3NzaC1lZDI1NTE5AAAAIFakeKeyForTests0123456789abcdefghij" }],
};

const mode = (p: string) => statSync(p).mode & 0o777;

describe("command tree", () => {
  test("docker-context and docker-env exist and take --identity, --alias and --add-include", () => {
    for (const name of ["docker-context", "docker-env"]) {
      const cmd = buildProgram().commands.find((c) => c.name() === name);
      assert.ok(cmd, `${name} exists`);
      const longs = cmd.options.map((o) => o.long);
      for (const flag of ["--identity", "--alias", "--add-include"]) assert.ok(longs.includes(flag), `${name} has ${flag}`);
    }
    const ctx = buildProgram().commands.find((c) => c.name() === "docker-context");
    assert.ok(ctx?.options.some((o) => o.long === "--name"));
  });
});

describe("writeDockerHostFiles", () => {
  let dir: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "krova-dockerfiles-"));
  });
  after(() => rmSync(dir, { recursive: true, force: true }));

  test("writes one config file and one known_hosts file per Cube, private to the user", () => {
    const target = join(dir, "docker");
    const host = buildDockerHost(info, "cube_1", { knownHostsFile: join(target, "krova-cube-1.known_hosts") });
    const files = writeDockerHostFiles(host, target);
    assert.equal(files.configFile, join(target, "krova-cube-1.conf"));
    assert.equal(files.knownHostsFile, join(target, "krova-cube-1.known_hosts"));
    assert.equal(readFileSync(files.configFile, "utf8"), host.sshConfig);
    assert.equal(readFileSync(files.knownHostsFile, "utf8"), host.knownHosts);
    if (process.platform !== "win32") {
      assert.equal(mode(files.configFile), 0o600);
      assert.equal(mode(files.knownHostsFile), 0o600);
      assert.equal(mode(target), 0o700);
    }
  });

  test("a second run replaces the pinned keys (a rebuilt Cube) instead of adding to them", () => {
    const target = join(dir, "docker");
    const first = buildDockerHost(info, "cube_1", { knownHostsFile: join(target, "krova-cube-1.known_hosts") });
    writeDockerHostFiles(first, target);
    const second = buildDockerHost(
      { ...info, hostKeys: [{ type: "ssh-ed25519", key: "AAAAC3NzaC1lZDI1NTE5AAAAINewKeyAfterRebuild0123456789abcdefghijk" }] },
      "cube_1",
      { knownHostsFile: join(target, "krova-cube-1.known_hosts") },
    );
    const files = writeDockerHostFiles(second, target);
    assert.equal(readFileSync(files.knownHostsFile, "utf8"), second.knownHosts);
    assert.doesNotMatch(readFileSync(files.knownHostsFile, "utf8"), /FakeKeyForTests/);
  });
});

describe("includeLine", () => {
  test("is an Include of every .conf file in the directory", () => {
    assert.equal(includeLine("/home/me/.config/krova/docker"), "Include /home/me/.config/krova/docker/*.conf");
  });
  test("quotes a path with a space", () => {
    assert.equal(includeLine("/home/my user/docker"), 'Include "/home/my user/docker/*.conf"');
  });
  test("refuses a path that cannot be written safely", () => {
    for (const bad of ['/a"b', "/a\nb", "/a\\b", "/a%b"]) assert.throws(() => includeLine(bad), /Include/, bad);
  });
});

describe("addInclude", () => {
  let home: string;
  let file: string;
  const line = "Include /x/docker/*.conf";
  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), "krova-sshhome-"));
    file = join(home, ".ssh", "config");
  });
  after(() => rmSync(home, { recursive: true, force: true }));

  test("creates ~/.ssh/config when there is none, private to the user", () => {
    assert.equal(addInclude(file, line), "added");
    assert.equal(readFileSync(file, "utf8"), `${line}\n\n`);
    if (process.platform !== "win32") {
      assert.equal(mode(file), 0o600);
      assert.equal(mode(join(home, ".ssh")), 0o700);
    }
  });

  test("puts the line first and keeps every existing line, with a backup of the original", () => {
    mkdirSync(join(home, ".ssh"), { mode: 0o700 });
    const original = "Host *\n  ServerAliveInterval 30\n\nHost work\n  User me\n";
    writeFileSync(file, original, { mode: 0o640 });
    chmodSync(file, 0o640);
    assert.equal(addInclude(file, line), "added");
    assert.equal(readFileSync(file, "utf8"), `${line}\n\n${original}`);
    assert.equal(readFileSync(`${file}.krova-backup`, "utf8"), original);
    if (process.platform !== "win32") assert.equal(mode(file), 0o640, "the file's own mode is kept");
  });

  test("is a no-op when the line is already there", () => {
    addInclude(file, line);
    const once = readFileSync(file, "utf8");
    assert.equal(addInclude(file, line), "present");
    assert.equal(readFileSync(file, "utf8"), once);
  });

  test("writes through a symlinked config instead of replacing the link", { skip: process.platform === "win32" }, () => {
    mkdirSync(join(home, ".ssh"), { mode: 0o700 });
    const real = join(home, "dotfiles-config");
    writeFileSync(real, "Host a\n");
    symlinkSync(real, file);
    addInclude(file, line);
    assert.ok(statSync(file).isFile());
    assert.match(readFileSync(real, "utf8"), /^Include .*\n\nHost a\n$/);
  });
});

// ── End to end: the built CLI, a mock API and a fake docker ─────────────────

describe("docker-env and docker-context", () => {
  let fx: SshFixture;
  let work: string;
  let binDir: string;
  let logPath: string;
  let xdg: string;
  let home: string;

  const FAKE_DOCKER = `#!${process.execPath}
const fs = require("fs");
const argv = process.argv.slice(2);
fs.appendFileSync(process.env.FAKE_LOG, JSON.stringify({ argv, dockerHost: process.env.DOCKER_HOST ?? null }) + "\\n");
if (argv[0] === "context" && argv[1] === "inspect") process.exit(process.env.FAKE_CONTEXT_EXISTS ? 0 : 1);
process.exit(0);
`;

  before(async () => {
    fx = await startSshFixture();
    work = mkdtempSync(join(tmpdir(), "krova-docker-e2e-"));
    binDir = join(work, "bin");
    xdg = join(work, "xdg");
    home = join(work, "home");
    logPath = join(work, "log.jsonl");
    mkdirSync(binDir);
    mkdirSync(home);
    writeFileSync(join(binDir, "docker"), FAKE_DOCKER);
    chmodSync(join(binDir, "docker"), 0o755);
  });
  after(async () => {
    await fx.close();
    rmSync(work, { recursive: true, force: true });
  });
  beforeEach(() => {
    rmSync(logPath, { force: true });
    rmSync(xdg, { recursive: true, force: true });
    rmSync(join(home, ".ssh"), { recursive: true, force: true });
  });

  const entry = join(import.meta.dirname, "..", "dist", "index.js");
  const calls = () =>
    existsSync(logPath)
      ? readFileSync(logPath, "utf8").trim().split("\n").map((l) => JSON.parse(l) as { argv: string[]; dockerHost: string | null })
      : [];

  function runCli(args: string[], extra: Record<string, string> = {}) {
    const argv = [entry, "--api-key", "kro_test", "--space", fx.spaceId, "--base-url", fx.baseUrl, ...args];
    return new Promise<{ code: number | null; stdout: string; stderr: string }>((resolve) => {
      const child = spawn(process.execPath, argv, {
        env: { PATH: `${binDir}:${process.env.PATH ?? ""}`, HOME: home, XDG_CONFIG_HOME: xdg, KROVA_API_KEY: "", FAKE_LOG: logPath, ...extra },
      });
      let stdout = "";
      let stderr = "";
      child.stdout.on("data", (d) => (stdout += d));
      child.stderr.on("data", (d) => (stderr += d));
      child.on("close", (code) => resolve({ code, stdout, stderr }));
    });
  }

  test("docker-env prints one export line and saves the config and pinned keys", async () => {
    const r = await runCli(["docker-env", "web", "-i", fx.keyFile]);
    assert.equal(r.code, 0, r.stderr);
    assert.equal(r.stdout, "export DOCKER_HOST=ssh://krova-cube-1\n");
    const dir = join(xdg, "krova", "docker");
    const conf = readFileSync(join(dir, "krova-cube-1.conf"), "utf8");
    assert.match(conf, /^Host krova-cube-1\n {2}HostName 127\.0\.0\.1\n {2}Port \d+\n {2}User ubuntu\n/);
    assert.match(conf, new RegExp(`IdentityFile "${fx.keyFile.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}"`));
    assert.match(conf, /StrictHostKeyChecking yes/);
    assert.match(readFileSync(join(dir, "krova-cube-1.known_hosts"), "utf8"), /^\[127\.0\.0\.1\]:\d+ ssh-ed25519 \S+\n$/);
  });

  test("without --add-include it tells the user the Include line and leaves ~/.ssh alone", async () => {
    const r = await runCli(["docker-env", "web", "-i", fx.keyFile]);
    assert.match(r.stderr, /Include .*docker\/\*\.conf/);
    assert.match(r.stderr, /--add-include/);
    assert.equal(existsSync(join(home, ".ssh")), false, "~/.ssh was not touched");
  });

  test("--add-include puts the line at the top of ~/.ssh/config, once", async () => {
    mkdirSync(join(home, ".ssh"), { mode: 0o700 });
    writeFileSync(join(home, ".ssh", "config"), "Host old\n  User me\n");
    await runCli(["docker-env", "web", "-i", fx.keyFile, "--add-include"]);
    const again = await runCli(["docker-env", "web", "-i", fx.keyFile, "--add-include"]);
    assert.equal(again.code, 0, again.stderr);
    const text = readFileSync(join(home, ".ssh", "config"), "utf8");
    assert.match(text, new RegExp(`^Include ${join(xdg, "krova", "docker").replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}/\\*\\.conf\\n\\nHost old\\n  User me\\n$`));
    assert.equal(text.match(/^Include /gm)?.length, 1);
    assert.doesNotMatch(again.stderr, /--add-include/, "no instruction once it is in place");
  });

  test("docker-context creates a context for the url, and never switches to it or sets DOCKER_HOST", async () => {
    const r = await runCli(["docker-context", "web", "-i", fx.keyFile]);
    assert.equal(r.code, 0, r.stderr);
    const log = calls();
    const create = log.find((c) => c.argv[1] === "create");
    assert.deepEqual(create?.argv.slice(0, 5), ["context", "create", "krova-cube-1", "--docker", "host=ssh://krova-cube-1"]);
    assert.ok(!log.some((c) => c.argv[1] === "use"), "never `docker context use`");
    assert.ok(log.every((c) => c.dockerHost === null), "DOCKER_HOST is not set for docker");
    assert.match(r.stdout, /docker --context krova-cube-1/);
  });

  test("docker-context --name picks the context name; an existing context is updated", async () => {
    const r = await runCli(["docker-context", "web", "-i", fx.keyFile, "--name", "dev"], { FAKE_CONTEXT_EXISTS: "1" });
    assert.equal(r.code, 0, r.stderr);
    const log = calls();
    assert.deepEqual(log.find((c) => c.argv[1] === "update")?.argv.slice(0, 5), ["context", "update", "dev", "--docker", "host=ssh://krova-cube-1"]);
    assert.ok(!log.some((c) => c.argv[1] === "create"));
  });

  test("a Cube with no pinned host key is refused and nothing is written", async () => {
    const saved = fx.sshInfo.hostKeys;
    fx.sshInfo.hostKeys = [];
    try {
      const r = await runCli(["docker-env", "web", "-i", fx.keyFile]);
      assert.equal(r.code, 1);
      assert.match(r.stderr, /host key/i);
      assert.equal(existsSync(join(xdg, "krova", "docker")), false);
    } finally {
      fx.sshInfo.hostKeys = saved;
    }
  });

  test("a hostile address from the API cannot add lines to the config", async () => {
    const saved = fx.sshInfo.host;
    fx.sshInfo.host = "a.example\n  ProxyCommand touch /tmp/x";
    try {
      const r = await runCli(["docker-env", "web", "-i", fx.keyFile]);
      assert.equal(r.code, 1);
      assert.equal(existsSync(join(xdg, "krova", "docker")), false);
    } finally {
      fx.sshInfo.host = saved;
    }
  });

  test("a missing docker program is a one-line error", async () => {
    const r = await runCli(["docker-context", "web", "-i", fx.keyFile], { PATH: join(work, "empty") });
    assert.equal(r.code, 1);
    assert.match(r.stderr, /`docker` was not found on your PATH/);
  });
});
