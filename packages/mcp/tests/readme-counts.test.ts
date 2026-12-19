import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, it } from "node:test";

import { SSH_KEY_TOOL_NAMES, SYNC_TOOL_NAME } from "../src/cube-tools.js";
import { SANDBOX_SSH_TOOL_NAMES } from "../src/sandbox-tools.js";
import { TOOLS } from "../src/tools.js";

// The README states how many tools the server has and how many each setting hides. These numbers
// went stale once ("those eight tools" after a ninth needed the SSH key), so they are checked here.

const readme = readFileSync(join(import.meta.dirname, "..", "README.md"), "utf8");
const WORDS: Record<number, string> = { 8: "eight", 9: "nine", 10: "ten", 20: "twenty", 25: "twenty-five", 26: "twenty-six", 30: "thirty" };
const isSshGated = (name: string) => SSH_KEY_TOOL_NAMES.has(name) || SANDBOX_SSH_TOOL_NAMES.has(name);

describe("README tool counts", () => {
  it("the tool count line matches the registry", () => {
    const withoutKey = TOOLS.filter((t) => !isSshGated(t.name)).length;
    const withoutSyncRoot = TOOLS.filter((t) => t.name !== SYNC_TOOL_NAME).length;
    assert.ok(
      readme.includes(
        `All ${TOOLS.length} tools (${withoutKey} when \`KROVA_SSH_KEY_FILE\` is not set, ${withoutSyncRoot} when it is set but \`KROVA_SYNC_ROOT\` is not`,
      ),
    );
  });

  it("the KROVA_SSH_KEY_FILE row names every tool it hides, and counts them", () => {
    const row = readme.split("\n").find((line) => line.startsWith("| `KROVA_SSH_KEY_FILE`"));
    assert.ok(row, "the KROVA_SSH_KEY_FILE row exists");
    const gated = TOOLS.filter((t) => isSshGated(t.name)).map((t) => t.name);
    for (const name of gated) assert.ok(row.includes(`\`${name}\``), `${name} is named`);
    assert.ok(row.includes(`those ${WORDS[gated.length]} tools`), `says "those ${WORDS[gated.length]} tools"`);
  });

  it("the read-only and destructive counts and lists match the annotations", () => {
    const readOnly = TOOLS.filter((t) => t.annotations.readOnlyHint).map((t) => t.name);
    const destructive = TOOLS.filter((t) => t.annotations.destructiveHint).map((t) => t.name);
    const paragraph = readme.split("\n").find((line) => line.startsWith("Every tool advertises MCP **annotations**"));
    assert.ok(paragraph, "the annotations paragraph exists");
    assert.ok(paragraph.includes(`the **${WORDS[readOnly.length]}** read tools`));
    assert.ok(paragraph.includes(`the **${WORDS[destructive.length]}** destructive tools`));
    const listed = (from: string, to: string) =>
      [...paragraph.slice(paragraph.indexOf(from), paragraph.indexOf(to)).matchAll(/`([a-z_]+)`/g)].map((m) => m[1]);
    assert.deepEqual(listed("the **", "are marked read-only").sort(), [...readOnly].sort());
    assert.deepEqual(listed("while the **", "are marked **destructive**").sort(), [...destructive].sort());
  });
});
