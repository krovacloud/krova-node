import assert from "node:assert/strict";
import { after, before, test } from "node:test";

import { Command } from "commander";

import { buildCreateBody, createCmd, type CreateDeps } from "../src/commands/cubes.js";
import {
  type CatalogSource,
  type KeyFiles,
  type PromptIO,
  PromptAbortError,
  promptCreate,
  summarize,
} from "../src/lib/create-prompt.js";
import { cube, json, type MockApi, runCli, startMockApi } from "./helpers/mock-api.js";

// Create from a snapshot and snapshot templates: `cubes create --from-snapshot`,
// `snapshots template` and `templates list|delete`. The krova-cloud routes are not
// deployed when this is written; the mock API answers the shapes the SDK expects.

const KEY = "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIEXAMPLE ana@laptop";

// ── buildCreateBody ─────────────────────────────────────────────────────────

test("buildCreateBody sends snapshotId in place of image", () => {
  const body = buildCreateBody({
    name: "web",
    snapshotId: "snap_1",
    sshKey: KEY,
    vcpu: "1",
    ram: "1",
    disk: "10",
  });
  assert.deepEqual(body, {
    name: "web",
    snapshotId: "snap_1",
    sshPublicKey: KEY,
    resources: { vcpu: 1, ramGb: 1, diskGb: 10 },
  });
});

test("buildCreateBody from a snapshot without a disk size sends none, so the API uses the source's", () => {
  const body = buildCreateBody({ name: "web", snapshotId: "snap_1", sshKey: KEY, vcpu: "1", ram: "2" });
  assert.deepEqual(body, {
    name: "web",
    snapshotId: "snap_1",
    sshPublicKey: KEY,
    resources: { vcpu: 1, ramGb: 2 },
  });
});

test("buildCreateBody from an image still needs a disk size", () => {
  assert.throws(
    () => buildCreateBody({ name: "web", image: "ubuntu-24.04", sshKey: KEY, vcpu: "1", ram: "1" }),
    /--disk is required unless --from-snapshot is given/,
  );
});

test("buildCreateBody refuses an image together with a snapshot, and neither of them", () => {
  const base = { name: "web", sshKey: KEY, vcpu: "1", ram: "1", disk: "10" };
  assert.throws(
    () => buildCreateBody({ ...base, image: "ubuntu-24.04", snapshotId: "snap_1" }),
    /--image and --from-snapshot cannot be used together/,
  );
  assert.throws(() => buildCreateBody(base), /--image is required unless --from-snapshot is given/);
});

// ── the prompts ─────────────────────────────────────────────────────────────

function scriptedIO(answers: string[]): PromptIO & { asked: string[] } {
  const queue = [...answers];
  const io = {
    asked: [] as string[],
    ask: async (q: string) => {
      io.asked.push(q);
      const next = queue.shift();
      if (next === undefined) throw new PromptAbortError();
      return next;
    },
    write: () => undefined,
    warn: () => undefined,
    close: () => undefined,
  };
  return io;
}

const catalog: CatalogSource = {
  images: async () => {
    throw new Error("the image list must not be asked for when creating from a snapshot");
  },
  regions: async () => ({ regions: [{ slug: "fra", name: "Frankfurt" }] }),
};
const keyFiles: KeyFiles = { home: "/home/ana", readFile: async () => KEY };

test("promptCreate with a snapshot never asks for an image or a disk size", async () => {
  const io = scriptedIO(["web", "1", "", "", KEY]); // name, region, vcpu, ram, key
  const answers = await promptCreate(
    { snapshotId: "snap_1" },
    { io, catalog, keyFiles },
  );
  assert.equal(answers.snapshotId, "snap_1");
  assert.equal(answers.image, undefined);
  assert.equal(answers.disk, undefined);
  assert.ok(!io.asked.some((q) => q.startsWith("Image") || q.startsWith("Disk")));
  const body = buildCreateBody(answers);
  assert.equal(body.snapshotId, "snap_1");
  assert.deepEqual(body.resources, { vcpu: 1, ramGb: 1 });
});

