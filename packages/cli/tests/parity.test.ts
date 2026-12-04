import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";

import type { Command } from "commander";

import { KrovaClient } from "@krovacloud/sdk";

import { buildProgram } from "../src/program.js";

// The parity guard. Every public REST operation in the OpenAPI snapshot
// (packages/sdk/openapi.json) has an entry in packages/cli/parity.json that
// says which SDK function and which CLI command reach it, and which flag
// carries each of its body keys, query parameters and the Idempotency-Key
// header. This test fails when the spec grows an operation or an option that
// the manifest does not know, and when the manifest names an SDK function, a
// command or a flag that does not exist. A new option in the API therefore
// cannot ship without somebody deciding, in this file's manifest, how a user
// reaches it.
//
// The checking is one function, `problems`, so the last test can run it on a
// deliberately broken copy of the manifest and see that it reports each break.

type FieldTarget = string | string[] | { skip: string } | { arg: string };

interface Entry {
  sdk: string | null;
  sdkReason?: string;
  cli: string | null;
  cliReason?: string;
  fields: Record<string, FieldTarget>;
}

type Operations = Record<string, Entry>;

const root = join(import.meta.dirname, "..", "..");
const manifest = JSON.parse(readFileSync(join(root, "cli", "parity.json"), "utf8")) as { operations: Operations };
const spec = JSON.parse(readFileSync(join(root, "sdk", "openapi.json"), "utf8")) as Record<string, any>;

const METHODS = ["get", "put", "post", "patch", "delete"];

