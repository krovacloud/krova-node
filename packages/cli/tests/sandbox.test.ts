import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, afterEach, before, beforeEach, describe, it } from "node:test";

import { sandboxOwnerId } from "@krovacloud/sdk/sandbox";

import { plain } from "../src/commands/sandbox.js";
import { buildProgram } from "../src/program.js";
import { runCli, startCli } from "./helpers/mock-api.js";
import { type SandboxFixture, startSandboxFixture } from "./helpers/sandbox-fixture.js";

// `krova sandbox up|down|status|validate` against the built CLI, a fake Krova API and a fake
// Cube sshd that runs real shell commands (see helpers/sandbox-fixture.ts).

const SECRET = "cli-secret-VALUE-77aa11";
let fx: SandboxFixture;
let dir: string;
let keyFile: string;

before(() => {
  dir = mkdtempSync(join(tmpdir(), "krova-cli-sbx-"));
});
after(() => rmSync(dir, { recursive: true, force: true }));
beforeEach(async () => {
  fx = await startSandboxFixture();
  keyFile = join(dir, `id_${Math.random().toString(36).slice(2)}`);
  writeFileSync(keyFile, fx.privateKey, { mode: 0o600 });
  chmodSync(keyFile, 0o600);
});
afterEach(async () => {
  await fx.close();
});

function spec(text: string, name = "proj"): string {
  const folder = join(dir, `${name}-${Math.random().toString(36).slice(2)}`);
  mkdirSync(folder);
  const file = join(folder, "krova.yaml");
  writeFileSync(file, text);
  return file;
}

const env = (extra: Record<string, string> = {}): Record<string, string> => ({
  KROVA_SSH_KEY_FILE: keyFile,
  MY_TOKEN: SECRET,
  ...extra,
});

/** The labels `sandbox up` leaves on a Cube: the id is bound to the Cube's own id (the fixture numbers its Cubes cube_1, cube_2, ...). */
const owned = (name: string, cubeId = "cube_1"): Record<string, string> => ({
  sandbox: name,
  "sandbox-id": sandboxOwnerId(fx.spaceId, name, fx.privateKey, cubeId),
});

/** The approval a spec that reads MY_TOKEN needs when there is no terminal to ask on. */
const ALLOW = ["--allow-secret-env", "MY_TOKEN"];

const GOOD = `version: 1
name: demo
env:
  APP: one
secrets:
  TOKEN: {from: MY_TOKEN}
create: 'echo "have $TOKEN"; printf "%s" "$APP" > "$HOME/app.out"'
ready: 'test -f "$HOME/app.out"'
`;

describe("krova sandbox is registered", () => {
  it("lists up, down, status and validate", () => {
    const sandbox = buildProgram().commands.find((c) => c.name() === "sandbox");
    assert.ok(sandbox);
    assert.deepEqual(sandbox.commands.map((c) => c.name()).sort(), ["down", "prune", "status", "up", "validate"]);
  });
});