test("promptCreate with a snapshot still uses a disk size given as a flag", async () => {
  const io = scriptedIO(["web", "1", "", "", KEY]);
  const answers = await promptCreate({ snapshotId: "snap_1", disk: "40" }, { io, catalog, keyFiles });
  assert.equal(answers.disk, "40");
});

test("summarize says the Cube comes from the snapshot", () => {
  assert.equal(
    summarize({ name: "web", snapshotId: "snap_1", region: "fra", vcpu: "2", ram: "4", disk: "10" }),
    'Create cube "web" (from snapshot snap_1, region fra, 2 vCPU, 4 GB RAM, 10 GB disk)',
  );
  assert.equal(
    summarize({ name: "web", snapshotId: "snap_1", region: "fra", vcpu: "2", ram: "4" }),
    'Create cube "web" (from snapshot snap_1, region fra, 2 vCPU, 4 GB RAM, disk from the source Cube)',
  );
});

// ── the commands, against a local mock API ──────────────────────────────────

let api: MockApi;
const seen: Array<{ method?: string; url?: string; body: string }> = [];

const snapshot = (extra: Record<string, unknown> = {}) => ({
  id: "snap_1",
  cubeId: "cube_1",
  sourceCubeId: "cube_1",
  name: "base",
  sizeBytes: 2048,
  status: "completed",
  kind: "manual",
  isTemplate: true,
  createdAt: "2026-12-04T10:00:00.000Z",
  ...extra,
});

before(async () => {
  api = await startMockApi();
  api.on((req, res, body) => {
    seen.push({ method: req.method, url: req.url, body });
    const url = req.url ?? "";
    if (req.method === "GET" && url.startsWith("/api/v1/spaces/space_1/cubes?")) {
      return json(res, 200, {
        cubes: [cube("cube_1", "web")],
        pagination: { page: 1, limit: 100, total: 1, totalPages: 1 },
      });
    }
    if (req.method === "POST" && url === "/api/v1/spaces/space_1/cubes") {
      return json(res, 201, { cube: cube("cube_2", "from-template", { state: "pending" }) });
    }
    if (req.method === "PATCH" && url === "/api/v1/spaces/space_1/cubes/cube_1/snapshots/snap_1") {
      const { isTemplate } = JSON.parse(body) as { isTemplate: boolean };
      return json(res, 200, { snapshot: snapshot({ isTemplate }) });
    }
    if (req.method === "GET" && url.startsWith("/api/v1/spaces/space_1/templates")) {
      return json(res, 200, {
        templates: [
          snapshot(),
          snapshot({ id: "snap_2", name: "second", sourceCubeId: "cube_3", sizeBytes: null }),
        ],
      });
    }
    // There is no templates DELETE route: a template goes through its source Cube's snapshot DELETE.
    if (req.method === "DELETE" && url === "/api/v1/spaces/space_1/cubes/cube_1/snapshots/snap_1") {
      return json(res, 200, { success: true });
    }
    if (req.method === "DELETE" && url === "/api/v1/spaces/space_1/cubes/cube_3/snapshots/snap_2") {
      return json(res, 404, { error: "Snapshot not found." });
    }
    json(res, 404, { error: `no route for ${req.method} ${url}` });
  });
});

after(async () => {
  await api.close();
});

const writes = () => seen.filter((r) => r.method !== "GET");

async function runCreate(args: string[], deps: CreateDeps) {
  const program = new Command().exitOverride();
  program.option("--api-key <key>").option("--space <id>").option("--base-url <url>").option("--json");
  const out: string[] = [];
  // A subcommand does not inherit the parent's exitOverride, so a usage error would end the test process.
  program.addCommand(
    createCmd({ ...deps, stdout: (text) => void out.push(text) }).exitOverride(),
  );
  await program.parseAsync(
    ["node", "krova", "create", ...args, "--api-key", "kro_test", "--space", "space_1", "--base-url", api.baseUrl],
    { from: "node" },
  );
  return out.join("");
}

