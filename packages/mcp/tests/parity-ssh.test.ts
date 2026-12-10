import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { TOOLS } from "../src/tools.js";

// The MCP half of packages/cli/parity-ssh.json: every MCP tool it names is registered, and every
// cube_* tool that goes over SSH is listed there, so a tool cannot be added without the SDK
// function, CLI command and Skill wording that go with it (the CLI test checks those).
const file = JSON.parse(readFileSync(join(import.meta.dirname, "..", "..", "cli", "parity-ssh.json"), "utf8")) as {
  features: Record<string, { mcp: string | { skip: string } }>;
};

test("every MCP tool in parity-ssh.json is registered", () => {
  const names = new Set(TOOLS.map((t) => t.name));
  for (const [feature, f] of Object.entries(file.features)) {
    if (typeof f.mcp === "string") assert.ok(names.has(f.mcp), `${feature}: ${f.mcp}`);
  }
});

test("every cube_* and sandbox_* tool is listed in parity-ssh.json", () => {
  const listed = new Set(
    Object.values(file.features).flatMap((f) => (typeof f.mcp === "string" ? [f.mcp] : [])),
  );
  for (const tool of TOOLS) {
    if (tool.name.startsWith("cube_") || tool.name.startsWith("sandbox_")) {
      assert.ok(listed.has(tool.name), `${tool.name} is not in parity-ssh.json`);
    }
  }
});

test("sandbox.spec and sandbox.prune name the MCP tools that now exist", () => {
  assert.equal(file.features["sandbox.spec"]?.mcp, "sandbox_validate");
  assert.equal(file.features["sandbox.prune"]?.mcp, "sandbox_prune");
});
