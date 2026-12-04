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

type FieldTarget = string | string[] | { skip: string } | { arg: string };

interface Entry {
  sdk: string | null;
  sdkReason?: string;
  cli: string | null;
  cliReason?: string;
  fields: Record<string, FieldTarget>;
}

const root = join(import.meta.dirname, "..", "..");
const manifest = JSON.parse(readFileSync(join(root, "cli", "parity.json"), "utf8")) as { operations: Record<string, Entry> };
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

const operations = specOperations();

/** The subcommand `words` names, looking at aliases too. */
function findCommand(program: Command, words: string[]): Command | undefined {
  let cmd: Command | undefined = program;
  for (const word of words) {
    cmd = cmd.commands.find((c) => c.name() === word || c.aliases().includes(word));
    if (!cmd) return undefined;
  }
  return cmd;
}

const flagsOf = (target: FieldTarget): string[] | undefined =>
  typeof target === "string" ? [target] : Array.isArray(target) ? target : undefined;

test("the manifest lists exactly the operations in the OpenAPI snapshot", () => {
  assert.deepEqual(Object.keys(manifest.operations).sort(), [...operations.keys()].sort());
});

test("each operation's body keys, query parameters and Idempotency-Key header are exactly the manifest's fields", () => {
  for (const [op, names] of operations) {
    const entry = manifest.operations[op];
    assert.ok(entry, `${op} is missing from parity.json`);
    assert.deepEqual(Object.keys(entry.fields).sort(), names, `${op}: the manifest's fields differ from the spec's`);
  }
});

test("each sdk path is a function on a KrovaClient, or is null with a reason", () => {
  const client = new KrovaClient({ apiKey: "kro_parity" }) as unknown as Record<string, unknown>;
  for (const [op, entry] of Object.entries(manifest.operations)) {
    if (entry.sdk === null) {
      assert.ok(entry.sdkReason?.trim(), `${op}: sdk is null, so it needs an sdkReason`);
      continue;
    }
    const fn = entry.sdk.split(".").reduce<unknown>((acc, key) => (acc as Record<string, unknown> | undefined)?.[key], client);
    assert.equal(typeof fn, "function", `${op}: sdk "${entry.sdk}" is not a function on KrovaClient`);
  }
});

test("each cli path is a subcommand of buildProgram(), or is null with a reason", () => {
  const program = buildProgram();
  for (const [op, entry] of Object.entries(manifest.operations)) {
    if (entry.cli === null) {
      assert.ok(entry.cliReason?.trim(), `${op}: cli is null, so it needs a cliReason`);
      continue;
    }
    assert.ok(findCommand(program, entry.cli.split(" ")), `${op}: cli "${entry.cli}" is not a command of krova`);
  }
});

test("each flag and argument the manifest names exists on its command, and each skip gives a reason", () => {
  const program = buildProgram();
  for (const [op, entry] of Object.entries(manifest.operations)) {
    const cmd = entry.cli === null ? undefined : findCommand(program, entry.cli.split(" "));
    for (const [field, target] of Object.entries(entry.fields)) {
      const where = `${op} field ${field}`;
      if (typeof target === "object" && !Array.isArray(target)) {
        if ("skip" in target) {
          assert.ok(target.skip.trim(), `${where}: a skip needs a reason`);
        } else {
          assert.ok(cmd, `${where}: an argument needs a cli command`);
          const names = cmd.registeredArguments.map((a) => a.name());
          assert.ok(names.includes(target.arg), `${where}: "${cmd.name()}" has no <${target.arg}> argument (it has ${names.join(", ") || "none"})`);
        }
        continue;
      }
      const flags = flagsOf(target) ?? [];
      assert.ok(flags.length > 0, `${where}: name a flag, a list of flags, an argument or a skip`);
      assert.ok(cmd, `${where}: a flag needs a cli command, so give cli a command or skip the field`);
      const have = new Set(cmd.options.map((o) => o.long));
      for (const flag of flags) assert.ok(have.has(flag), `${where}: "${entry.cli}" has no ${flag} flag`);
    }
  }
});

test("a command that has no CLI path has every field skipped", () => {
  for (const [op, entry] of Object.entries(manifest.operations)) {
    if (entry.cli !== null) continue;
    for (const [field, target] of Object.entries(entry.fields)) {
      assert.ok(typeof target === "object" && !Array.isArray(target) && "skip" in target, `${op} field ${field}: with no cli command the field can only be skipped`);
    }
  }
});

test("the guard catches the failures it exists for", () => {
  // A field the spec has and the manifest forgot, a flag that is not there, and a command that is not there.
  const withoutField = Object.keys(manifest.operations["POST /spaces/{spaceId}/cubes"]?.fields ?? {}).filter((f) => f !== "sandbox");
  assert.notDeepEqual(withoutField.sort(), operations.get("POST /spaces/{spaceId}/cubes"));
  const program = buildProgram();
  assert.equal(findCommand(program, ["cubes", "no-such-command"]), undefined);
  const create = findCommand(program, ["cubes", "create"]);
  assert.ok(create && !create.options.some((o) => o.long === "--no-such-flag"));
});