const noPrompts: CreateDeps = {
  interactive: () => false,
  makeIO: () => scriptedIO([]),
  keyFiles: () => keyFiles,
};

test("cubes create --from-snapshot posts snapshotId and needs no --image", async () => {
  seen.length = 0;
  const out = await runCreate(
    ["--name", "from-template", "--from-snapshot", "snap_1", "--ssh-key", KEY, "--disk", "20"],
    noPrompts,
  );
  const [post] = writes();
  assert.equal(post?.method, "POST");
  assert.deepEqual(JSON.parse(post?.body as string), {
    name: "from-template",
    snapshotId: "snap_1",
    sshPublicKey: KEY,
    resources: { vcpu: 1, ramGb: 1, diskGb: 20 },
  });
  assert.match(out, /Created cube cube_2 \(pending\)/);
});

test("cubes create --from-snapshot without --disk sends no diskGb", async () => {
  seen.length = 0;
  await runCreate(["--name", "from-template", "--from-snapshot", "snap_1", "--ssh-key", KEY], noPrompts);
  const [post] = writes();
  assert.deepEqual(JSON.parse(post?.body as string), {
    name: "from-template",
    snapshotId: "snap_1",
    sshPublicKey: KEY,
    resources: { vcpu: 1, ramGb: 1 },
  });
});

test("cubes create --from-snapshot with --image is refused before any request", async () => {
  seen.length = 0;
  await assert.rejects(
    runCreate(
      ["--name", "x", "--image", "ubuntu-24.04", "--from-snapshot", "snap_1", "--ssh-key", KEY],
      noPrompts,
    ),
    (err: unknown) =>
      (err as { code?: string }).code === "commander.conflictingOption" &&
      /--from-snapshot/.test((err as Error).message) &&
      /--image/.test((err as Error).message),
  );
  assert.equal(seen.length, 0);
});

test("cubes create without --image or --from-snapshot still names --image as missing", async () => {
  seen.length = 0;
  await assert.rejects(
    runCreate(["--name", "x", "--ssh-key", KEY], noPrompts),
    (err: unknown) => /required option '--image <slug>' not specified/.test((err as Error).message),
  );
  assert.equal(seen.length, 0);
});

test("snapshots template marks a snapshot and says how to use it", async () => {
  seen.length = 0;
  const run = await runCli(api.baseUrl, ["snapshots", "template", "web", "snap_1"]);
  assert.equal(run.code, 0, run.stderr);
  const [patch] = writes();
  assert.equal(patch?.method, "PATCH");
  assert.equal(patch?.url, "/api/v1/spaces/space_1/cubes/cube_1/snapshots/snap_1");
  assert.deepEqual(JSON.parse(patch?.body as string), { isTemplate: true });
  assert.match(run.stdout, /Snapshot snap_1 is now a template/);
  assert.match(run.stdout, /krova cubes create --from-snapshot snap_1/);
});

test("snapshots template --off turns it back into a snapshot", async () => {
  seen.length = 0;
  const run = await runCli(api.baseUrl, ["snapshots", "template", "web", "snap_1", "--off"]);
  assert.equal(run.code, 0, run.stderr);
  assert.deepEqual(JSON.parse(writes()[0]?.body as string), { isTemplate: false });
  assert.match(run.stdout, /Snapshot snap_1 is no longer a template/);
});

test("snapshots template --json prints the snapshot", async () => {
  const run = await runCli(api.baseUrl, ["snapshots", "template", "web", "snap_1", "--json"]);
  assert.equal(run.code, 0, run.stderr);
  assert.equal(JSON.parse(run.stdout).isTemplate, true);
});

