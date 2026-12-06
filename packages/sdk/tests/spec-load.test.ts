import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, it } from "node:test";
import { assertRemoteSafeSpec, loadSpecFile, readBakedFile, SpecError, validateSpec } from "../src/spec/index.js";

const root = mkdtempSync(join(tmpdir(), "krova-spec-load-"));
after(() => rmSync(root, { recursive: true, force: true }));

function write(rel: string, text: string): string {
  const path = join(root, rel);
  mkdirSync(join(path, ".."), { recursive: true });
  writeFileSync(path, text);
  return path;
}

describe("loadSpecFile", () => {
  it("reads a YAML file and takes the folder name as the default name", () => {
    const file = write("my-project/krova.yaml", "version: 1\nimage: debian-12\n");
    const { spec } = loadSpecFile(file);
    assert.equal(spec.name, "my-project");
    assert.equal(spec.image, "debian-12");
  });

  it("cleans a folder name into a valid name", () => {
    const file = write("My Project (copy)/krova.yaml", "version: 1\n");
    assert.equal(loadSpecFile(file).spec.name, "My-Project-copy");
  });

  it("an explicit name wins", () => {
    const file = write("folder-a/krova.yaml", "version: 1\nname: chosen\n");
    assert.equal(loadSpecFile(file).spec.name, "chosen");
  });

  it("reads a JSON file", () => {
    const file = write("json-proj/krova.json", '{"version":1,"name":"j"}');
    assert.equal(loadSpecFile(file).spec.name, "j");
  });

  it("fails with a clear message for a missing file, with no stack of internals", () => {
    assert.throws(() => loadSpecFile(join(root, "nope.yaml")), /Cannot read the spec file/);
  });

  it("is strict by default and lenient on request", () => {
    const file = write("strict/krova.yaml", "version: 1\nimag: x\n");
    assert.throws(() => loadSpecFile(file), SpecError);
    const { warnings } = loadSpecFile(file, { lenient: true });
    assert.equal(warnings.length, 1);
  });

  it("makes file and secret paths absolute, from the file that names them", () => {
    const file = write(
      "paths/krova.yaml",
      "version: 1\nfiles:\n  - {path: /a, from: data/a.txt, phase: setup}\nsecrets:\n  T: {from: 'file:keys/t'}\n  U: {from: ENVNAME}\n",
    );
    const { spec } = loadSpecFile(file);
    assert.equal(spec.files[0]?.from, join(root, "paths", "data/a.txt"));
    assert.equal(spec.secrets.find((s) => s.name === "T")?.from, `file:${join(root, "paths", "keys/t")}`);
    assert.equal(spec.secrets.find((s) => s.name === "U")?.from, "ENVNAME");
  });
});

