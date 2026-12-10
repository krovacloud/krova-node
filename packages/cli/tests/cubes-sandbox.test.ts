import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { after, before, test } from "node:test";

import {
  buildCreateBody,
  cubesCommand,
  describeDeleteAt,
  describeLabels,
  parseDeleteAfterUpdate,
  parseDuration,
  parseLabels,
  rootListCommand,
} from "../src/commands/cubes.js";

const cube = (id: string, name: string, extra: Record<string, unknown> = {}) => ({
  id,
  name,
  state: "running",
  image: "ubuntu-24.04",
  resources: { vcpu: 2, ramGb: 2, diskGb: 20 },
  publicIpv4: null,
  costPerHour: 0.01,
  terminationProtection: false,
  ...extra,
});

// ── Pure helpers ────────────────────────────────────────────────────────────

test("parseDuration turns 5m, 24h and 7d into minutes, with the 5 minute and 30 day limits", () => {
  assert.equal(parseDuration("--delete-after", "5m"), 5);
  assert.equal(parseDuration("--delete-after", "90m"), 90);
  assert.equal(parseDuration("--delete-after", "24h"), 1440);
  assert.equal(parseDuration("--delete-after", "7d"), 10080);
  assert.equal(parseDuration("--delete-after", "30d"), 43200);
  assert.equal(parseDuration("--delete-after", "43200m"), 43200);
});

test("parseDuration rejects anything else, naming the flag and the value", () => {
  for (const bad of [
    "4m", "0m", "1h30m", "31d", "43201m", "721h",
    "24", "h", "", " 1h", "1h ", "24 h", "1.5h", "-1h", "+1h", "1e2h", "24H", "5M", "7w", "0x10m",
    "99999999999999999999d",
  ]) {
    assert.throws(
      () => parseDuration("--delete-after", bad),
      new RegExp(`--delete-after must be a duration from 5m to 30d, like 90m, 24h or 7d \\(got ${JSON.stringify(bad).replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\)`),
      JSON.stringify(bad),
    );
  }
});

test("parseLabels splits at the first =, allows an empty value, and rejects a missing key", () => {
  assert.deepEqual(parseLabels(["team=ml", "env=ci"], "--label"), { team: "ml", env: "ci" });
  assert.deepEqual(parseLabels(["flag="], "--label"), { flag: "" });
  assert.deepEqual(parseLabels(["a=b=c"], "--label"), { a: "b=c" });
  assert.deepEqual(parseLabels(["a=1", "a=1"], "--label"), { a: "1" }, "the same pair twice is fine");
  for (const bad of ["team", "=ml", ""]) {
    assert.throws(() => parseLabels([bad], "--label"), /--label must look like key=value/, JSON.stringify(bad));
  }
  assert.throws(() => parseLabels(["a=1", "a=2"], "--label"), /--label names "a" twice with different values/);
});

test("parseLabels does not let a key like __proto__ reach the prototype", () => {
  const labels = parseLabels(["__proto__=x"], "--label");
  assert.equal(Object.getPrototypeOf(labels), Object.prototype);
  assert.equal(({} as Record<string, unknown>).x, undefined);
  assert.deepEqual(Object.keys(labels), ["__proto__"]);
});

test("describeDeleteAt and describeLabels show a dash when there is nothing", () => {
  assert.equal(describeDeleteAt(null), "-");
  assert.equal(describeDeleteAt(undefined), "-");
  assert.equal(describeDeleteAt("2026-12-01T12:00:00.000Z"), "2026-12-01T12:00:00.000Z");
  assert.equal(describeLabels({}), "-");
  assert.equal(describeLabels(undefined), "-");
  assert.equal(describeLabels({ team: "ml", env: "ci" }), "env=ci, team=ml");
});

const BASE = { name: "web", image: "ubuntu-24.04", sshKey: "ssh-ed25519 AAAA", vcpu: "1", ram: "1", disk: "10" };

