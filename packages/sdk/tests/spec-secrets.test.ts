import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, it } from "node:test";
import { maskSecrets, renderEnvFile, resolveSecrets, SecretsError } from "../src/spec/index.js";

const dir = mkdtempSync(join(tmpdir(), "krova-secrets-"));
after(() => rmSync(dir, { recursive: true, force: true }));

const decl = (name: string, from = name, required = true) => ({ name, from, required });

describe("resolveSecrets", () => {
  it("reads a value from the environment by name", () => {
    const r = resolveSecrets([decl("TOKEN"), decl("DB", "MY_DB_URL")], { env: { TOKEN: "t0ken-value", MY_DB_URL: "postgres://x" } });
    assert.deepEqual({ ...r.values }, { TOKEN: "t0ken-value", DB: "postgres://x" });
    assert.deepEqual(r.missing, []);
  });

  it("reads a value from a file and drops one trailing newline", () => {
    const f = join(dir, "tok");
    writeFileSync(f, "from-a-file\n");
    const r = resolveSecrets([decl("T", `file:${f}`)], { env: {} });
    assert.equal(r.values.T, "from-a-file");
  });

  it("keeps other whitespace, and an empty file is a missing value", () => {
    const f = join(dir, "ws");
    writeFileSync(f, "  keep  \n\n");
    assert.equal(resolveSecrets([decl("T", `file:${f}`)], { env: {} }).values.T, "  keep  \n");
    const e = join(dir, "empty");
    writeFileSync(e, "");
    assert.throws(() => resolveSecrets([decl("T", `file:${e}`)], { env: {} }), SecretsError);
  });

  it("fails with every missing required name, and never prints a value", () => {
    assert.throws(
      () => resolveSecrets([decl("A"), decl("B", "OTHER"), decl("C", "C", false)], { env: { A: "", C: undefined } }),
      (err: unknown) =>
        err instanceof SecretsError &&
        /A \(environment variable A\)/.test(err.message) &&
        /B \(environment variable OTHER\)/.test(err.message) &&
        err.missing.join() === "A,B" &&
        !/\bC \(/.test(err.message),
    );
  });

  it("skips an optional secret that is not set, and lists it", () => {
    const r = resolveSecrets([decl("OPT", "OPT", false), decl("T")], { env: { T: "tt-value" } });
    assert.deepEqual({ ...r.values }, { T: "tt-value" });
    assert.deepEqual(r.skipped, ["OPT"]);
  });

  it("names a file that cannot be read, not its content", () => {
    assert.throws(() => resolveSecrets([decl("T", `file:${join(dir, "missing")}`)], { env: {} }), /file .*missing/);
  });

  it("refuses a file over the limit by its size before reading it, and still takes one trailing newline", () => {
    const big = join(dir, "too-big");
    writeFileSync(big, "x".repeat(4098));
    assert.throws(() => resolveSecrets([decl("T", `file:${big}`)], { env: {} }), /4096 bytes/);
    const exact = join(dir, "exact");
    writeFileSync(exact, `${"y".repeat(4096)}\n`);
    assert.equal(resolveSecrets([decl("T", `file:${exact}`)], { env: {} }).values.T, "y".repeat(4096));
  });

  it("refuses a value with a NUL byte, and one over 4 KB, naming the secret and not the value", () => {
    assert.throws(
      () => resolveSecrets([decl("T")], { env: { T: "a\0b-secret" } }),
      (e: unknown) => e instanceof SecretsError && /T/.test(e.message) && !/a.b-secret/.test(e.message),
    );
    assert.throws(() => resolveSecrets([decl("T")], { env: { T: "x".repeat(4097) } }), /4096 bytes/);
    const many = Array.from({ length: 9 }, (_, i) => decl(`S${i}`));
    const env = Object.fromEntries(many.map((d) => [d.name, "y".repeat(4000)]));
    assert.throws(() => resolveSecrets(many, { env }), /32 KB in total/);
  });

  it("with allowedEnv, reads only those names, and never a KROVA_ one", () => {
    const env = { OK: "fine-value", KROVA_API_KEY: "kro_secret", OTHER: "nope-nope" };
    const r = resolveSecrets([decl("OK")], { env, allowedEnv: new Set(["OK"]) });
    assert.equal(r.values.OK, "fine-value");
    assert.throws(() => resolveSecrets([decl("OTHER")], { env, allowedEnv: new Set(["OK"]) }), /not allowed/);
    assert.throws(() => resolveSecrets([decl("K", "KROVA_API_KEY")], { env, allowedEnv: new Set(["KROVA_API_KEY"]) }), /not allowed/);
    assert.throws(() => resolveSecrets([decl("K", "KROVA_API_KEY")], { env }), /not allowed/);
  });

  it("with allowFiles false, refuses file: sources", () => {
    assert.throws(() => resolveSecrets([decl("T", "file:/etc/passwd")], { env: {}, allowFiles: false }), /files are not allowed/);
  });

  it("an error message never holds a value, even when the value is the env var's name", () => {
    try {
      resolveSecrets([decl("T", "KROVA_OOPS")], { env: { KROVA_OOPS: "super-secret-1234" } });
      assert.fail("should have thrown");
    } catch (err) {
      assert.ok(!String((err as Error).message).includes("super-secret-1234"));
    }
  });
});

describe("renderEnvFile", () => {
  it("writes NAME='value' lines, sorted, quoted so a shell reads them back exactly", () => {
    const text = renderEnvFile({ B: "it's", A: "plain", C: "multi\nline $HOME `x`" });
    assert.equal(text, "A='plain'\nB='it'\\''s'\nC='multi\nline $HOME `x`'\n");
  });
  it("is empty for no variables", () => {
    assert.equal(renderEnvFile({}), "");
  });
  it("refuses a bad name and a NUL byte", () => {
    assert.throws(() => renderEnvFile({ "a-b": "x" }), /Invalid environment variable name/);
    assert.throws(() => renderEnvFile({ A: "a\0" }), /NUL/);
  });
});

describe("maskSecrets", () => {
  it("replaces every occurrence of a value, longest first", () => {
    const mask = maskSecrets(["abcd1234", "abcd12"]);
    assert.equal(mask("x abcd1234 y abcd12 z abcd1234"), "x *** y *** z ***");
  });
  it("masks every value it is given, so short ones are refused earlier, at resolve time", () => {
    const mask = maskSecrets(["ab", "sekret"]);
    assert.equal(mask("ab sekret ab"), "*** *** ***");
  });
  it("masks a value that is shell-quoted in the text", () => {
    const mask = maskSecrets(["it's-secret"]);
    assert.equal(mask("export T='it'\\''s-secret'"), "export T='***'");
  });
  it("passes text through when there is nothing to mask", () => {
    assert.equal(maskSecrets([])("plain"), "plain");
  });
});
