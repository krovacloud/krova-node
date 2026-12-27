import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, it } from "node:test";

import { TOOLS } from "../src/tools.js";

// The preview create endpoint refuses a fixed list of ports. The list is written out in prose in
// three places (the OpenAPI description, the MCP create_preview description and the n8n Preview
// Create port description) and went stale (2825 was added to the server and mirrored later, then
// 2826), so the three are compared with each other and with the expected list here.

const EXPECTED = [22, 2019, 2822, 2823, 2824, 2825, 2826];
const packages = join(import.meta.dirname, "..", "..");

/** The ports named in the sentence "Ports 22, 2019 and 2826 are refused". */
function refusedPorts(text: string, source: string): number[] {
  const match = /ports ((?:\d+, )*\d+ and \d+) are refused/i.exec(text);
  assert.ok(match, `${source} has a "ports ... are refused" sentence`);
  return match[1]!.split(/, | and /).map(Number);
}

describe("preview create refused ports", () => {
  const openapi = JSON.parse(readFileSync(join(packages, "sdk", "openapi.json"), "utf8")) as {
    paths: Record<string, { post?: { description?: string } }>;
  };
  const sdkText = openapi.paths["/spaces/{spaceId}/cubes/{cubeId}/previews"]?.post?.description ?? "";
  const mcpText = TOOLS.find((t) => t.name === "create_preview")?.description ?? "";
  const n8nSource = readFileSync(join(packages, "n8n-node", "nodes", "Krova", "resources.ts"), "utf8");
  const n8nText = /name: 'previewPort'[\s\S]*?description:\s*'([^']*)'/.exec(n8nSource)?.[1] ?? "";

  const sources: Array<[string, string]> = [
    ["openapi.json preview create description", sdkText],
    ["MCP create_preview description", mcpText],
    ["n8n Preview Create port description", n8nText],
  ];

  for (const [source, text] of sources) {
    it(`${source} names exactly the refused ports`, () => {
      assert.deepEqual(refusedPorts(text, source), EXPECTED);
    });
  }
});