test("buildCreateBody adds no sandbox field unless one was asked for", () => {
  const body = buildCreateBody(BASE);
  for (const key of [
    "sandbox", "deleteAfter", "deleteWhenStopped", "idleAction", "autoSnapshots", "backupOnDelete", "labels",
  ]) {
    assert.equal(key in body, false, key);
  }
  // The values commander hands over when nothing was passed.
  const untouched = buildCreateBody({
    ...BASE, sandbox: undefined, deleteAfter: undefined, deleteWhenStopped: undefined,
    idleAction: undefined, autoSnapshots: true, backupOnDelete: true, labels: {},
  });
  assert.deepEqual(untouched, body);
});

test("buildCreateBody sends the sandbox options that were given, and only false for the two defaults-on flags", () => {
  const body = buildCreateBody({
    ...BASE,
    sandbox: true,
    deleteAfter: 1440,
    deleteWhenStopped: true,
    idleAction: "delete",
    idleTimeoutMinutes: 30,
    autoSnapshots: false,
    backupOnDelete: false,
    labels: { run: "42" },
  });
  assert.equal(body.sandbox, true);
  assert.equal(body.deleteAfter, 1440);
  assert.equal(body.deleteWhenStopped, true);
  assert.equal(body.idleAction, "delete");
  assert.equal(body.idleTimeoutMinutes, 30);
  assert.equal(body.autoSnapshots, false);
  assert.equal(body.backupOnDelete, false);
  assert.deepEqual(body.labels, { run: "42" });
});

test("the sandbox flags are on `cubes create`, `extend` is a command, and both list commands take --label", () => {
  const cubes = cubesCommand();
  const create = cubes.commands.find((c) => c.name() === "create");
  const longs = create?.options.map((o) => o.long) ?? [];
  for (const flag of [
    "--sandbox", "--delete-after", "--delete-when-stopped", "--idle-action",
    "--no-auto-snapshots", "--no-backup-on-delete", "--label",
  ]) {
    assert.ok(longs.includes(flag), `create takes ${flag}`);
  }
  const extend = cubes.commands.find((c) => c.name() === "extend");
  assert.ok(extend, "cubes must expose `extend`");
  assert.deepEqual(extend.registeredArguments.map((a) => a.name()), ["cube", "duration"]);
  for (const list of [cubes.commands.find((c) => c.name() === "list"), rootListCommand()]) {
    assert.ok(list?.options.some((o) => o.long === "--label"), "list takes --label");
  }
});

// ── End to end: the real CLI entry point against a local mock API ───────────

type Handler = (req: IncomingMessage, res: ServerResponse, body: string) => void;
let server: Server;
let baseUrl: string;
let handler: Handler;
let requests: { method?: string; url?: string; body: string }[] = [];

