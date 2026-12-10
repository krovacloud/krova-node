import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";

import { type Config, resolve } from "../src/lib/config.js";

// A saved context whose base URL is cleartext to a non-loopback host must not lock the user out
// of the commands that make no API call: they have to be able to log out of it, and the refusal
// they do get has to say how to recover.

let tmp: string;
let registry: Server;
let registryUrl: string;

before(async () => {
  tmp = mkdtempSync(join(tmpdir(), "krova-guard-"));
  registry = createServer((_req, res) => {
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ version: "0.0.1" }));
  });
  await new Promise<void>((done) => registry.listen(0, "127.0.0.1", done));
  registryUrl = `http://127.0.0.1:${(registry.address() as AddressInfo).port}`;
});

after(async () => {
  await new Promise<void>((done, fail) => registry.close((err) => (err ? fail(err) : done())));
  rmSync(tmp, { recursive: true, force: true });
});

interface Run {
  code: number | null;
  stdout: string;
  stderr: string;
}

function runCli(args: string[], configHome: string, env: Record<string, string> = {}): Promise<Run> {
  const entry = join(import.meta.dirname, "..", "dist", "index.js");
  return new Promise((done) => {
    const child = spawn(process.execPath, [entry, ...args], {
      env: {
        ...process.env,
        HOME: "/nonexistent-krova-home",
        XDG_CONFIG_HOME: configHome,
        KROVA_API_KEY: "",
        KROVA_CONTEXT: "",
        KROVA_BASE_URL: "",
        KROVA_ALLOW_INSECURE_BASE_URL: "",
        KROVA_NPM_REGISTRY: registryUrl,
        ...env,
      },
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (d) => {
      stdout += d;
    });
    child.stderr.on("data", (d) => {
      stderr += d;
    });
    child.on("close", (code) => done({ code, stdout, stderr }));
  });
}

/** A config home with a current context `lab` saved with a cleartext base URL to a private host. */
function insecureHome(name: string): { home: string; file: string } {
  const home = join(tmp, name);
  mkdirSync(join(home, "krova"), { recursive: true });
  const file = join(home, "krova", "config.json");
  writeFileSync(
    file,
    JSON.stringify({
      currentContext: "lab",
      contexts: [
        { name: "lab", apiKey: "kro_lab_key", spaceId: "space_1", baseUrl: "http://krova.internal" },
        { name: "other", apiKey: "kro_other_key", spaceId: "space_2" },
      ],
    }),
    { mode: 0o600 },
  );
  return { home, file };
}

test("`auth logout --context lab` works for a context saved with a cleartext base URL", async () => {
  const { home, file } = insecureHome("logout");
  const run = await runCli(["auth", "logout", "--context", "lab"], home);
  assert.equal(run.code, 0, run.stderr);
  assert.match(run.stdout, /Logged out of lab/);
  const cfg = JSON.parse(readFileSync(file, "utf8")) as Config;
  assert.deepEqual(cfg.contexts?.map((c) => c.name), ["other"]);
});

test("`auth status --offline` and `version` run with a cleartext base URL", async () => {
  const { home } = insecureHome("offline");
  const status = await runCli(["auth", "status", "--offline"], home);
  assert.equal(status.code, 0, status.stderr);
  assert.match(status.stdout, /http:\/\/krova\.internal/);
  const version = await runCli(["version"], home);
  assert.equal(version.code, 0, version.stderr);
  assert.match(version.stdout, /^krova /);
});

test("`update` runs with a cleartext base URL, since it only asks the npm registry", async () => {
  const { home } = insecureHome("update");
  const run = await runCli(["update"], home);
  assert.equal(run.code, 0, run.stderr);
  assert.match(run.stdout, /krova 0\.0\.1/);
});

test("`context` commands run with a cleartext base URL", async () => {
  const { home } = insecureHome("context");
  const list = await runCli(["context", "list"], home);
  assert.equal(list.code, 0, list.stderr);
  const rm = await runCli(["context", "rm", "lab"], home);
  assert.equal(rm.code, 0, rm.stderr);
});

test("a command that calls the API still refuses a cleartext base URL, and says how to recover", async () => {
  const { home } = insecureHome("refuse");
  for (const args of [["cubes", "list"], ["auth", "status"], ["whoami"]]) {
    const run = await runCli(args, home);
    assert.equal(run.code, 1, args.join(" "));
    assert.match(run.stderr, /http:\/\/krova\.internal/);
    assert.match(run.stderr, /--allow-insecure-base-url/);
    assert.match(run.stderr, /KROVA_ALLOW_INSECURE_BASE_URL/);
    assert.match(run.stderr, /krova context rm lab/);
  }
});

test("the refusal names no context when the URL came from a flag or the environment", async () => {
  const { home } = insecureHome("refuse-flag");
  const flag = await runCli(["cubes", "list", "--base-url", "http://krova.internal"], home);
  assert.equal(flag.code, 1);
  assert.match(flag.stderr, /--allow-insecure-base-url/);
  assert.doesNotMatch(flag.stderr, /context rm/);
  const env = await runCli(["cubes", "list"], home, { KROVA_BASE_URL: "http://krova.internal", KROVA_CONTEXT: "other" });
  assert.equal(env.code, 1);
  assert.doesNotMatch(env.stderr, /context rm/);
});

test("KROVA_ALLOW_INSECURE_BASE_URL lifts the refusal like the flag does", () => {
  const cfg: Config = { contexts: [] };
  const saved = process.env.KROVA_ALLOW_INSECURE_BASE_URL;
  try {
    for (const on of ["1", "true", "yes", " TRUE ", "Yes"]) {
      process.env.KROVA_ALLOW_INSECURE_BASE_URL = on;
      const res = resolve(cfg, { baseUrl: "http://krova.internal" });
      assert.equal(res.baseUrl, "http://krova.internal/api/v1", on);
      assert.equal(res.allowInsecureBaseUrl, true, on);
    }
    for (const off of ["", "0", "false", "no", "on", "2"]) {
      process.env.KROVA_ALLOW_INSECURE_BASE_URL = off;
      assert.throws(() => resolve(cfg, { baseUrl: "http://krova.internal" }), /--allow-insecure-base-url/, off);
    }
  } finally {
    if (saved === undefined) delete process.env.KROVA_ALLOW_INSECURE_BASE_URL;
    else process.env.KROVA_ALLOW_INSECURE_BASE_URL = saved;
  }
});

test("resolve can skip the base URL check for a command that makes no API call", () => {
  const cfg: Config = { contexts: [] };
  const res = resolve(cfg, { baseUrl: "http://krova.internal" }, { checkBaseUrl: false });
  assert.equal(res.baseUrl, "http://krova.internal/api/v1");
  assert.equal(res.allowInsecureBaseUrl, false);
});
