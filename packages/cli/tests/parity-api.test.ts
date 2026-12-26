import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";

import type { Command } from "commander";
import { KrovaClient } from "@krovacloud/sdk";

import { buildProgram } from "../src/program.js";

// parity-api.json: the SDK method, CLI command and MCP tool of each exec and files API feature exist.
interface Feature {
  sdk: string[];
  cli: string | null;
  cliReason?: string;
  mcp: string | null;
  mcpReason?: string;
}
const root = join(import.meta.dirname, "..", "..");
const file = JSON.parse(readFileSync(join(root, "cli", "parity-api.json"), "utf8")) as { features: Record<string, Feature> };
const mcpSource = readFileSync(join(root, "mcp", "src", "guest-tools.ts"), "utf8");

test("every exec and files API feature exists on the surfaces it names", () => {
  const guest = new KrovaClient({ apiKey: "kro_test" }).guest("s", "c") as unknown as Record<string, unknown>;
  const program = buildProgram();
  for (const [name, f] of Object.entries(file.features)) {
    for (const path of f.sdk) {
      let target: unknown = guest;
      for (const part of path.split(".")) target = (target as Record<string, unknown> | undefined)?.[part];
      assert.equal(typeof target, "function", `${name}: guest.${path}`);
    }
    if (f.cli === null) assert.ok(f.cliReason, `${name} says why it has no command`);
    else {
      let cmd: Command | undefined = program;
      for (const word of f.cli.split(" ")) cmd = cmd?.commands.find((c) => c.name() === word);
      assert.ok(cmd?.options.some((o) => o.long === "--api"), `${name}: krova ${f.cli} --api`);
    }
    if (f.mcp === null) assert.ok(f.mcpReason, `${name} says why it has no tool`);
    else assert.ok(mcpSource.includes(`name: "${f.mcp}"`), `${name}: ${f.mcp}`);
  }
});