describe("extends", () => {
  it("merges maps per key, the later file wins, and lists and commands replace", () => {
    write("ext1/base.yaml", "version: 1\nresources: {vcpu: 2, ramGb: 8}\nenv: {A: base, B: base}\nsetup: [a, b]\nlabels: {team: x}\nports: [1, 2]\n");
    const file = write(
      "ext1/krova.yaml",
      "version: 1\nname: child\nextends: ./base.yaml\nresources: {vcpu: 4}\nenv: {B: child, C: child}\nsetup: only-this\nports: [3]\n",
    );
    const { spec } = loadSpecFile(file);
    assert.deepEqual(spec.resources, { vcpu: 4, ramGb: 8, diskGb: 20 });
    assert.deepEqual(spec.env, { A: "base", B: "child", C: "child" });
    assert.equal(spec.setup, "only-this");
    assert.deepEqual(spec.labels, { team: "x" });
    assert.deepEqual(spec.ports, [{ port: 3 }]);
  });

  it("replaces a command map as a whole", () => {
    write("ext2/base.yaml", "version: 1\ncreate: {a: one, b: two}\n");
    const file = write("ext2/krova.yaml", "version: 1\nname: c\nextends: base.yaml\ncreate: {c: three}\n");
    assert.deepEqual(loadSpecFile(file).spec.create, { c: "three" });
  });

  it("keeps x- keys, the later file's value winning", () => {
    write("ext3/base.yaml", "version: 1\nx-a-b: 1\nx-a-c: 1\n");
    const file = write("ext3/krova.yaml", "version: 1\nname: c\nextends: base.yaml\nx-a-c: 2\n");
    assert.deepEqual(loadSpecFile(file).spec.extensions, { "x-a-b": 1, "x-a-c": 2 });
  });

  it("follows up to three levels and refuses a fourth", () => {
    write("ext4/l3.yaml", "version: 1\nenv: {L: '3'}\n");
    write("ext4/l2.yaml", "version: 1\nextends: l3.yaml\nenv: {M: '2'}\n");
    write("ext4/l1.yaml", "version: 1\nextends: l2.yaml\nenv: {N: '1'}\n");
    const ok = write("ext4/krova.yaml", "version: 1\nname: top\nextends: l1.yaml\n");
    assert.deepEqual(loadSpecFile(ok).spec.env, { L: "3", M: "2", N: "1" });
    write("ext4/l4.yaml", "version: 1\n");
    write("ext4/l3b.yaml", "version: 1\nextends: l4.yaml\n");
    write("ext4/l2b.yaml", "version: 1\nextends: l3b.yaml\n");
    write("ext4/l1b.yaml", "version: 1\nextends: l2b.yaml\n");
    const deep = write("ext4/deep.yaml", "version: 1\nname: deep\nextends: l1b.yaml\n");
    assert.throws(() => loadSpecFile(deep), /extends is nested more than 3 levels/);
  });

  it("refuses a cycle", () => {
    write("ext5/a.yaml", "version: 1\nname: a\nextends: b.yaml\n");
    write("ext5/b.yaml", "version: 1\nextends: a.yaml\n");
    assert.throws(() => loadSpecFile(join(root, "ext5/a.yaml")), /cycle/);
  });

  it("refuses a URL", () => {
    const file = write("ext6/krova.yaml", "version: 1\nname: u\nextends: https://example.test/base.yaml\n");
    assert.throws(() => loadSpecFile(file), /extends takes a local path, not a URL/);
  });

  it("refuses a missing base file, naming it", () => {
    const file = write("ext7/krova.yaml", "version: 1\nname: u\nextends: gone.yaml\n");
    assert.throws(() => loadSpecFile(file), /gone\.yaml/);
  });

  it("resolves a file path in a base relative to the base", () => {
    write("ext8/sub/base.yaml", "version: 1\nfiles:\n  - {path: /a, from: f.txt, phase: setup}\n");
    const file = write("ext8/krova.yaml", "version: 1\nname: p\nextends: sub/base.yaml\n");
    assert.equal(loadSpecFile(file).spec.files[0]?.from, join(root, "ext8", "sub", "f.txt"));
  });

  it("does not let __proto__ in a base reach Object.prototype", () => {
    write("ext9/base.yaml", '{"version":1,"env":{"__proto__":"x"},"labels":{}}');
    const file = write("ext9/krova.yaml", "version: 1\nname: p\nextends: base.yaml\n");
    loadSpecFile(file);
    assert.equal(({} as Record<string, unknown>).x, undefined);
    assert.equal(Object.getPrototypeOf({}), Object.prototype);
  });
});

describe("readBakedFile", () => {
  it("reads the bytes of a file named by from", () => {
    const f = write("bytes/a.txt", "hello\n");
    assert.equal(Buffer.from(readBakedFile({ path: "/a", from: f, mode: "0644", phase: "setup" })).toString(), "hello\n");
  });
  it("refuses a file over 1 MB and a missing one, without a stack of internals", () => {
    const big = write("bytes/big.bin", "x".repeat(1_048_577));
    assert.throws(() => readBakedFile({ path: "/a", from: big, mode: "0644", phase: "setup" }), /over the 1 MB limit/);
    assert.throws(() => readBakedFile({ path: "/a", from: join(root, "bytes/none"), mode: "0644", phase: "setup" }), /Cannot read/);
  });
});

describe("assertRemoteSafeSpec (a spec that arrives from a model, such as over MCP)", () => {
  const refuse = (spec: unknown, what: RegExp) =>
    assert.throws(
      () => assertRemoteSafeSpec(spec),
      (err: unknown) => err instanceof SpecError && what.test(err.message),
    );
  it("refuses extends, from files, file secrets and sync, which read this machine", () => {
    refuse({ version: 1, extends: "/etc/passwd" }, /extends reads a file on this machine/);
    refuse({ version: 1, files: [{ path: "/a", from: "/etc/passwd" }] }, /from reads a file on this machine/);
    refuse({ version: 1, secrets: { T: { from: "file:/home/u/.ssh/id_ed25519" } } }, /file: reads a file on this machine/);
    refuse({ version: 1, sync: { from: "/", to: "x" } }, /sync copies a folder from this machine/);
  });
  it("accepts a spec made only of literals and secret names", () => {
    assertRemoteSafeSpec({ version: 1, name: "a", env: { A: "1" }, secrets: ["T"], files: [{ path: "/a", content: "x" }] });
    validateSpec({ version: 1, name: "a" });
  });
});
