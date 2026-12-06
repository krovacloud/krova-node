import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, it } from "node:test";
import { canonicalJson, specHash, SpecError, validateSpec } from "../src/spec/index.js";

interface HashCase {
  name: string;
  spec: unknown;
  fileContents?: Record<string, string>;
  canonical: string;
  hash: string;
}
interface Vectors {
  hash: {
    cases: HashCase[];
    canonicalJsonCases: { value: unknown; canonical?: string; error?: string }[];
  };
  validation: {
    cases: { name: string; spec: unknown; defaultName?: string; valid: boolean; path?: string }[];
  };
}

const vectors = JSON.parse(readFileSync(join(import.meta.dirname, "..", "spec", "vectors.json"), "utf8")) as Vectors;

describe("canonicalJson", () => {
  for (const c of vectors.hash.canonicalJsonCases) {
    it(c.error ? `refuses ${JSON.stringify(c.value)}` : `writes ${c.canonical}`, () => {
      if (c.error) assert.throws(() => canonicalJson(c.value), /integer/);
      else assert.equal(canonicalJson(c.value), c.canonical);
    });
  }
  it("refuses a value JSON cannot hold", () => {
    assert.throws(() => canonicalJson({ a: undefined }), TypeError);
    assert.throws(() => canonicalJson({ a: Number.NaN }), /integer/);
  });
});

describe("specHash: the shared vectors", () => {
  for (const c of vectors.hash.cases) {
    it(c.name, () => {
      const { spec } = validateSpec(c.spec, { defaultName: "demo" });
      const files = c.fileContents ?? {};
      const hash = specHash(spec, (file) => {
        const text = file.from === undefined ? undefined : files[file.from];
        assert.ok(text !== undefined, `the vector gives no bytes for ${file.from}`);
        return Buffer.from(text, "utf8");
      });
      assert.equal(hash, c.hash);
    });
  }
});

describe("specHash: rules", () => {
  const hashOf = (input: unknown) => specHash(validateSpec(input, { defaultName: "demo" }).spec);

  it("has the form h1- and 32 hex digits, which fits a label value", () => {
    assert.match(hashOf({ version: 1 }), /^h1-[0-9a-f]{32}$/);
  });
  it("changes when a baked input changes", () => {
    const base = hashOf({ version: 1, setup: "a" });
    assert.notEqual(hashOf({ version: 1, setup: "b" }), base);
    assert.notEqual(hashOf({ version: 1, setup: "a", image: "debian-12" }), base);
    assert.notEqual(hashOf({ version: 1, setup: "a", resources: { diskGb: 25 } }), base);
    assert.notEqual(hashOf({ version: 1, setup: "a", setupEnv: { A: "1" } }), base);
    assert.notEqual(hashOf({ version: 1, setup: "a", files: [{ path: "/a", content: "x", phase: "setup" }] }), base);
  });
  it("changes when a baked file's mode or bytes change", () => {
    const f = (content: string, mode?: string) =>
      hashOf({ version: 1, files: [{ path: "/a", content, phase: "setup", ...(mode ? { mode } : {}) }] });
    assert.notEqual(f("x"), f("y"));
    assert.notEqual(f("x"), f("x", "0600"));
    assert.equal(f("x"), f("x", "0644"));
  });
  it("does not change when an unbaked input or an x- key changes", () => {
    const base = hashOf({ version: 1, setup: "a" });
    assert.equal(hashOf({ version: 1, setup: "a", env: { A: "1" }, "x-a-b": 1, ttl: "9h", create: "z" }), base);
    assert.equal(hashOf({ version: 1, setup: "a", files: [{ path: "/a", content: "x" }] }), base);
  });
  it("does not depend on key order in a map", () => {
    assert.equal(
      hashOf({ version: 1, setupEnv: { A: "1", B: "2" }, setup: { x: "1", y: "2" } }),
      hashOf({ setup: { y: "2", x: "1" }, setupEnv: { B: "2", A: "1" }, version: 1 }),
    );
  });
  it("needs the bytes of a baked file that is read from disk", () => {
    const { spec } = validateSpec({ version: 1, files: [{ path: "/a", from: "a.txt", phase: "setup" }] }, { defaultName: "demo" });
    assert.throws(() => specHash(spec), /a\.txt/);
  });
});

describe("validation: the shared vectors", () => {
  for (const c of vectors.validation.cases) {
    it(c.name, () => {
      const opts = c.defaultName ? { defaultName: c.defaultName } : {};
      if (c.valid) {
        validateSpec(c.spec, opts);
        return;
      }
      assert.throws(
        () => validateSpec(c.spec, opts),
        (err: unknown) => err instanceof SpecError && err.issues[0]?.path === c.path,
      );
    });
  }
});