before(async () => {
  server = createServer((req, res) => {
    let body = "";
    req.on("data", (chunk) => {
      body += chunk;
    });
    req.on("end", () => {
      requests.push({ method: req.method, url: req.url, body });
      handler(req, res, body);
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/v1`;
});

after(async () => {
  await new Promise<void>((resolve, reject) =>
    server.close((err) => (err ? reject(err) : resolve())),
  );
});

function json(res: ServerResponse, status: number, payload: unknown): void {
  res.writeHead(status, { "content-type": "application/json" });
  res.end(JSON.stringify(payload));
}

function runCli(args: string[]): Promise<{ code: number | null; stdout: string; stderr: string }> {
  requests = [];
  // The BUILT entry, the file `npx krova` runs (CI builds before it tests).
  const entry = join(import.meta.dirname, "..", "dist", "index.js");
  return new Promise((resolve) => {
    const child = spawn(
      process.execPath,
      [entry, ...args, "--api-key", "kro_test", "--space", "space_1", "--base-url", baseUrl],
      // An empty HOME keeps the run away from the developer's saved contexts.
      { env: { ...process.env, HOME: "/nonexistent-krova-home", KROVA_API_KEY: "" } },
    );
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (d) => {
      stdout += d;
    });
    child.stderr.on("data", (d) => {
      stderr += d;
    });
    child.on("close", (code) => resolve({ code, stdout, stderr }));
  });
}

const CREATE = [
  "cubes", "create", "--name", "web", "--image", "ubuntu-24.04", "--ssh-key", "ssh-ed25519 AAAA",
];

const SANDBOX_FIELDS = {
  sandbox: true,
  deleteAfter: 1440,
  deleteAt: "2026-12-01T12:00:00.000Z",
  deleteWhenStopped: false,
  idleAction: "stop",
  autoSnapshots: false,
  backupOnDelete: false,
  labels: {},
};

function echoCreate(extra: Record<string, unknown> = SANDBOX_FIELDS) {
  handler = (_req, res) => json(res, 201, { cube: cube("cube_1", "web", extra) });
}

const posted = () => JSON.parse(requests.find((r) => r.method === "POST")?.body ?? "{}") as Record<string, unknown>;

test("a plain `krova cubes create` sends none of the sandbox fields", async () => {
  echoCreate({ ...SANDBOX_FIELDS, sandbox: false, deleteAfter: null, deleteAt: null });
  const run = await runCli(CREATE);
  assert.equal(run.code, 0, run.stderr);
  const body = posted();
  for (const key of ["sandbox", "deleteAfter", "deleteWhenStopped", "idleAction", "autoSnapshots", "backupOnDelete", "labels"]) {
    assert.equal(key in body, false, key);
  }
  assert.equal(run.stderr, "");
});

test("`--sandbox` sends sandbox: true", async () => {
  echoCreate();
  const run = await runCli([...CREATE, "--sandbox"]);
  assert.equal(run.code, 0, run.stderr);
  assert.equal(posted().sandbox, true);
  assert.equal(run.stderr, "");
});

test("`--delete-after 24h` sends 1440, and 5m, 90m and 7d send 5, 90 and 10080", async () => {
  echoCreate();
  for (const [flag, minutes] of [["24h", 1440], ["5m", 5], ["90m", 90], ["7d", 10080]] as const) {
    const run = await runCli([...CREATE, "--delete-after", flag]);
    assert.equal(run.code, 0, run.stderr);
    assert.equal(posted().deleteAfter, minutes, flag);
  }
});

test("`--label` repeats and is sent as one map", async () => {
  echoCreate();
  const run = await runCli([...CREATE, "--sandbox", "--label", "team=ml", "--label", "env=ci", "--label", "empty="]);
  assert.equal(run.code, 0, run.stderr);
  assert.deepEqual(posted().labels, { team: "ml", env: "ci", empty: "" });
});

test("`--no-auto-snapshots`, `--no-backup-on-delete`, `--delete-when-stopped` and `--idle-action delete` are sent", async () => {
  echoCreate();
  const run = await runCli([
    ...CREATE, "--delete-when-stopped", "--idle-timeout", "30", "--idle-action", "delete",
    "--no-auto-snapshots", "--no-backup-on-delete",
  ]);
  assert.equal(run.code, 0, run.stderr);
  const body = posted();
  assert.equal(body.deleteWhenStopped, true);
  assert.equal(body.idleTimeoutMinutes, 30);
  assert.equal(body.idleAction, "delete");
  assert.equal(body.autoSnapshots, false);
  assert.equal(body.backupOnDelete, false);
});

test("a bad --delete-after, --label or --idle-action fails before any request", async () => {
  for (const [args, message] of [
    [["--delete-after", "4m"], /--delete-after must be a duration from 5m to 30d/],
    [["--delete-after", "24"], /--delete-after must be a duration from 5m to 30d/],
    [["--label", "team"], /--label must look like key=value/],
    [["--label", "a=1", "--label", "a=2"], /--label names "a" twice with different values/],
    [["--idle-action", "hibernate"], /hibernate/],
  ] as const) {
    echoCreate();
    const run = await runCli([...CREATE, ...args]);
    assert.notEqual(run.code, 0, args.join(" "));
    assert.match(run.stderr, message);
    assert.equal(requests.length, 0, `${args.join(" ")} sent a request`);
  }
});

test("create warns when the server did not report the Cube as deleting itself", async () => {
  // An older server drops the fields it does not know and still answers 201.
  echoCreate({});
  const run = await runCli([...CREATE, "--sandbox"]);
  assert.equal(run.code, 0, run.stderr);
  assert.match(run.stderr, /did not report the Cube as deleting itself/);

  // No warning when no auto-delete was asked for, even from an old server.
  const plain = await runCli([...CREATE, "--label", "team=ml"]);
  assert.equal(plain.code, 0, plain.stderr);
  assert.equal(plain.stderr, "");
});

/** A server with one Cube, `current` being what GET returns and `patched` what PATCH returns. */
function extendServer(current: Record<string, unknown>, patched?: Record<string, unknown>, patchStatus = 200) {
  handler = (req, res) => {
    if (req.method === "GET" && req.url?.split("?")[0]?.endsWith("/cubes")) {
      return json(res, 200, { cubes: [cube("cube_1", "web")], pagination: {} });
    }
    if (req.method === "GET") return json(res, 200, { cube: cube("cube_1", "web", current) });
    if (patchStatus !== 200) return json(res, patchStatus, { error: "This Cube is already being deleted." });
    json(res, 200, { cube: cube("cube_1", "web", patched ?? current) });
  };
}

const IN_A_DAY = () => new Date(Date.now() + 1440 * 60_000).toISOString();
const IN_A_WEEK = () => new Date(Date.now() + 7 * 1440 * 60_000).toISOString();
const methods = () => requests.map((r) => r.method);

test("`krova cubes extend web 7d` reads the Cube, then PATCHes { deleteAfter } when the deadline moves later", async () => {
  extendServer(
    { ...SANDBOX_FIELDS, deleteAt: IN_A_DAY() },
    { ...SANDBOX_FIELDS, deleteAfter: 10080, deleteAt: "2026-12-07T12:00:00.000Z" },
  );
  const run = await runCli(["cubes", "extend", "web", "7d"]);
  assert.equal(run.code, 0, run.stderr);
  assert.deepEqual(methods(), ["GET", "GET", "PATCH"], "list to resolve the name, read, then PATCH");
  const patch = requests.find((r) => r.method === "PATCH");
  assert.equal(patch?.url, "/api/v1/spaces/space_1/cubes/cube_1");
  assert.deepEqual(JSON.parse(patch?.body ?? ""), { deleteAfter: 10080 });
  assert.match(run.stdout, /Cube cube_1 will be deleted at 2026-12-07T12:00:00\.000Z/);
});

test("`krova cubes extend` refuses a Cube with no deadline, sends no PATCH, and points at `cubes update`", async () => {
  extendServer({ ...SANDBOX_FIELDS, sandbox: false, deleteAfter: null, deleteAt: null });
  const run = await runCli(["cubes", "extend", "web", "1h"]);
  assert.notEqual(run.code, 0);
  assert.match(run.stderr, /no delete deadline/);
  assert.match(run.stderr, /krova cubes update --delete-after/);
  assert.ok(!methods().includes("PATCH"), "no PATCH was sent");
  assert.doesNotMatch(run.stdout, /will be deleted/);
});

test("`krova cubes extend` refuses an earlier deadline, sends no PATCH, and names the current one", async () => {
  const deleteAt = IN_A_WEEK();
  extendServer({ ...SANDBOX_FIELDS, deleteAt });
  const run = await runCli(["cubes", "extend", "web", "5m"]);
  assert.notEqual(run.code, 0);
  assert.match(run.stderr, /move the deadline earlier/);
  assert.ok(run.stderr.includes(deleteAt), "names the current deadline");
  assert.ok(!methods().includes("PATCH"), "no PATCH was sent");
});

test("`krova cubes extend` rejects a bad duration before any request", async () => {
  extendServer({ ...SANDBOX_FIELDS, deleteAt: IN_A_DAY() });
  const bad = await runCli(["cubes", "extend", "web", "4m"]);
  assert.notEqual(bad.code, 0);
  assert.match(bad.stderr, /<duration> must be a duration from 5m to 30d/);
  assert.equal(requests.length, 0);
});

test("`krova cubes extend` fails, and reports no extension, when the server returns no deadline after the PATCH", async () => {
  extendServer({ ...SANDBOX_FIELDS, deleteAt: IN_A_DAY() }, cube("cube_1", "web"));
  const run = await runCli(["cubes", "extend", "web", "7d"]);
  assert.notEqual(run.code, 0);
  assert.match(run.stderr, /the server did not set a deadline/);
  assert.doesNotMatch(run.stdout, /will be deleted/);
});

test("`krova cubes extend` shows the server's 409 for a Cube that is already being deleted", async () => {
  extendServer({ ...SANDBOX_FIELDS, deleteAt: IN_A_DAY() }, undefined, 409);
  const run = await runCli(["cubes", "extend", "web", "7d"]);
  assert.notEqual(run.code, 0);
  assert.match(run.stderr, /already being deleted/);
});

test("power-off says that deleteWhenStopped deletes the Cube, and `cubes get` shows the flag", async () => {
  const powerOff = cubesCommand().commands.find((c) => c.name() === "power-off");
  assert.match(powerOff?.description() ?? "", /deleteWhenStopped on, powering it off deletes it and its disk/);
  assert.match(powerOff?.description() ?? "", /krova cubes get/);

  handler = (req, res) => {
    const c = cube("cube_1", "web", { ...SANDBOX_FIELDS, deleteWhenStopped: true });
    if (req.url?.split("?")[0]?.endsWith("/cubes")) return json(res, 200, { cubes: [c], pagination: {} });
    json(res, 200, { cube: c });
  };
  const run = await runCli(["cubes", "get", "web"]);
  assert.equal(run.code, 0, run.stderr);
  assert.match(run.stdout, /Deletes when stopped\s+yes/);
});

test("`krova ls --label` repeats the label query parameter, and `cubes list` takes it too", async () => {
  handler = (_req, res) => json(res, 200, { cubes: [cube("cube_1", "web")], pagination: {} });
  for (const argv of [
    ["ls", "--label", "team=ml", "--label", "env=ci"],
    ["cubes", "list", "--label", "team=ml", "--label", "env=ci"],
  ]) {
    const run = await runCli(argv);
    assert.equal(run.code, 0, run.stderr);
    const url = new URL(requests[0]?.url ?? "", "http://x");
    assert.equal(url.pathname, "/api/v1/spaces/space_1/cubes");
    assert.deepEqual(url.searchParams.getAll("label"), ["team=ml", "env=ci"]);
  }
});

test("`krova ls` with no --label sends no label filter, and a bad --label sends nothing", async () => {
  handler = (_req, res) => json(res, 200, { cubes: [], pagination: {} });
  const all = await runCli(["ls"]);
  assert.equal(all.code, 0, all.stderr);
  assert.equal(requests[0]?.url, "/api/v1/spaces/space_1/cubes?page=1&limit=100");

  const bad = await runCli(["ls", "--label", "team"]);
  assert.notEqual(bad.code, 0);
  assert.match(bad.stderr, /--label must look like key=value/);
  assert.equal(requests.length, 0, "a typo must never list every Cube");
});

test("`krova cubes get` shows the deadline and labels", async () => {
  handler = (req, res) => {
    const c = cube("cube_1", "web", { ...SANDBOX_FIELDS, labels: { team: "ml", env: "ci" } });
    if (req.url?.split("?")[0]?.endsWith("/cubes")) return json(res, 200, { cubes: [c], pagination: {} });
    json(res, 200, { cube: c });
  };
  const run = await runCli(["cubes", "get", "web"]);
  assert.equal(run.code, 0, run.stderr);
  assert.match(run.stdout, /Deletes at\s+2026-12-01T12:00:00\.000Z/);
  assert.match(run.stdout, /Labels\s+env=ci, team=ml/);
});

// ── `krova cubes update --delete-after` (set or remove the deadline) ────────

test("parseDeleteAfterUpdate takes a duration or off, and nothing else", () => {
  assert.equal(parseDeleteAfterUpdate("90m"), 90);
  assert.equal(parseDeleteAfterUpdate("7d"), 10080);
  assert.equal(parseDeleteAfterUpdate("off"), null);
  for (const bad of ["OFF", "none", "4m", "", "off "]) {
    assert.throws(() => parseDeleteAfterUpdate(bad), /--delete-after must be a duration from 5m to 30d/, JSON.stringify(bad));
  }
});

const withCube = (fields: Record<string, unknown>) => (req: IncomingMessage, res: ServerResponse) => {
  if (req.method === "GET") return json(res, 200, { cubes: [cube("cube_1", "web")], pagination: {} });
  json(res, 200, { cube: cube("cube_1", "web", fields) });
};

test("`krova cubes update web --delete-after off` PATCHes { deleteAfter: null } and says the deadline is gone", async () => {
  handler = withCube({ ...SANDBOX_FIELDS, sandbox: false, deleteAfter: null, deleteAt: null });
  const run = await runCli(["cubes", "update", "web", "--delete-after", "off"]);
  assert.equal(run.code, 0, run.stderr);
  const patch = requests.find((r) => r.method === "PATCH");
  assert.deepEqual(JSON.parse(patch?.body ?? ""), { deleteAfter: null });
  assert.match(run.stdout, /Removed the delete deadline for cube cube_1/);
});

test("`krova cubes update --delete-after 90m` sets the deadline", async () => {
  handler = withCube({ ...SANDBOX_FIELDS, deleteAfter: 90, deleteAt: "2026-12-01T01:30:00.000Z" });
  const run = await runCli(["cubes", "update", "web", "--delete-after", "90m"]);
  assert.equal(run.code, 0, run.stderr);
  assert.deepEqual(JSON.parse(requests.find((r) => r.method === "PATCH")?.body ?? ""), { deleteAfter: 90 });
  assert.match(run.stdout, /will be deleted at 2026-12-01T01:30:00\.000Z/);
});

test("`cubes update --delete-after off` fails when the server still reports a deadline, or knows no sandbox fields", async () => {
  handler = withCube(SANDBOX_FIELDS);
  const kept = await runCli(["cubes", "update", "web", "--delete-after", "off"]);
  assert.notEqual(kept.code, 0);
  assert.match(kept.stderr, /the server kept the delete deadline at 2026-12-01T12:00:00\.000Z/);
  assert.doesNotMatch(kept.stdout, /Removed/);

  handler = withCube({});
  const old = await runCli(["cubes", "update", "web", "--delete-after", "off"]);
  assert.notEqual(old.code, 0);
  assert.match(old.stderr, /the server did not apply --delete-after/);
});

test("`cubes update` with both flags checks both before any request, and with neither says what to pass", async () => {
  handler = withCube(SANDBOX_FIELDS);
  const bad = await runCli(["cubes", "update", "web", "--idle-timeout", "30", "--delete-after", "4m"]);
  assert.notEqual(bad.code, 0);
  assert.match(bad.stderr, /--delete-after must be a duration/);
  assert.equal(requests.length, 0, "no request, so no half-applied update");

  const none = await runCli(["cubes", "update", "web"]);
  assert.notEqual(none.code, 0);
  assert.match(none.stderr, /nothing to update: pass at least one of --name, --idle-timeout, --delete-after, /);
});

test("`cubes update` with both flags sends ONE PATCH with both fields", async () => {
  handler = withCube({ ...SANDBOX_FIELDS, idleTimeoutMinutes: 30, deleteAfter: 90, deleteAt: "2026-12-01T01:30:00.000Z" });
  const run = await runCli(["cubes", "update", "web", "--idle-timeout", "30", "--delete-after", "90m"]);
  assert.equal(run.code, 0, run.stderr);
  const patches = requests.filter((r) => r.method === "PATCH");
  assert.equal(patches.length, 1, "one PATCH, so the update is all or nothing");
  assert.deepEqual(JSON.parse(patches[0]?.body ?? ""), { idleTimeoutMinutes: 30, deleteAfter: 90 });
  assert.match(run.stdout, /Set idle auto-stop for cube cube_1 to 30 min/);
  assert.match(run.stdout, /will be deleted at 2026-12-01T01:30:00\.000Z/);
});

test("`cubes update` with both flags and a refusal from the server reports nothing as done", async () => {
  handler = (req, res) => {
    if (req.method === "GET") return json(res, 200, { cubes: [cube("cube_1", "web")], pagination: {} });
    json(res, 400, { error: "idleAction \"delete\" needs an idle timeout." });
  };
  const run = await runCli(["cubes", "update", "web", "--idle-timeout", "30", "--delete-after", "90m"]);
  assert.notEqual(run.code, 0);
  assert.match(run.stderr, /needs an idle timeout/);
  assert.equal(requests.filter((r) => r.method === "PATCH").length, 1, "never a second PATCH");
  assert.doesNotMatch(run.stdout, /Set idle auto-stop|will be deleted/);
});