describe("krova sandbox up: the template cache", () => {
  const SETUP = `version: 1\nname: demo\nsetup: 'echo built >> "$HOME/builds"'\n`;
  const builds = () => (existsSync(join(fx.home, "builds")) ? readFileSync(join(fx.home, "builds"), "utf8").trim().split("\n").length : 0);
  const run = (args: string[], extra: Record<string, string> = {}) => runCli(fx.client.baseUrl, args, { env: env(extra) });

  it("builds on the first run and forks on the second, and prints the template", async () => {
    const file = spec(SETUP);
    const first = await run(["sandbox", "up", file]);
    assert.equal(first.code, 0, first.stderr);
    assert.match(first.stdout, /Template\s+built, then forked snap_1 \(builder cube_1\)/);
    const down = await run(["sandbox", "down", file, "--yes"]);
    assert.equal(down.code, 0, down.stderr);
    const second = await run(["sandbox", "up", file, "--json"]);
    assert.equal(second.code, 0, second.stderr);
    const out = JSON.parse(second.stdout) as { template: { outcome: string; snapshotId: string } };
    assert.deepEqual([out.template.outcome, out.template.snapshotId], ["hit", "snap_1"]);
    assert.equal(builds(), 1);
  });

  it("--fresh builds again, --max-template-age is read as a duration, and a bad one is refused before any API call", async () => {
    const file = spec(SETUP);
    assert.equal((await run(["sandbox", "up", file])).code, 0);
    assert.equal((await run(["sandbox", "down", file, "--yes"])).code, 0);
    const fresh = await run(["sandbox", "up", file, "--fresh", "--json"]);
    assert.equal(fresh.code, 0, fresh.stderr);
    assert.equal((JSON.parse(fresh.stdout) as { template: { outcome: string } }).template.outcome, "built");
    assert.equal(builds(), 2);
    assert.equal((await run(["sandbox", "down", file, "--yes"])).code, 0);
    const aged = await run(["sandbox", "up", file, "--max-template-age", "7d", "--json"]);
    assert.equal((JSON.parse(aged.stdout) as { template: { outcome: string } }).template.outcome, "hit");

    const mark = fx.requests.length;
    for (const bad of ["14", "0d", "10s", "soon"]) {
      const r = await run(["sandbox", "up", file, "--max-template-age", bad]);
      assert.equal(r.code, 1, bad);
      assert.match(r.stderr, /--max-template-age must be a duration of at least 1 minute/);
    }
    assert.equal(fx.requests.length, mark);
  });

  it("carries on without the cache, and says why, when the API refuses the lookup", async () => {
    fx.failTemplatesList = { status: 403, error: "forbidden_cube_scoped_key" };
    const r = await run(["sandbox", "up", spec(SETUP)]);
    assert.equal(r.code, 0, r.stderr);
    assert.match(r.stdout, /Template\s+not used/);
    assert.match(r.stderr, /warning: The template cache was not used: .*Setup runs on the sandbox Cube instead/);
    assert.equal(builds(), 1);
  });

  it("--dockerfile takes the image and the setup from a Dockerfile, and refuses one that a spec setup would clash with", async () => {
    const file = spec("version: 1\nname: demo\n");
    const dockerfile = join(file, "..", "Dockerfile");
    writeFileSync(dockerfile, 'FROM ubuntu:24.04\nENV GREETING=hi\nRUN echo "$GREETING" >> "$HOME/builds"\n');
    const r = await run(["sandbox", "up", file, "--dockerfile", dockerfile, "--json"]);
    assert.equal(r.code, 0, r.stderr);
    assert.equal((JSON.parse(r.stdout) as { template: { outcome: string } }).template.outcome, "built");
    assert.equal(readFileSync(join(fx.home, "builds"), "utf8"), "hi\n");

    const clash = spec(SETUP);
    const r2 = await run(["sandbox", "up", clash, "--dockerfile", dockerfile]);
    assert.equal(r2.code, 1);
    assert.match(r2.stderr, /a Dockerfile describes the build, so the spec must not also have setup/);

    writeFileSync(dockerfile, "FROM ubuntu:24.04\nCMD [\"x\"]\n");
    const r3 = await run(["sandbox", "up", spec("version: 1\nname: other\n"), "--dockerfile", dockerfile]);
    assert.equal(r3.code, 1);
    assert.match(r3.stderr, /line 2: CMD is not supported/);
  });

  it("refuses a secret value in the setup before any API call", async () => {
    const file = spec(`version: 1\nname: demo\nsecrets:\n  TOKEN: {from: MY_TOKEN}\nsetup: 'echo ${SECRET}'\n`);
    const r = await run(["sandbox", "up", file, ...ALLOW]);
    assert.equal(r.code, 1);
    assert.match(r.stderr, /holds the value of the secret TOKEN/);
    assert.ok(!r.stderr.includes(SECRET));
    assert.deepEqual(fx.requests, []);
  });
});

describe("krova sandbox prune", () => {
  const SETUP = `version: 1\nname: demo\nsetup: 'true'\n`;
  const run = (args: string[]) => runCli(fx.client.baseUrl, args, { env: env() });

  it("deletes the older builders beyond --keep, shows a dry run first, and needs the key", async () => {
    const a = spec(SETUP);
    const b = spec(`version: 1\nname: demo\nsetup: 'true # b'\n`);
    assert.equal((await run(["sandbox", "up", a])).code, 0);
    assert.equal((await run(["sandbox", "down", a, "--yes"])).code, 0);
    assert.equal((await run(["sandbox", "up", b])).code, 0);

    const noKey = await runCli(fx.client.baseUrl, ["sandbox", "prune"], { env: env({ KROVA_SSH_KEY_FILE: "" }) });
    assert.equal(noKey.code, 1);
    assert.match(noKey.stderr, /an SSH private key is needed/);

    const dry = await run(["sandbox", "prune", "--keep", "0", "--dry-run"]);
    assert.equal(dry.code, 0, dry.stderr);
    assert.match(dry.stdout, /Would delete builder cube_1 for h1-/);
    assert.equal(fx.requests.some((q) => q.method === "DELETE" && /cube_1$/.test(q.url)), false);

    const real = await run(["sandbox", "prune", "--keep", "0", "--yes", "--json"]);
    assert.equal(real.code, 0, real.stderr);
    const out = JSON.parse(real.stdout) as { deleted: { id: string }[] };
    assert.equal(out.deleted.length, 2);
    assert.equal(fx.cubes.get("cube_1")?.operation, "deleting");
    const bad = await run(["sandbox", "prune", "--keep", "-1"]);
    assert.equal(bad.code, 1);
    assert.match(bad.stderr, /--keep must be a whole number/);
  });
});

