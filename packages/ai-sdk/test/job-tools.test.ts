import assert from "node:assert/strict";
import { test } from "node:test";
import type {
  RunJobOptions,
  RunJobResult,
  RunJobSpec,
  SyncOptions,
  SyncResult,
} from "@krovacloud/sdk/ssh";
import { asSchema } from "ai";
import { krovaRunJobTool, krovaSyncTool } from "../src/index.js";

// biome-ignore lint/suspicious/noExplicitAny: only execute() is driven here.
async function exec(t: { execute?: any }, input: unknown, abortSignal?: AbortSignal): Promise<any> {
  assert.ok(t.execute, "tool has an execute function");
  return await t.execute(input, {
    toolCallId: "call_1",
    messages: [],
    context: undefined,
    abortSignal,
  });
}

const pushResult = (over: Partial<SyncResult> = {}): SyncResult => ({
  direction: "push",
  transferred: ["a.txt"],
  unchanged: 2,
  deleted: [],
  skipped: [],
  skippedWhy: [],
  source: "git",
  ...over,
});

function fakeSyncShell(result: SyncResult = pushResult()) {
  const calls: { localDir: string; remotePath: string; options: SyncOptions | undefined }[] = [];
  return {
    calls,
    shell: {
      files: {
        async sync(localDir: string, remotePath: string, options?: SyncOptions) {
          calls.push({ localDir, remotePath, options });
          return result;
        },
      },
    },
  };
}

test("krova_sync: the developer fixes the folders, the model picks delete, exclude and pull", async () => {
  const { shell, calls } = fakeSyncShell();
  const t = krovaSyncTool({ shell, localDir: "/proj", remotePath: "app" });
  const out = await exec(t, { delete: true, exclude: ["*.log"] });
  assert.deepEqual(calls, [
    { localDir: "/proj", remotePath: "app", options: { delete: true, exclude: ["*.log"] } },
  ]);
  assert.deepEqual(out, {
    direction: "push",
    transferredCount: 1,
    transferred: ["a.txt"],
    unchanged: 2,
    deletedCount: 0,
    deleted: [],
    skippedSymlinks: 0,
    skipped: [],
    skippedCount: 0,
  });
});

test("krova_sync: a pull reports what the name rules left out, with a reason", async () => {
  const { shell } = fakeSyncShell(
    pushResult({
      direction: "pull",
      transferred: ["out/ok.txt"],
      skipped: ["out/.git/config"],
      skippedWhy: [
        {
          path: "out/.git/config",
          reason: "a name that is, or can mean, .git, which a pull never writes",
        },
      ],
    }),
  );
  const t = krovaSyncTool({ shell, localDir: "/proj", remotePath: "app" });
  const out = await exec(t, { pull: ["out"] });
  assert.equal(out.skippedCount, 1);
  assert.equal(out.skippedSymlinks, 0);
  assert.deepEqual(out.skipped, [
    {
      path: "out/.git/config",
      reason: "a name that is, or can mean, .git, which a pull never writes",
    },
  ]);
});

test("krova_sync: a pull is sent as pull, and the input cannot name a local or remote folder", async () => {
  const { shell, calls } = fakeSyncShell(
    pushResult({ direction: "pull", transferred: ["out/r.xml"], unchanged: 0 }),
  );
  const t = krovaSyncTool({ shell, localDir: "/proj", remotePath: "app" });
  const out = await exec(t, { pull: ["out"] });
  assert.deepEqual(calls[0]?.options, { pull: ["out"] });
  assert.equal(out.direction, "pull");
  const schema = asSchema(t.inputSchema).jsonSchema as {
    properties: Record<string, unknown>;
    additionalProperties?: unknown;
  };
  assert.deepEqual(Object.keys(schema.properties).sort(), ["delete", "exclude", "pull"]);
});

test("krova_sync: long file lists are cut and the counts stay exact", async () => {
  const many = Array.from({ length: 250 }, (_, i) => `f${i}.txt`);
  const { shell } = fakeSyncShell(pushResult({ transferred: many }));
  const out = await exec(krovaSyncTool({ shell, localDir: "/p", remotePath: "a" }), {});
  assert.equal(out.transferredCount, 250);
  assert.equal(out.transferred.length, 100);
});

function fakeRunJob(over: Partial<RunJobResult> = {}) {
  const calls: { spec: RunJobSpec; command: unknown; options: RunJobOptions }[] = [];
  const result: RunJobResult = {
    cubeId: "cube_1",
    created: true,
    deleted: true,
    kept: false,
    deleteAt: undefined,
    exitCode: 0,
    stdout: "ok\n",
    stderr: "",
    sync: pushResult(),
    ...over,
  };
  const runJob = async (
    _c: unknown,
    spec: RunJobSpec,
    command: string | readonly string[],
    options?: RunJobOptions,
  ) => {
    calls.push({ spec, command, options: options ?? {} });
    return result;
  };
  return { calls, runJob: runJob as never };
}

