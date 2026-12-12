import assert from "node:assert/strict";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";

import type { KrovaClient } from "@krovacloud/sdk";

import { KEY_FILE_ENV, KEY_PASSPHRASE_ENV, loadIdentity } from "../src/lib/cube-shell.js";
import { resolveCube } from "../src/lib/resolve.js";

// resolveCube and loadIdentity had no direct tests. Their behavior is read from the source.

function fakeClient(cubes: { id: string; name: string }[]): { client: KrovaClient; spaces: string[] } {
  const spaces: string[] = [];
  const client = {
    cubes: {
      listAll: async (spaceId: string) => {
        spaces.push(spaceId);
        return cubes;
      },
    },
  } as unknown as KrovaClient;
  return { client, spaces };
}

test("resolveCube: an exact ID wins and is returned as given", async () => {
  const { client, spaces } = fakeClient([{ id: "cube_1", name: "web" }, { id: "cube_2", name: "db" }]);
  assert.equal(await resolveCube(client, "space_9", "cube_2"), "cube_2");
  assert.deepEqual(spaces, ["space_9"], "lists the Cubes of the Space it was given");
});

test("resolveCube: an ID beats a Cube that happens to be named like another Cube's ID", async () => {
  const { client } = fakeClient([{ id: "cube_1", name: "cube_2" }, { id: "cube_2", name: "other" }]);
  assert.equal(await resolveCube(client, "s", "cube_2"), "cube_2");
});

test("resolveCube: one exact name resolves to its ID", async () => {
  const { client } = fakeClient([{ id: "cube_1", name: "web" }, { id: "cube_2", name: "db" }]);
  assert.equal(await resolveCube(client, "s", "db"), "cube_2");
});

test("resolveCube: a name is matched exactly, with case and no prefix matching", async () => {
  const { client } = fakeClient([{ id: "cube_1", name: "web" }, { id: "cube_2", name: "web-2" }]);
  assert.equal(await resolveCube(client, "s", "web"), "cube_1");
  await assert.rejects(resolveCube(client, "s", "WEB"), /no cube named or with ID "WEB"/);
  await assert.rejects(resolveCube(client, "s", "we"), /no cube named or with ID "we"/);
});

test("resolveCube: an unknown reference names itself and points at `krova cubes list`", async () => {
  const { client } = fakeClient([{ id: "cube_1", name: "web" }]);
  await assert.rejects(resolveCube(client, "s", "nope"), /no cube named or with ID "nope" in this space \(see `krova cubes list`\)/);
});

test("resolveCube: a duplicate name is ambiguous and lists every matching ID", async () => {
  const { client } = fakeClient([
    { id: "cube_1", name: "web" },
    { id: "cube_2", name: "web" },
    { id: "cube_3", name: "db" },
  ]);
  await assert.rejects(resolveCube(client, "s", "web"), (err: unknown) => {
    assert.ok(err instanceof Error);
    assert.match(err.message, /cube name "web" is ambiguous: it matches 2 cubes \(cube_1, cube_2\)/);
    assert.match(err.message, /use the cube ID instead/);
    return true;
  });
});

test("resolveCube: an empty Space resolves nothing", async () => {
  const { client } = fakeClient([]);
  await assert.rejects(resolveCube(client, "s", "web"), /no cube named or with ID/);
});

// --- loadIdentity ------------------------------------------------------------

let dir: string;
before(() => {
  dir = mkdtempSync(join(tmpdir(), "krova-cli-identity-"));
});
after(() => {
  rmSync(dir, { recursive: true, force: true });
});

function keyFile(name: string, content: string | Buffer, mode: number): string {
  const file = join(dir, name);
  writeFileSync(file, content);
  chmodSync(file, mode);
  return file;
}

test("loadIdentity: no --identity and no env says how to set one", () => {
  assert.throws(() => loadIdentity(undefined, {}), new RegExp(`no SSH key: pass --identity <file>, or set ${KEY_FILE_ENV}`));
  assert.throws(() => loadIdentity("   ", { [KEY_FILE_ENV]: "  " }), /no SSH key/);
});

test("loadIdentity: reads the key from --identity, and the flag beats the environment", () => {
  const flag = keyFile("flag", "FLAG-KEY", 0o600);
  const env = keyFile("env", "ENV-KEY", 0o600);
  assert.equal(loadIdentity(flag, { [KEY_FILE_ENV]: env }).privateKey.toString(), "FLAG-KEY");
  assert.equal(loadIdentity(undefined, { [KEY_FILE_ENV]: env }).privateKey.toString(), "ENV-KEY");
});

test("loadIdentity: the passphrase comes from the environment and is not trimmed", () => {
  const file = keyFile("pass", "KEY", 0o600);
  assert.equal(loadIdentity(file, { [KEY_PASSPHRASE_ENV]: " p " }).passphrase, " p ");
  const bare = loadIdentity(file, {});
  assert.equal("passphrase" in bare, false, "no passphrase key at all when none is set");
  assert.equal("passphrase" in loadIdentity(file, { [KEY_PASSPHRASE_ENV]: "" }), false, "an empty passphrase counts as none");
});

test("loadIdentity: a missing file reports the path and the error code, not the key", () => {
  const missing = join(dir, "does-not-exist");
  assert.throws(() => loadIdentity(missing, {}), new RegExp(`cannot read the SSH key ${missing.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}: ENOENT`));
});

test("loadIdentity: an empty file, a directory and an oversized file are not private keys", () => {
  assert.throws(() => loadIdentity(keyFile("empty", "", 0o600), {}), /is not a private key file/);
  assert.throws(() => loadIdentity(dir, {}), /is not a private key file/);
  assert.throws(() => loadIdentity(keyFile("big", Buffer.alloc(64 * 1024 + 1, 1), 0o600), {}), /is not a private key file/);
  assert.doesNotThrow(() => loadIdentity(keyFile("max", Buffer.alloc(64 * 1024, 1), 0o600), {}));
});

test("loadIdentity: a key other users can read is refused with the chmod hint", { skip: process.platform === "win32" }, () => {
  for (const mode of [0o644, 0o640, 0o604]) {
    const file = keyFile(`open-${mode.toString(8)}`, "KEY", mode);
    assert.throws(() => loadIdentity(file, {}), /can be read by other users; run chmod 600 on it/, `mode ${mode.toString(8)}`);
  }
  assert.doesNotThrow(() => loadIdentity(keyFile("owner-only", "KEY", 0o400), {}));
});