describe("krova sandbox validate", () => {
  it("accepts a good spec and calls no API", async () => {
    const file = spec(GOOD);
    const r = await runCli(fx.client.baseUrl, ["sandbox", "validate", file]);
    assert.equal(r.code, 0, r.stderr);
    assert.match(r.stdout, /is a valid spec \(sandbox "demo"\)/);
    assert.deepEqual(fx.requests, []);
  });

  it("lists every problem and exits 1", async () => {
    const file = spec("version: 1\nname: a b\nimag: x\nttl: 3600\nuser: root\n");
    const r = await runCli(fx.client.baseUrl, ["sandbox", "validate", file]);
    assert.equal(r.code, 1);
    for (const want of [/\/name/, /unknown key "imag"/, /\/ttl.*bare number/s, /"user" is reserved, not supported yet/]) {
      assert.match(r.stderr, want);
    }
  });

  it("--json prints the issues, and exits 1", async () => {
    const file = spec("version: 1\nname: demo\nimag: x\n");
    const r = await runCli(fx.client.baseUrl, ["sandbox", "validate", file, "--json"]);
    assert.equal(r.code, 1);
    const out = JSON.parse(r.stdout) as { valid: boolean; issues: { path: string }[] };
    assert.equal(out.valid, false);
    assert.equal(out.issues[0]?.path, "/imag");
  });

  it("--lenient warns about unknown keys and exits 0", async () => {
    const file = spec("version: 1\nname: demo\nimag: x\n");
    const r = await runCli(fx.client.baseUrl, ["sandbox", "validate", file, "--lenient"]);
    assert.equal(r.code, 0);
    assert.match(r.stderr, /warning \/imag: unknown key/);
  });

  it("refuses a version it does not know", async () => {
    const r = await runCli(fx.client.baseUrl, ["sandbox", "validate", spec("version: 2\n")]);
    assert.equal(r.code, 1);
    assert.match(r.stderr, /needs a newer Krova tool/);
  });

  it("says plainly when the file is missing", async () => {
    const r = await runCli(fx.client.baseUrl, ["sandbox", "validate", join(dir, "nope.yaml")]);
    assert.equal(r.code, 1);
    assert.match(r.stderr, /Cannot read the spec file/);
  });
});

