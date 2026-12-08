import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { type KrovaShell, krovaTools } from "../src/index.js";

// The AI SDK half of packages/cli/parity-ssh.json: every tool it names exists, and every tool
// krovaTools returns is listed there.
const file = JSON.parse(
  readFileSync(join(import.meta.dirname, "..", "..", "cli", "parity-ssh.json"), "utf8"),
) as { features: Record<string, { aiSdk: string | { skip: string } }> };

const tools = Object.keys(krovaTools({ shell: {} as KrovaShell }));

test("every AI SDK tool in parity-ssh.json exists", () => {
  for (const [feature, f] of Object.entries(file.features)) {
    if (typeof f.aiSdk === "string") assert.ok(tools.includes(f.aiSdk), `${feature}: ${f.aiSdk}`);
  }
});

test("every tool krovaTools returns is listed in parity-ssh.json", () => {
  const listed = new Set(
    Object.values(file.features).flatMap((f) => (typeof f.aiSdk === "string" ? [f.aiSdk] : [])),
  );
  for (const name of tools) assert.ok(listed.has(name), `${name} is not in parity-ssh.json`);
});