test("krova_sync: a pull path that could carry code is refused before the shell is touched", async () => {
  const { shell, calls } = fakeSyncShell();
  const t = krovaSyncTool({ shell, localDir: "/proj", remotePath: "app" });
  for (const bad of [
    ".git/config",
    "x/.git/hooks",
    "x/.GIT/config",
    "node_modules/p",
    ".husky/pre-commit",
    ".vscode/tasks.json",
    ".envrc",
    "../x",
    "/etc/passwd",
  ]) {
    await assert.rejects(() => exec(t, { pull: [bad] }), /never copied back|relative|outside/, bad);
  }
  assert.equal(calls.length, 0);
});

test("krova_sync: the schema caps the number and length of exclude globs and pull paths", async () => {
  const t = krovaSyncTool({ shell: fakeSyncShell().shell, localDir: "/p", remotePath: "a" });
  const schema = asSchema(t.inputSchema).jsonSchema as {
    properties: Record<string, { maxItems?: number; items?: { maxLength?: number } }>;
  };
  assert.equal(schema.properties.exclude?.maxItems, 64);
  assert.equal(schema.properties.exclude?.items?.maxLength, 256);
  assert.equal(schema.properties.pull?.maxItems, 64);
  assert.ok(schema.properties.pull?.items?.maxLength);
  assert.equal("maxDeletes" in schema.properties, false, "the model cannot raise the delete limit");
});

test("krova_sync: the schema refuses exclude lists the engine would refuse (** count, total characters)", async () => {
  const t = krovaSyncTool({ shell: fakeSyncShell().shell, localDir: "/p", remotePath: "a" });
  const schema = asSchema(t.inputSchema);
  assert.ok(schema.validate, "the schema can validate");
  const ok = async (exclude: string[]) => (await schema.validate?.({ exclude }))?.success;
  assert.equal(await ok([`${"**/".repeat(8)}x`]), true);
  assert.equal(await ok([`${"**/".repeat(85)}x`]), false, "85 ** in one pattern");
  assert.equal(
    await ok(Array.from({ length: 17 }, () => "a".repeat(256))),
    false,
    "more than 4096 characters in all",
  );
  assert.equal(await ok(Array.from({ length: 16 }, () => "a".repeat(256))), true);
});

test("krova_run_job: runs the command with the developer's spec and the model's pull, env and timeout", async () => {
  const { calls, runJob } = fakeRunJob({
    exitCode: 1,
    stdout: "FAIL\n",
    pulled: pushResult({ direction: "pull", transferred: ["out/r.xml"] }),
  });
  const t = krovaRunJobTool({
    krova: {} as never,
    spaceId: "space_1",
    localDir: "/proj",
    image: "ubuntu-24.04",
    vcpu: 2,
    runJob,
  });
  const ac = new AbortController();
  const out = await exec(
    t,
    { command: "npm test", pull: ["out"], env: { CI: "1" }, timeoutSeconds: 90 },
    ac.signal,
  );
  assert.equal(calls.length, 1);
  assert.deepEqual(calls[0]?.spec, {
    spaceId: "space_1",
    localDir: "/proj",
    image: "ubuntu-24.04",
    vcpu: 2,
  });
  assert.equal(calls[0]?.command, "npm test");
  assert.deepEqual(calls[0]?.options.pull, ["out"]);
  assert.deepEqual(calls[0]?.options.env, { CI: "1" });
  assert.equal(calls[0]?.options.timeoutMs, 90_000);
  assert.equal(calls[0]?.options.signal, ac.signal);
  assert.equal(out.exitCode, 1);
  assert.equal(out.stdout, "FAIL\n");
  assert.deepEqual(out.pulled, ["out/r.xml"]);
  assert.equal(out.deleted, true);
  assert.equal(out.cubeId, "cube_1");
});

test("krova_run_job: output is cut to the cap, and a failed delete is shown to the model", async () => {
  const { runJob } = fakeRunJob({
    stdout: "x".repeat(5000),
    deleted: false,
    kept: true,
    connectionLost: true,
    deleteError: "refused",
    pullError: "nope",
  });
  const t = krovaRunJobTool({
    krova: {} as never,
    spaceId: "s",
    localDir: "/p",
    image: "i",
    maxOutputBytes: 100,
    runJob,
  });
  const out = await exec(t, { command: "true" });
  assert.equal(out.truncated, true);
  assert.ok(out.stdout.length < 400);
  assert.equal(out.deleted, false);
  assert.equal(out.kept, true);
  assert.equal(out.connectionLost, true, "the model can tell a dropped connection from a signal");
  assert.equal(out.deleteError, "refused");
  assert.equal(out.pullError, "nope");
});

test("krova_run_job: the input is a command, pull, env and a timeout and nothing else", () => {
  const t = krovaRunJobTool({
    krova: {} as never,
    spaceId: "s",
    localDir: "/p",
    image: "i",
    runJob: fakeRunJob().runJob,
  });
  const schema = asSchema(t.inputSchema).jsonSchema as {
    properties: Record<string, unknown>;
    required?: string[];
  };
  assert.deepEqual(Object.keys(schema.properties).sort(), [
    "command",
    "env",
    "pull",
    "timeoutSeconds",
  ]);
  assert.deepEqual(schema.required, ["command"]);
});