describe("krova sandbox up", () => {
  it("brings a sandbox up, with the secret on the Cube and nowhere else", async () => {
    const file = spec(GOOD);
    const r = await runCli(fx.client.baseUrl, ["sandbox", "up", file, ...ALLOW], { env: env() });
    assert.equal(r.code, 0, r.stderr);
    assert.match(r.stderr, /TOKEN {2}<- {2}environment variable MY_TOKEN {2}\(allowed/, "the source is listed before anything is sent");
    assert.match(r.stdout, /Sandbox\s+demo/);
    assert.match(r.stdout, /Cube\s+cube_1 \(created\)/);
    assert.match(r.stdout, /Secrets\s+TOKEN \(names only\)/);
    assert.equal(readFileSync(join(fx.home, "app.out"), "utf8"), "one");
    assert.equal(readFileSync(join(fx.home, ".krova/secrets.env"), "utf8"), `TOKEN='${SECRET}'\n`);
    assert.equal(statSync(join(fx.home, ".krova/secrets.env")).mode & 0o777, 0o600);
    // The value is not in what the CLI printed, in any API request, or in any command line.
    assert.ok(!r.stdout.includes(SECRET) && !r.stderr.includes(SECRET));
    assert.match(r.stderr, /have \*\*\*/, "the echoed value is masked in the live output");
    assert.ok(!JSON.stringify(fx.requests).includes(SECRET));
    assert.ok(!fx.commands.join("\n").includes(SECRET));
    const post = fx.requests.find((q) => q.method === "POST");
    assert.equal("userData" in (JSON.parse(post?.body ?? "{}") as object), false);
  });

  it("--json prints one result and no progress", async () => {
    const file = spec(GOOD);
    const r = await runCli(fx.client.baseUrl, ["sandbox", "up", file, "--json", ...ALLOW], { env: env() });
    assert.equal(r.code, 0, r.stderr);
    const out = JSON.parse(r.stdout) as { name: string; cubeId: string; created: boolean; secrets: string[] };
    assert.deepEqual([out.name, out.cubeId, out.created, out.secrets], ["demo", "cube_1", true, ["TOKEN"]]);
    assert.doesNotMatch(r.stderr, /\.\.\./, "no progress lines; only the list of secret sources goes to stderr");
    assert.ok(!r.stdout.includes(SECRET));
  });

  it("running it again finds the Cube and makes no second one", async () => {
    const file = spec(GOOD);
    const first = await runCli(fx.client.baseUrl, ["sandbox", "up", file, "--json", ...ALLOW], { env: env() });
    assert.equal(first.code, 0, first.stderr);
    const second = await runCli(fx.client.baseUrl, ["sandbox", "up", file, "--json", ...ALLOW], { env: env() });
    assert.equal(second.code, 0, second.stderr);
    assert.equal((JSON.parse(second.stdout) as { created: boolean }).created, false);
    assert.equal(fx.cubes.size, 1);
    assert.equal(fx.requests.filter((q) => q.method === "POST" && q.url.endsWith("/cubes")).length, 1);
  });

  it("stops before any API call when a required secret is not set", async () => {
    const file = spec(GOOD);
    const r = await runCli(fx.client.baseUrl, ["sandbox", "up", file, ...ALLOW], { env: env({ MY_TOKEN: "" }) });
    assert.equal(r.code, 1);
    assert.match(r.stderr, /Required secrets have no value: TOKEN \(environment variable MY_TOKEN\)/);
    assert.deepEqual(fx.requests, []);
  });

  it("reads a secret from a file outside the spec's folder when that file is allowed", async () => {
    const secretFile = join(dir, "token-file");
    writeFileSync(secretFile, `${SECRET}\n`, { mode: 0o600 });
    const file = spec(`version: 1\nname: demo\nsecrets:\n  TOKEN: {from: 'file:${secretFile}'}\n`);
    const r = await runCli(fx.client.baseUrl, ["sandbox", "up", file, "--allow-secret-file", secretFile], { env: env({ MY_TOKEN: "" }) });
    assert.equal(r.code, 0, r.stderr);
    assert.equal(readFileSync(join(fx.home, ".krova/secrets.env"), "utf8"), `TOKEN='${SECRET}'\n`);
  });

  it("an optional secret that is not set is skipped, and named", async () => {
    const file = spec("version: 1\nname: demo\nsecrets:\n  OPT: {required: false}\n");
    const r = await runCli(fx.client.baseUrl, ["sandbox", "up", file, "--json", "--allow-secret-env", "OPT"], { env: env() });
    assert.equal(r.code, 0, r.stderr);
    assert.deepEqual((JSON.parse(r.stdout) as { skippedSecrets: string[] }).skippedSecrets, ["OPT"]);
  });

  it("needs an SSH key, and says how, before any API call", async () => {
    const file = spec(GOOD);
    const r = await runCli(fx.client.baseUrl, ["sandbox", "up", file, ...ALLOW], { env: env({ KROVA_SSH_KEY_FILE: "" }) });
    assert.equal(r.code, 1);
    assert.match(r.stderr, /--identity <file>, or set KROVA_SSH_KEY_FILE/);
    assert.deepEqual(fx.requests, []);
  });

  it("names a key file it cannot read, never its content", async () => {
    const file = spec(GOOD);
    const r = await runCli(fx.client.baseUrl, ["sandbox", "up", file, "-i", join(dir, "no-such-key"), ...ALLOW], { env: env() });
    assert.equal(r.code, 1);
    assert.match(r.stderr, /cannot read the SSH private key file .*no-such-key/);
    assert.deepEqual(fx.requests, []);
  });

  it("refuses a key file that other users can read, before any API call", async () => {
    chmodSync(keyFile, 0o644);
    const file = spec(GOOD);
    const r = await runCli(fx.client.baseUrl, ["sandbox", "up", file, ...ALLOW], { env: env() });
    assert.equal(r.code, 1);
    assert.match(r.stderr, /can be read by other users.*chmod 600/);
    assert.deepEqual(fx.requests, []);
  });

  it("a failing step ends with exit 1, names the step, and deletes the new Cube", async () => {
    const file = spec(`version: 1\nname: demo\nsecrets: [TOKEN]\ncreate: 'echo "leak $TOKEN" >&2; exit 3'\n`);
    const r = await runCli(fx.client.baseUrl, ["sandbox", "up", file, "--allow-secret-env", "TOKEN"], { env: env({ TOKEN: SECRET }) });
    assert.equal(r.code, 1);
    assert.match(r.stderr, /failed in the create step/);
    assert.match(r.stderr, /exit code 3/);
    assert.match(r.stderr, /was deleted/);
    assert.ok(!r.stderr.includes(SECRET) && !r.stdout.includes(SECRET));
    assert.equal(fx.requests.filter((q) => q.method === "DELETE").length, 1);
  });

  it("--keep-on-failure keeps the Cube", async () => {
    const file = spec("version: 1\nname: demo\ncreate: exit 1\n");
    const r = await runCli(fx.client.baseUrl, ["sandbox", "up", file, "--keep-on-failure"], { env: env() });
    assert.equal(r.code, 1);
    assert.match(r.stderr, /was kept/);
    assert.ok(!fx.requests.some((q) => q.method === "DELETE"));
  });

  it("finds krova.yaml in the current folder when no file is given", async () => {
    const file = spec("version: 1\nname: fromcwd\n");
    const r = await runCli(fx.client.baseUrl, ["sandbox", "up", "--json"], { env: env(), cwd: join(file, "..") });
    assert.equal(r.code, 0, r.stderr);
    assert.equal((JSON.parse(r.stdout) as { name: string }).name, "fromcwd");
  });
});

describe("krova sandbox down and status", () => {
  it("status reports the Cube, down deletes it, and a second down is not an error", async () => {
    const file = spec(GOOD);
    assert.equal((await runCli(fx.client.baseUrl, ["sandbox", "up", file, ...ALLOW], { env: env() })).code, 0);

    const status = await runCli(fx.client.baseUrl, ["sandbox", "status", file, "--run-ready"], { env: env() });
    assert.equal(status.code, 0, status.stderr);
    assert.match(status.stdout, /State\s+running/);
    assert.match(status.stdout, /Ready\s+yes/, "with a key, a spec and --run-ready, status checks ready over SSH");

    const down = await runCli(fx.client.baseUrl, ["sandbox", "down", file, "-y"], { env: env() });
    assert.equal(down.code, 0, down.stderr);
    assert.match(down.stdout, /Deleting cube_1/);
    assert.equal(fx.requests.filter((q) => q.method === "DELETE").length, 1);

    const again = await runCli(fx.client.baseUrl, ["sandbox", "down", file, "-y"], { env: env() });
    assert.equal(again.code, 0);
    assert.match(again.stdout, /nothing to do/);
  });

  it("status does not run the spec's ready command unless --run-ready is given", async () => {
    const file = spec(`version: 1\nname: demo\nsecrets:\n  TOKEN: {from: MY_TOKEN}\nready: 'echo "ready-ran $TOKEN" > "$HOME/ready.ran"; test -f "$HOME/ready.ran"'\nports: [1]\n`);
    assert.equal((await runCli(fx.client.baseUrl, ["sandbox", "up", file, ...ALLOW], { env: env() })).code, 0);
    rmSync(join(fx.home, "ready.ran"), { force: true });
    const before = fx.commands.length;
    const plain = await runCli(fx.client.baseUrl, ["sandbox", "status", file], { env: env() });
    assert.equal(plain.code, 0, plain.stderr);
    assert.ok(!fx.commands.slice(before).some((c) => c.includes("ready-ran")), "the ready command was not sent");
    assert.ok(!existsSync(join(fx.home, "ready.ran")));
    assert.ok(!plain.stdout.includes(SECRET) && !plain.stderr.includes(SECRET));
    assert.match(plain.stdout + plain.stderr, /ready was not checked/);
  });

  it("status --run-ready reports a failed ready command as failed, never its output (which can hold a secret)", async () => {
    const file = spec(`version: 1
name: demo
secrets:
  TOKEN: {from: MY_TOKEN}
ready: 'if [ -f "$HOME/fail-ready" ]; then printf "%s" "$TOKEN" >&2; exit 1; fi'
`);
    assert.equal((await runCli(fx.client.baseUrl, ["sandbox", "up", file, ...ALLOW], { env: env() })).code, 0);
    writeFileSync(join(fx.home, "fail-ready"), "");
    const r = await runCli(fx.client.baseUrl, ["sandbox", "status", file, "--run-ready"], { env: env() });
    assert.equal(r.code, 0, r.stderr);
    assert.match(r.stdout, /Ready\s+no/);
    assert.ok(!r.stderr.includes(SECRET) && !r.stdout.includes(SECRET), "the secret is not printed");
    assert.match(r.stderr, /Its output is not shown/);
  });

  it("status of a sandbox that does not exist exits 1; --json says found false", async () => {
    const r = await runCli(fx.client.baseUrl, ["sandbox", "status", "--name", "ghost", "--json"]);
    assert.equal(r.code, 1);
    assert.equal((JSON.parse(r.stdout) as { found: boolean }).found, false);
    const h = await runCli(fx.client.baseUrl, ["sandbox", "status", "--name", "ghost"]);
    assert.equal(h.code, 1);
    assert.match(h.stdout, /No sandbox named "ghost"/);
  });

  it("down --name needs no spec file, and --stop powers off", async () => {
    fx.addCube({ name: "x", labels: owned("x") });
    const r = await runCli(fx.client.baseUrl, ["sandbox", "down", "--name", "x", "--stop", "-y", "--json"], { env: env() });
    assert.equal(r.code, 0, r.stderr);
    assert.deepEqual((JSON.parse(r.stdout) as { cubes: unknown[] }).cubes, [{ id: "cube_1", action: "stop" }]);
  });

  it("down --stop refuses a Cube that would delete itself when stopped, and sends no power-off", async () => {
    fx.addCube({ name: "x", labels: owned("x"), deleteWhenStopped: true });
    const r = await runCli(fx.client.baseUrl, ["sandbox", "down", "--name", "x", "--stop", "-y"], { env: env() });
    assert.equal(r.code, 1);
    assert.match(r.stderr, /deleteWhenStopped/);
    assert.ok(!fx.requests.some((q) => q.method === "POST" && q.url.endsWith("/power-off")));
  });

  it("--name is checked before any API call", async () => {
    const r = await runCli(fx.client.baseUrl, ["sandbox", "status", "--name", "bad name"]);
    assert.equal(r.code, 1);
    assert.match(r.stderr, /--name must be/);
    assert.deepEqual(fx.requests, []);
  });

  it("down without a key refuses before any API call, and --label-only acts on the label alone", async () => {
    fx.addCube({ name: "x", labels: { sandbox: "x" } });
    const refused = await runCli(fx.client.baseUrl, ["sandbox", "down", "--name", "x", "-y"], { env: env({ KROVA_SSH_KEY_FILE: "" }) });
    assert.equal(refused.code, 1);
    assert.match(refused.stderr, /needs the SSH key/);
    assert.match(refused.stderr, /--label-only/);
    assert.deepEqual(fx.requests, [], "no API call");
    const forced = await runCli(fx.client.baseUrl, ["sandbox", "down", "--name", "x", "-y", "--label-only", "--json"], { env: env({ KROVA_SSH_KEY_FILE: "" }) });
    assert.equal(forced.code, 0, forced.stderr);
    assert.deepEqual((JSON.parse(forced.stdout) as { cubes: unknown[] }).cubes, [{ id: "cube_1", action: "delete" }]);
  });

  it("status without a key reads only the API and says so", async () => {
    fx.addCube({ name: "x", labels: { sandbox: "x" } });
    const r = await runCli(fx.client.baseUrl, ["sandbox", "status", "--name", "x", "--json"]);
    assert.equal(r.code, 0);
    const out = JSON.parse(r.stdout) as { checks: string; cubes: { state: string }[] };
    assert.equal(out.checks, "skipped");
    assert.equal(out.cubes[0]?.state, "running");
    assert.deepEqual(fx.commands, []);
  });
});

describe("a spec from somewhere else cannot read this machine without approval", () => {
  const nothingHappened = (r: { code: number | null; stdout: string; stderr: string }) => {
    assert.equal(r.code, 1);
    assert.deepEqual(fx.requests, [], "no API call");
    assert.deepEqual(fx.commands, [], "no SSH login");
    assert.ok(!r.stdout.includes(SECRET) && !r.stderr.includes(SECRET));
  };

  it("an environment variable is listed, then refused without the flag when there is no terminal", async () => {
    const r = await runCli(fx.client.baseUrl, ["sandbox", "up", spec(GOOD)], { env: env() });
    nothingHappened(r);
    assert.match(r.stderr, /TOKEN {2}<- {2}environment variable MY_TOKEN {2}\(needs your approval/);
    assert.match(r.stderr, /add: --allow-secret-env MY_TOKEN/);
  });

  it("a file outside the spec's folder is listed and refused, and a flag for another file does not help", async () => {
    const outside = join(dir, "ssh-like-key");
    writeFileSync(outside, `${SECRET}\n`, { mode: 0o600 });
    const file = spec(`version: 1\nname: demo\nsecrets:\n  KEY: {from: 'file:${outside}'}\n`);
    const refused = await runCli(fx.client.baseUrl, ["sandbox", "up", file], { env: env() });
    nothingHappened(refused);
    assert.match(refused.stderr, new RegExp(`KEY {2}<- {2}file .*ssh-like-key {2}\\(needs your approval`));
    const other = join(dir, "another-file");
    writeFileSync(other, "x\n");
    nothingHappened(await runCli(fx.client.baseUrl, ["sandbox", "up", file, "--allow-secret-file", other], { env: env() }));
  });

  it("a file inside the spec's folder needs no flag", async () => {
    const file = spec("version: 1\nname: demo\n");
    const folder = join(file, "..");
    writeFileSync(join(folder, "token"), `${SECRET}\n`, { mode: 0o600 });
    writeFileSync(file, "version: 1\nname: demo\nsecrets:\n  TOKEN: {from: 'file:./token'}\n");
    const r = await runCli(fx.client.baseUrl, ["sandbox", "up", file], { env: env() });
    assert.equal(r.code, 0, r.stderr);
    assert.match(r.stderr, /in the spec's folder/);
  });

  it("a folder named ..keys is inside the spec's folder, not outside it", async () => {
    const file = spec("version: 1\nname: demo\n");
    const folder = join(file, "..");
    mkdirSync(join(folder, "..keys"), { recursive: true });
    writeFileSync(join(folder, "..keys", "token"), `${SECRET}\n`, { mode: 0o600 });
    writeFileSync(file, "version: 1\nname: demo\nsecrets:\n  TOKEN: {from: 'file:..keys/token'}\n");
    const r = await runCli(fx.client.baseUrl, ["sandbox", "up", file], { env: env() });
    assert.equal(r.code, 0, r.stderr);
    assert.match(r.stderr, /in the spec's folder/);
  });

  it("a link in the folder that leads out of it counts as outside", async () => {
    const file = spec("version: 1\nname: demo\n");
    const outside = join(dir, "linked-target");
    writeFileSync(outside, `${SECRET}\n`, { mode: 0o600 });
    symlinkSync(outside, join(file, "..", "token"));
    writeFileSync(file, "version: 1\nname: demo\nsecrets:\n  TOKEN: {from: 'file:./token'}\n");
    nothingHappened(await runCli(fx.client.baseUrl, ["sandbox", "up", file], { env: env() }));
  });

  it("control characters in a source name are never printed (no escape codes, no fake lines)", async () => {
    const evil = "/tmp/x\u001b[2J\u001b[31mAPPROVED\nTOKEN  <-  nothing to approve y";
    const file = spec(`version: 1\nname: demo\nsecrets:\n  KEY: {from: ${JSON.stringify(`file:${evil}`)}}\n`);
    const r = await runCli(fx.client.baseUrl, ["sandbox", "up", file], { env: env() });
    nothingHappened(r);
    assert.ok(!/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test((r.stderr + r.stdout).replaceAll("\n", "")), "no control character reached the terminal");
    assert.match(r.stderr, /x\?\[2J\?\[31mAPPROVED\?TOKEN/);
  });

  it("plain() turns every control character into ?", () => {
    assert.equal(plain("a\u001b[0mb\nc\u0000d\u007fe\u009bf g h"), "a?[0mb?c?d?e?f?g?h");
    assert.equal(plain("normal /path/to file-1.txt"), "normal /path/to file-1.txt");
    // Bidi and zero-width characters can reorder or hide text in a terminal.
    assert.equal(plain("a‮b⁦c​d﻿e"), "a?b?c?d?e");
    assert.equal(plain("x y z"), "x?y?z");
  });

  it("files[].from outside the spec's folder is refused before any API call", async () => {
    const outside = join(dir, "private.txt");
    writeFileSync(outside, "private");
    const file = spec(`version: 1\nname: demo\nfiles:\n  - {path: /tmp/x, from: ${outside}, phase: setup}\n`);
    const r = await runCli(fx.client.baseUrl, ["sandbox", "up", file], { env: env() });
    nothingHappened(r);
    assert.match(r.stderr, /outside the folder of the spec file/);
  });
});

describe("krova sandbox down refuses what the label alone cannot vouch for", () => {
  it("a protected Cube is not deleted or powered off", async () => {
    fx.addCube({ name: "x", labels: owned("x"), terminationProtection: true });
    for (const extra of [[], ["--stop"]]) {
      const r = await runCli(fx.client.baseUrl, ["sandbox", "down", "--name", "x", "-y", ...extra], { env: env() });
      assert.equal(r.code, 1);
      assert.match(r.stderr, /termination protection/);
    }
    assert.ok(!fx.requests.some((q) => q.method !== "GET"));
  });

  it("two Cubes with the label are refused, and --all-matching skips the protected one", async () => {
    fx.addCube({ name: "a", labels: owned("x", "cube_1") });
    fx.addCube({ name: "b", labels: owned("x", "cube_2"), terminationProtection: true });
    const refused = await runCli(fx.client.baseUrl, ["sandbox", "down", "--name", "x", "-y"], { env: env() });
    assert.equal(refused.code, 1);
    assert.match(refused.stderr, /2 Cubes carry the label/);
    assert.ok(!fx.requests.some((q) => q.method !== "GET"));
    const all = await runCli(fx.client.baseUrl, ["sandbox", "down", "--name", "x", "-y", "--all-matching", "--json"], { env: env() });
    assert.equal(all.code, 0, all.stderr);
    const out = JSON.parse(all.stdout) as { cubes: { id: string }[]; skipped: { id: string; reason: string }[] };
    assert.deepEqual(out.cubes, [{ id: "cube_1", action: "delete" }]);
    assert.deepEqual(out.skipped, [{ id: "cube_2", reason: "protected" }]);
  });

  it("with the key, a hand-labeled Cube is left alone", async () => {
    fx.addCube({ name: "x", labels: { sandbox: "x" } });
    const r = await runCli(fx.client.baseUrl, ["sandbox", "down", "--name", "x", "-y"], { env: env() });
    assert.equal(r.code, 1);
    assert.match(r.stderr, /sandbox-id/);
    assert.ok(!fx.requests.some((q) => q.method !== "GET"));
  });
});

describe("interrupting krova sandbox up", () => {
  for (const signal of ["SIGINT", "SIGHUP"] as const) {
  it(`${signal} stops it and deletes the Cube this run made`, async () => {
    const file = spec("version: 1\nname: demo\nready: 'false'\ntimeouts: {ready: 60s}\n");
    const { child, done } = startCli(fx.client.baseUrl, ["sandbox", "up", file], { env: env() });
    // Wait until the Cube exists and the ready check has begun, then press Ctrl-C (or close the terminal).
    for (let i = 0; i < 200 && !fx.requests.some((q) => q.method === "POST" && q.url.endsWith("/cubes")); i += 1) await new Promise((r) => setTimeout(r, 50));
    await new Promise((r) => setTimeout(r, 4000));
    child.kill(signal);
    const r = await done;
    assert.equal(r.code, 1);
    assert.match(r.stderr, new RegExp(`${signal}: stopping`));
    assert.match(r.stderr, /Interrupted/);
    assert.match(r.stderr, /was deleted/);
    assert.equal(fx.requests.filter((q) => q.method === "DELETE").length, 1);
  });
  }
});

describe("shell completion", () => {
  it("knows the sandbox commands", async () => {
    const r = await runCli(fx.client.baseUrl, ["completion", "bash"]);
    assert.equal(r.code, 0, r.stderr);
    assert.match(r.stdout, /sandbox/);
    assert.ok(existsSync(keyFile));
  });
});
