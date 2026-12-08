import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, it } from "node:test";
import { parseSpecText, SCHEMA_URL, SPEC_SCHEMA_V1, validateSpec } from "../src/spec/index.js";

const repo = join(import.meta.dirname, "..", "..", "..");

/** Every ```yaml block of a markdown file that starts a krova.yaml (it has a `version: 1` line). */
function specBlocks(file: string): string[] {
  const text = readFileSync(join(repo, file), "utf8");
  return [...text.matchAll(/```yaml\n([\s\S]*?)```/g)].map((m) => m[1] as string).filter((b) => /^version: 1$/m.test(b));
}

describe("the sample specs in the docs are valid specs", () => {
  for (const file of ["skills/krova/SKILL.md", "packages/sdk/README.md", "packages/cli/README.md"]) {
    it(`${file}`, () => {
      const blocks = specBlocks(file);
      assert.ok(blocks.length > 0, `${file} has no sample krova.yaml`);
      for (const block of blocks) validateSpec(parseSpecText(block));
    });
  }
});

describe("the schema file", () => {
  const schema = SPEC_SCHEMA_V1 as { $id: string; properties: Record<string, unknown> };
  it("is the one published at the schema URL, and the shipped file is the same bytes", () => {
    assert.equal(schema.$id, SCHEMA_URL);
    assert.equal(SCHEMA_URL, "https://krova.cloud/schemas/krova-spec/v1.json");
    const onDisk = JSON.parse(readFileSync(join(repo, "packages/sdk/spec/krova-spec-v1.json"), "utf8"));
    assert.deepEqual(onDisk, schema);
  });
  it("lists every key of the design, and the six reserved keys as false", () => {
    for (const key of [
      "version", "$schema", "name", "image", "template", "extends", "resources", "region", "ttl", "idle", "labels",
      "workdir", "env", "setupEnv", "secrets", "files", "setup", "create", "start", "ready", "test", "timeouts",
      "services", "ports", "sync",
    ]) {
      assert.ok(key in schema.properties, `${key} is in the schema`);
    }
    for (const key of ["user", "network", "source", "volumes", "gpu", "dockerfile"]) {
      assert.equal(schema.properties[key], false, `${key} is reserved`);
    }
  });
  it("allows no unknown key at any structural level", () => {
    const walk = (node: unknown, path: string): void => {
      if (typeof node !== "object" || node === null) return;
      const n = node as Record<string, unknown>;
      if (n.type === "object" && n.properties && !("propertyNames" in n)) {
        assert.equal(n.additionalProperties, false, `${path} must refuse unknown keys`);
      }
      for (const [k, v] of Object.entries(n)) walk(v, `${path}/${k}`);
    };
    walk(schema, "#");
  });
});
