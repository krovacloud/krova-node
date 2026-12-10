import assert from "node:assert/strict";
import { after, before, test } from "node:test";

import { cubesCommand } from "../src/commands/cubes.js";
import { cube, json, type MockApi, runCli, startMockApi } from "./helpers/mock-api.js";

const FIELDS = {
  sandbox: false,
  deleteAfter: null,
  deleteAt: null,
  deleteWhenStopped: false,
  idleAction: "stop",
  autoSnapshots: true,
  backupOnDelete: true,
  idleTimeoutMinutes: null,
  labels: {},
};

let api: MockApi;
let patches: Record<string, unknown>[];
let requests: string[];
/** When set, the PATCH answers with this Cube instead of echoing the change. */
let fixedAnswer: Record<string, unknown> | undefined;

before(async () => {
  api = await startMockApi();
  api.on((req, res, body) => {
    requests.push(`${req.method} ${req.url}`);
    const base = cube("cube_1", "web", FIELDS);
    if (req.method === "GET") {
      return json(res, 200, { cubes: [base], pagination: { page: 1, limit: 100, total: 1, totalPages: 1 } });
    }
    const patch = JSON.parse(body) as Record<string, unknown>;
    patches.push(patch);
    // The server turns a deleteAfter in minutes into the deadline it returns.
    const deleteAt = typeof patch.deleteAfter === "number" ? { deleteAt: "2026-12-01T01:30:00.000Z" } : {};
    json(res, 200, { cube: fixedAnswer ?? { ...base, ...patch, ...deleteAt } });
  });
});

after(() => api.close());

const reset = () => {
  patches = [];
  requests = [];
  fixedAnswer = undefined;
};

const update = (...flags: string[]) => runCli(api.baseUrl, ["cubes", "update", "web", ...flags]);

// ── One PATCH body per flag ─────────────────────────────────────────────────

const CASES: [flags: string[], body: Record<string, unknown>][] = [
  [["--sandbox"], { sandbox: true }],
  [["--no-sandbox"], { sandbox: false }],
  [["--delete-when-stopped"], { deleteWhenStopped: true }],
  [["--no-delete-when-stopped"], { deleteWhenStopped: false }],
  [["--idle-action", "delete"], { idleAction: "delete" }],
  [["--idle-action", "stop"], { idleAction: "stop" }],
  [["--idle-action", "pause"], { idleAction: "pause" }],
  [["--auto-snapshots"], { autoSnapshots: true }],
  [["--no-auto-snapshots"], { autoSnapshots: false }],
  [["--backup-on-delete"], { backupOnDelete: true }],
  [["--no-backup-on-delete"], { backupOnDelete: false }],
  [["--termination-protection"], { terminationProtection: true }],
  [["--no-termination-protection"], { terminationProtection: false }],
  [["--name", "  web-2  "], { name: "web-2" }],
  [["--label", "team=ml", "--label", "env=ci"], { labels: { team: "ml", env: "ci" } }],
  [["--clear-labels"], { labels: {} }],
  [["--idle-timeout", "45"], { idleTimeoutMinutes: 45 }],
  [["--delete-after", "90m"], { deleteAfter: 90 }],
  [["--delete-after", "off"], { deleteAfter: null }],
];

for (const [flags, body] of CASES) {
  test(`cubes update ${flags.join(" ")} PATCHes exactly ${JSON.stringify(body)}`, async () => {
    reset();
    const run = await update(...flags);
    assert.equal(run.code, 0, run.stderr);
    assert.deepEqual(patches, [body], "one PATCH, and only the field that was asked for");
  });
}

test("cubes update sends every flag the user set in ONE patch call, and nothing else", async () => {
  reset();
  const run = await update(
    "--no-sandbox",
    "--delete-when-stopped",
    "--idle-action",
    "delete",
    "--idle-timeout",
    "30",
    "--no-auto-snapshots",
    "--backup-on-delete",
    "--label",
    "team=ml",
  );
  assert.equal(run.code, 0, run.stderr);
  assert.deepEqual(patches, [
    {
      sandbox: false,
      deleteWhenStopped: true,
      idleAction: "delete",
      idleTimeoutMinutes: 30,
      autoSnapshots: false,
      backupOnDelete: true,
      labels: { team: "ml" },
    },
  ]);
});

test("cubes update --json prints the updated Cube", async () => {
  reset();
  const run = await update("--no-sandbox", "--json");
  assert.equal(run.code, 0, run.stderr);
  assert.equal(JSON.parse(run.stdout).id, "cube_1");
});

// ── Refused before any request ──────────────────────────────────────────────

test("cubes update with no flag says what to pass and sends nothing", async () => {
  reset();
  const run = await update();
  assert.equal(run.code, 1);
  assert.match(run.stderr, /nothing to update/);
  assert.match(run.stderr, /--sandbox/);
  assert.deepEqual(requests, []);
});

test("cubes update refuses --label with --clear-labels, a bad --idle-action and a bad --label before any request", async () => {
  reset();
  const both = await update("--label", "a=b", "--clear-labels");
  assert.equal(both.code, 1);
  assert.match(both.stderr, /--clear-labels cannot be used with --label/);

  const badAction = await update("--idle-action", "hibernate");
  assert.equal(badAction.code, 1);
  assert.match(badAction.stderr, /idle-action/);

  const badLabel = await update("--label", "team");
  assert.equal(badLabel.code, 1);
  assert.match(badLabel.stderr, /--label must look like key=value/);

  const badName = await update("--name", "   ");
  assert.equal(badName.code, 1);
  assert.match(badName.stderr, /1 to 64 printable characters/);

  assert.deepEqual(requests, []);
});

// ── A server that ignores a field is never reported as success ──────────────

test("cubes update fails when the server answers with a different value than was asked", async () => {
  reset();
  fixedAnswer = cube("cube_1", "web", FIELDS);
  const sandbox = await update("--sandbox");
  assert.equal(sandbox.code, 1);
  assert.match(sandbox.stderr, /did not apply --sandbox/);

  fixedAnswer = cube("cube_1", "web", FIELDS);
  const labels = await update("--label", "team=ml");
  assert.equal(labels.code, 1);
  assert.match(labels.stderr, /did not apply --label/);
});

// ── Flag surface ────────────────────────────────────────────────────────────

test("cubes update has a flag for every PATCH field", () => {
  const update = cubesCommand().commands.find((c) => c.name() === "update");
  const longs = new Set(update?.options.flatMap((o) => [o.long, o.short]).filter(Boolean));
  for (const flag of [
    "--name",
    "--termination-protection",
    "--no-termination-protection",
    "--idle-timeout",
    "--sandbox",
    "--no-sandbox",
    "--delete-after",
    "--delete-when-stopped",
    "--no-delete-when-stopped",
    "--idle-action",
    "--auto-snapshots",
    "--no-auto-snapshots",
    "--backup-on-delete",
    "--no-backup-on-delete",
    "--label",
    "--clear-labels",
  ]) {
    assert.ok(longs.has(flag), `cubes update is missing ${flag}`);
  }
});
