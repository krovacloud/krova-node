import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { z } from "zod";

import { loadConfig } from "../src/config.js";
import { TOOLS } from "../src/tools.js";

// Registry-wide rules that hold for every tool today, so a new tool that breaks one fails here
// instead of reaching an MCP client with the wrong hint. The per-tool tests cover each tool's own
// behavior; these cover what no single-tool test would notice.

describe("tool registry invariants", () => {
  it("names are unique, snake_case and not empty", () => {
    const names = TOOLS.map((t) => t.name);
    assert.equal(new Set(names).size, names.length, "duplicate tool name");
    for (const name of names) assert.match(name, /^[a-z][a-z0-9]*(_[a-z0-9]+)*$/, name);
  });

  it("every tool has a title and a description", () => {
    for (const t of TOOLS) {
      assert.ok(t.title.trim().length > 0, `${t.name} has a title`);
      assert.ok(t.description.trim().length >= 20, `${t.name} has a real description`);
    }
  });

  it("every tool sets readOnlyHint and destructiveHint as booleans", () => {
    for (const t of TOOLS) {
      assert.equal(typeof t.annotations.readOnlyHint, "boolean", `${t.name} readOnlyHint`);
      assert.equal(typeof t.annotations.destructiveHint, "boolean", `${t.name} destructiveHint`);
    }
  });

  it("no tool is both read-only and destructive, and a read-only tool is never marked non-idempotent", () => {
    for (const t of TOOLS) {
      const a = t.annotations;
      assert.ok(!(a.readOnlyHint && a.destructiveHint), `${t.name} is read-only and destructive`);
      if (a.readOnlyHint) assert.notEqual(a.idempotentHint, false, `${t.name} is read-only but not idempotent`);
    }
  });

  it("every list_* and get_* tool is read-only, so a client can auto-approve it", () => {
    for (const t of TOOLS.filter((x) => /^(list|get)_/.test(x.name))) {
      assert.equal(t.annotations.readOnlyHint, true, t.name);
    }
  });

  it("every delete_* tool is destructive and not read-only", () => {
    const deletes = TOOLS.filter((t) => t.name.startsWith("delete_"));
    assert.ok(deletes.length > 0);
    for (const t of deletes) {
      assert.equal(t.annotations.destructiveHint, true, t.name);
      assert.equal(t.annotations.readOnlyHint, false, t.name);
    }
  });

  it("every tool that reaches the Krova API says so with openWorldHint, except sandbox_validate", () => {
    // sandbox_validate checks a spec file locally and makes no request.
    for (const t of TOOLS) {
      assert.equal(t.annotations.openWorldHint, t.name === "sandbox_validate" ? false : true, t.name);
    }
  });

  it("every input schema is a record of zod types", () => {
    for (const t of TOOLS) {
      for (const [key, schema] of Object.entries(t.inputSchema)) {
        assert.ok(schema instanceof z.ZodType, `${t.name}.${key} is a zod type`);
      }
    }
  });

  it("every tool that takes a spaceId accepts it as optional, so KROVA_SPACE_ID can supply it", () => {
    for (const t of TOOLS.filter((x) => "spaceId" in x.inputSchema)) {
      const field = t.inputSchema.spaceId as z.ZodType;
      assert.equal(field.safeParse(undefined).success, true, `${t.name} spaceId is optional`);
    }
  });
});

describe("loadConfig edge cases", () => {
  const base = { KROVA_API_KEY: "kro_x" };

  it("requires KROVA_API_KEY, and a blank one counts as missing", () => {
    assert.throws(() => loadConfig({}), /KROVA_API_KEY is required/);
    assert.throws(() => loadConfig({ KROVA_API_KEY: "   " }), /KROVA_API_KEY is required/);
  });

  it("trims the key and the optional settings, and turns blanks into undefined", () => {
    const c = loadConfig({
      KROVA_API_KEY: "  kro_x  ",
      KROVA_BASE_URL: "  ",
      KROVA_SPACE_ID: " space_1 ",
      KROVA_SSH_KEY_FILE: "",
      KROVA_SYNC_ROOT: "  /work  ",
    });
    assert.equal(c.apiKey, "kro_x");
    assert.equal(c.baseUrl, undefined);
    assert.equal(c.defaultSpaceId, "space_1");
    assert.equal(c.sshKeyFile, undefined);
    assert.equal(c.syncRoot, "/work");
  });

  it("KROVA_SANDBOX_SECRET_ENV rejects KROVA_ names, bad characters and a leading digit", () => {
    for (const bad of ["KROVA_API_KEY", "KROVA_X", "1ABC", "A-B", "A B"]) {
      assert.throws(() => loadConfig({ ...base, KROVA_SANDBOX_SECRET_ENV: bad }), /not allowed/, bad);
    }
    assert.throws(() => loadConfig({ ...base, KROVA_SANDBOX_SECRET_ENV: "OK,KROVA_X" }), /not allowed/);
  });

  it("KROVA_SANDBOX_SECRET_ENV drops empty entries, and leaves the key out when none remain", () => {
    assert.deepEqual(loadConfig({ ...base, KROVA_SANDBOX_SECRET_ENV: "A, ,B,," }).sandboxSecretEnv, ["A", "B"]);
    assert.equal("sandboxSecretEnv" in loadConfig({ ...base, KROVA_SANDBOX_SECRET_ENV: " , " }), false);
    assert.equal("sandboxSecretEnv" in loadConfig(base), false);
  });
});
