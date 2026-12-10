import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";

import type { Command } from "commander";

import * as docker from "@krovacloud/sdk/docker";
import * as sandbox from "@krovacloud/sdk/sandbox";
import * as ssh from "@krovacloud/sdk/ssh";

import { buildProgram } from "../src/program.js";

// parity.json is keyed by REST operation, and exec, files and Docker have none (they go over the
// Cube's own SSH, decision B1). parity-ssh.json lists them instead. This test fails when an entry
// names an SDK function, a CLI command or a Skill word that does not exist, so a feature cannot
// be renamed on one surface and left behind on the others. The MCP and AI SDK names are checked
// by tests in those packages, from the same file.

type Skip = { skip: string };
interface Feature {
  sdk: string[];
  cli: string | string[];
  mcp: string | Skip;
  aiSdk: string | Skip;
  skill: string | Skip;
  /** The Python symbols (`module:Name`, `module:Class.method`) in krova-python, or why there are none. */
  python: Skip | string[];
}

const root = join(import.meta.dirname, "..", "..", "..");
const file = JSON.parse(readFileSync(join(root, "packages", "cli", "parity-ssh.json"), "utf8")) as {
  rest: string;
  features: Record<string, Feature>;
};

function findCommand(program: Command, words: string[]): Command | undefined {
  let cmd: Command | undefined = program;
  for (const word of words) {
    cmd = cmd.commands.find((c) => c.name() === word || c.aliases().includes(word));
    if (!cmd) return undefined;
  }
  return cmd;
}

test("the file says why there is no REST endpoint", () => {
  assert.match(file.rest, /B1/);
});

test("every SDK function an entry names exists", () => {
  for (const [name, f] of Object.entries(file.features)) {
    assert.ok(f.sdk.length > 0, `${name} names an SDK function`);
    for (const ref of f.sdk) {
      const [module, path] = ref.split(":") as [string, string];
      const [first, second] = path.split(".") as [string, string | undefined];
      const exports = ({ docker, ssh, sandbox } as Record<string, unknown>)[module] as Record<string, unknown> | undefined;
      if (!exports) assert.fail(`${name}: unknown module in ${ref}`);
      if (second === undefined) {
        // A plain function, such as `runJob`.
        assert.equal(typeof exports[first], "function", `${name}: ${module} ${first}`);
      } else {
        // A method of a class: an instance method, or a static one such as `Sandbox.create`.
        const cls = exports[first] as ({ prototype?: Record<string, unknown> } & Record<string, unknown>) | undefined;
        assert.ok(cls?.prototype, `${name}: ${module} ${first} is a class`);
        assert.ok(
          typeof cls.prototype[second] === "function" || typeof cls[second] === "function",
          `${name}: ${first}.${second}`,
        );
      }
    }
  }
});

test("every CLI command an entry names exists", () => {
  const program = buildProgram();
  for (const [name, f] of Object.entries(file.features)) {
    for (const cli of Array.isArray(f.cli) ? f.cli : [f.cli]) {
      assert.ok(findCommand(program, cli.split(" ")), `${name}: krova ${cli}`);
    }
  }
});

test("a surface that is not built says why, and the rest name the tool", () => {
  for (const [name, f] of Object.entries(file.features)) {
    for (const surface of ["mcp", "aiSdk", "skill"] as const) {
      const v = f[surface];
      if (typeof v === "string") assert.ok(v.trim(), `${name}.${surface}`);
      else assert.ok(v.skip.trim(), `${name}.${surface} needs a reason`);
    }
  }
});

test("every feature names its Python symbols, or says why there are none", () => {
  const symbol = /^krova(\.[a-z_]+)+:[A-Za-z_]\w*(\.[A-Za-z_]\w*)?$/;
  for (const [name, f] of Object.entries(file.features)) {
    if (Array.isArray(f.python)) {
      assert.ok(f.python.length > 0, `${name}: python lists a symbol`);
      for (const ref of f.python) assert.match(ref, symbol, `${name}: ${ref}`);
    } else {
      assert.ok(f.python.skip.trim(), `${name}.python needs a reason`);
      // krova-python carries exec, files, run_job, docker_host and the sandbox functions since its PR 17.
      assert.doesNotMatch(f.python.skip, /not in krova-python/i, `${name}: this is in krova-python`);
    }
  }
});

test("the sandbox features are listed, with the CLI command that reaches each", () => {
  const expected: Record<string, string> = {
    "sandbox.spec": "sandbox validate",
    "sandbox.up": "sandbox up",
    "sandbox.down": "sandbox down",
    "sandbox.status": "sandbox status",
    "sandbox.prune": "sandbox prune",
  };
  for (const [name, cli] of Object.entries(expected)) {
    const f = file.features[name];
    assert.ok(f, `${name} is missing from parity-ssh.json`);
    assert.equal(f.cli, cli);
    assert.ok(Array.isArray(f.python), `${name} has Python symbols`);
  }
});

test("the Skill mentions every tool it is told to", () => {
  const skill = readFileSync(join(root, "skills", "krova", "SKILL.md"), "utf8");
  for (const [name, f] of Object.entries(file.features)) {
    if (typeof f.skill === "string") assert.ok(skill.includes(`\`${f.skill}\``), `${name}: SKILL.md names ${f.skill}`);
  }
});