test("snapshots template --label sets the labels with the template mark in one PATCH", async () => {
  seen.length = 0;
  const run = await runCli(api.baseUrl, ["snapshots", "template", "web", "snap_1", "--label", "team=ml", "--label", "env=ci"]);
  assert.equal(run.code, 0, run.stderr);
  assert.deepEqual(JSON.parse(writes()[0]?.body as string), { isTemplate: true, labels: { team: "ml", env: "ci" } });
});

test("snapshots template refuses a malformed --label before any request", async () => {
  seen.length = 0;
  const run = await runCli(api.baseUrl, ["snapshots", "template", "web", "snap_1", "--label", "nope"]);
  assert.notEqual(run.code, 0);
  assert.match(run.stderr, /--label must look like key=value/);
  assert.equal(seen.length, 0);
});

test("templates list shows each template with its source Cube", async () => {
  const run = await runCli(api.baseUrl, ["templates", "list"]);
  assert.equal(run.code, 0, run.stderr);
  const lines = run.stdout.trimEnd().split("\n");
  assert.match(lines[0] as string, /^ID\s+NAME\s+STATUS\s+SIZE \(BYTES\)\s+SOURCE CUBE\s+CREATED$/);
  assert.match(lines[1] as string, /^snap_1\s+base\s+completed\s+2048\s+cube_1\s+2026-12-04T10:00:00\.000Z$/);
  assert.match(lines[2] as string, /^snap_2\s+second\s+completed\s+cube_3\s+2026-12-04T10:00:00\.000Z$/);
  assert.ok(!run.stdout.includes("(deleted)"));
});

test("templates list --json prints the templates", async () => {
  const run = await runCli(api.baseUrl, ["templates", "list", "--json"]);
  const list = JSON.parse(run.stdout) as Array<{ id: string; sourceCubeId: string }>;
  assert.deepEqual(
    list.map((t) => [t.id, t.sourceCubeId]),
    [
      ["snap_1", "cube_1"],
      ["snap_2", "cube_3"],
    ],
  );
});

test("templates list --label sends each term as its own label parameter", async () => {
  seen.length = 0;
  const run = await runCli(api.baseUrl, ["templates", "list", "--label", "team=ml", "--label", "env=ci"]);
  assert.equal(run.code, 0, run.stderr);
  const url = new URL(seen[0]?.url ?? "", "http://x");
  assert.equal(url.pathname, "/api/v1/spaces/space_1/templates");
  assert.deepEqual(url.searchParams.getAll("label"), ["team=ml", "env=ci"]);
});

test("templates delete finds the template's Cube in the list and deletes through its snapshot route", async () => {
  seen.length = 0;
  const run = await runCli(api.baseUrl, ["templates", "delete", "snap_1", "--yes"]);
  assert.equal(run.code, 0, run.stderr);
  assert.equal(seen[0]?.method, "GET");
  assert.equal(seen[0]?.url, "/api/v1/spaces/space_1/templates?page=1&limit=100");
  assert.equal(writes().length, 1);
  assert.equal(writes()[0]?.method, "DELETE");
  assert.equal(writes()[0]?.url, "/api/v1/spaces/space_1/cubes/cube_1/snapshots/snap_1");
  assert.match(run.stdout, /Deleted template snap_1/);
});

test("templates delete --json prints the id and the result", async () => {
  const run = await runCli(api.baseUrl, ["templates", "delete", "snap_1", "--yes", "--json"]);
  assert.deepEqual(JSON.parse(run.stdout), { id: "snap_1", result: "deleted" });
});

test("templates delete of an id that is not a template stops before deleting anything", async () => {
  seen.length = 0;
  const run = await runCli(api.baseUrl, ["templates", "delete", "snap_x", "--yes"]);
  assert.notEqual(run.code, 0);
  assert.match(run.stderr, /No template snap_x/);
  assert.equal(writes().length, 0);
});

test("templates delete exits non-zero with the API's message when the delete is refused", async () => {
  const run = await runCli(api.baseUrl, ["templates", "delete", "snap_2", "--yes"]);
  assert.notEqual(run.code, 0);
  assert.match(run.stderr, /Snapshot not found/);
});