const resolveRef = (node: any): any => {
  if (node && typeof node === "object" && typeof node.$ref === "string") {
    const target = node.$ref
      .replace(/^#\//, "")
      .split("/")
      .reduce((acc: any, key: string) => acc?.[key], spec);
    assert.ok(target, `unresolved $ref ${node.$ref}`);
    return resolveRef(target);
  }
  return node;
};

/** Every "METHOD /path" in the spec, with the names a caller can send: body keys, query parameters, headers. */
function specOperations(): Map<string, string[]> {
  const out = new Map<string, string[]>();
  for (const [path, item] of Object.entries<any>(spec.paths)) {
    for (const method of METHODS) {
      const op = item[method];
      if (!op) continue;
      const names = new Set<string>();
      for (const raw of [...(item.parameters ?? []), ...(op.parameters ?? [])]) {
        const param = resolveRef(raw);
        if (param.in === "query" || param.in === "header") names.add(param.name);
      }
      const body = resolveRef(op.requestBody)?.content?.["application/json"]?.schema;
      if (body) {
        const schema = resolveRef(body);
        assert.ok(!schema.allOf && !schema.oneOf && !schema.anyOf, `${method} ${path}: a composed request body needs this test taught how to read it`);
        for (const key of Object.keys(schema.properties ?? {})) names.add(key);
      }
      out.set(`${method.toUpperCase()} ${path}`, [...names].sort());
    }
  }
  return out;
}

/** The subcommand `words` names, looking at aliases too. */
function findCommand(program: Command, words: string[]): Command | undefined {
  let cmd: Command | undefined = program;
  for (const word of words) {
    cmd = cmd.commands.find((c) => c.name() === word || c.aliases().includes(word));
    if (!cmd) return undefined;
  }
  return cmd;
}

const isSkip = (t: FieldTarget): t is { skip: string } => typeof t === "object" && !Array.isArray(t) && "skip" in t;
const isArg = (t: FieldTarget): t is { arg: string } => typeof t === "object" && !Array.isArray(t) && "arg" in t;

/** Everything wrong with `ops` as a description of the spec, the SDK and the CLI. Empty means in step. */
function problems(ops: Operations): string[] {
  const found: string[] = [];
  const operations = specOperations();
  const program = buildProgram();
  const client = new KrovaClient({ apiKey: "kro_parity" }) as unknown as Record<string, unknown>;

  for (const op of operations.keys()) if (!ops[op]) found.push(`${op} is missing from parity.json`);
  for (const op of Object.keys(ops)) if (!operations.has(op)) found.push(`${op} is in parity.json but not in the spec`);

  for (const [op, entry] of Object.entries(ops)) {
    const names = operations.get(op);
    if (names) {
      const have = Object.keys(entry.fields).sort();
      for (const n of names) if (!have.includes(n)) found.push(`${op}: the spec has ${n} and the manifest has no field for it`);
      for (const n of have) if (!names.includes(n)) found.push(`${op}: the manifest has field ${n} and the spec does not`);
    }

    if (entry.sdk === null) {
      if (!entry.sdkReason?.trim()) found.push(`${op}: sdk is null, so it needs an sdkReason`);
    } else {
      const fn = entry.sdk.split(".").reduce<unknown>((acc, key) => (acc as Record<string, unknown> | undefined)?.[key], client);
      if (typeof fn !== "function") found.push(`${op}: sdk "${entry.sdk}" is not a function on KrovaClient`);
    }

    let cmd: Command | undefined;
    if (entry.cli === null) {
      if (!entry.cliReason?.trim()) found.push(`${op}: cli is null, so it needs a cliReason`);
    } else {
      cmd = findCommand(program, entry.cli.split(" "));
      if (!cmd) found.push(`${op}: cli "${entry.cli}" is not a command of krova`);
    }

    for (const [field, target] of Object.entries(entry.fields)) {
      const where = `${op} field ${field}`;
      if (isSkip(target)) {
        if (!target.skip.trim()) found.push(`${where}: a skip needs a reason`);
      } else if (isArg(target)) {
        const names2 = cmd?.registeredArguments.map((a) => a.name()) ?? [];
        if (!cmd) found.push(`${where}: an argument needs a cli command`);
        else if (!names2.includes(target.arg)) found.push(`${where}: "${entry.cli}" has no <${target.arg}> argument`);
      } else {
        const flags = typeof target === "string" ? [target] : target;
        if (flags.length === 0) found.push(`${where}: name a flag, a list of flags, an argument or a skip`);
        if (entry.cli === null) found.push(`${where}: with no cli command the field can only be skipped`);
        else if (cmd) {
          const have = new Set(cmd.options.map((o) => o.long));
          for (const flag of flags) if (!have.has(flag)) found.push(`${where}: "${entry.cli}" has no ${flag} flag`);
        }
      }
    }
  }
  return found;
}

test("the manifest is in step with the OpenAPI snapshot, the SDK and the CLI", () => {
  assert.deepEqual(problems(manifest.operations), []);
});

test("the manifest lists exactly the operations in the OpenAPI snapshot", () => {
  assert.deepEqual(Object.keys(manifest.operations).sort(), [...specOperations().keys()].sort());
});

test("the check reports each way a manifest can be wrong", () => {
  const broken: Operations = structuredClone(manifest.operations);
  const create = broken["POST /spaces/{spaceId}/cubes"]!;

  // The spec has an option the manifest forgot.
  delete create.fields.sandbox;
  // The manifest has an option the spec does not.
  create.fields.notInTheSpec = "--name";
  // A flag the command does not have.
  create.fields.region = "--no-such-flag";
  // An operation the manifest forgot, and one the spec does not have.
  delete broken["GET /images"];
  broken["GET /not-an-operation"] = { sdk: null, sdkReason: "x", cli: null, cliReason: "x", fields: {} };
  // An SDK function and a command that do not exist.
  broken["GET /pricing"] = { ...broken["GET /pricing"]!, sdk: "catalog.nope", cli: "no such command" };
  // A null path with no reason, a skip with no reason, and an argument the command lacks.
  broken["GET /regions"] = { sdk: null, cli: null, fields: {} };
  broken["POST /spaces/{spaceId}/cubes/{cubeId}/restore"]!.fields.snapshotId = { arg: "nope" };
  broken["POST /spaces/{spaceId}/cubes/{cubeId}/snapshots"]!.fields.name = { skip: "  " };

  const found = problems(broken).join("\n");
  for (const expected of [
    "the spec has sandbox and the manifest has no field for it",
    "the manifest has field notInTheSpec and the spec does not",
    '"cubes create" has no --no-such-flag flag',
    "GET /images is missing from parity.json",
    "GET /not-an-operation is in parity.json but not in the spec",
    'sdk "catalog.nope" is not a function on KrovaClient',
    'cli "no such command" is not a command of krova',
    "GET /regions: sdk is null, so it needs an sdkReason",
    "GET /regions: cli is null, so it needs a cliReason",
    'has no <nope> argument',
    "a skip needs a reason",
  ]) {
    assert.ok(found.includes(expected), `the check did not report: ${expected}\n--- it reported:\n${found}`);
  }
  // And the real manifest is still clean, so the checks above are not noise.
  assert.deepEqual(problems(manifest.operations), []);
});

test("a field mapped to a flag on a command with no CLI path is reported", () => {
  const broken: Operations = structuredClone(manifest.operations);
  broken["POST /auth/cli/poll"] = { ...broken["POST /auth/cli/poll"]!, cli: null, cliReason: "x", fields: { deviceCode: "--device-code" } };
  assert.ok(problems(broken).some((p) => p.includes("with no cli command the field can only be skipped")));
});
