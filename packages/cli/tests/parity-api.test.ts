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

test("every public text about the API says it is live and what it needs", () => {
  for (const name of ["sdk", "cli", "mcp", "ai-sdk"]) {
    for (const file of ["README.md", "CHANGELOG.md"]) {
      const text = readFileSync(join(root, name, file), "utf8");
      // The entry about the exec and files API (not necessarily the newest one once
      // later entries are added above it).
      const part =
        file === "CHANGELOG.md"
          ? (text.split("\n## ").find((section) => section.includes("exec and files API is available")) ?? "")
          : text;
      assert.match(part, /The exec and files API is available on krova\.cloud/, `${name}/${file}`);
      assert.match(part, /Run commands and access files/, `${name}/${file}`);
      assert.doesNotMatch(part, /not generally available yet/, `${name}/${file}`);
    }
  }
  const server = readFileSync(join(root, "mcp", "server.json"), "utf8");
  assert.match(server, /The API is live/);
  assert.match(server, /Run commands and access files/);
  assert.doesNotMatch(server, /not generally available yet/);
  const exec = buildProgram().commands.find((c) => c.name() === "exec");
  const api = exec!.options.find((o) => o.long === "--api")!.description;
  assert.match(api, /Run commands and access files/);
  assert.doesNotMatch(api, /not generally available yet/);
});

test("the SSH module does not say there is no exec API", () => {
  assert.doesNotMatch(readFileSync(join(root, "sdk", "src", "ssh.ts"), "utf8"), /no exec or files API/);
});
