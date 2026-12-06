import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync, chmodSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { after, before, test } from "node:test";
import { type CubeShell, connectSsh } from "../src/ssh.js";
import { type OpenSsh, startOpenSsh } from "./helpers/openssh.js";

// The same sync, against a real OpenSSH sshd and a real login shell instead of the in-process
// server. Skipped when this machine has no sshd binary.

let sshd: OpenSsh | undefined;
let shell: CubeShell | undefined;
const dirs: string[] = [];

before(async () => {
  sshd = await startOpenSsh();
  if (!sshd) return;
  shell = await connectSsh({
    host: sshd.host,
    port: sshd.port,
    username: sshd.username,
    privateKey: sshd.privateKey,
    hostKeys: sshd.hostKeys,
  });
});
after(async () => {
  await shell?.close();
  await sshd?.close();
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
});

function tmp(): string {
  const d = mkdtempSync(join(tmpdir(), "krova-sync-ossh-"));
  dirs.push(d);
  return d;
}

function put(root: string, files: Record<string, string>): void {
  for (const [name, text] of Object.entries(files)) {
    mkdirSync(dirname(join(root, name)), { recursive: true });
    writeFileSync(join(root, name), text);
  }
}

test("openssh: push, a no-op second push, a one-file change, delete and pull", async (t) => {
  if (!shell) return t.skip("no sshd binary on this machine");
  const local = tmp();
  const dest = join(tmp(), "app");
  put(local, { "a.txt": "A", "src/b.txt": "B", "bin/run.sh": "#!/bin/sh\n", "odd name/it's.txt": "q" });
  chmodSync(join(local, "bin/run.sh"), 0o755);

  const first = await shell.files.sync(local, dest);
  assert.equal(first.transferred.length, 4);
  assert.equal(statSync(join(dest, "bin/run.sh")).mode & 0o777, 0o755);
  assert.equal(readFileSync(join(dest, "odd name/it's.txt"), "utf8"), "q");

  const second = await shell.files.sync(local, dest);
  assert.deepEqual(second.transferred, [], "a second sync sends nothing");
  assert.equal(second.unchanged, 4);

  writeFileSync(join(local, "a.txt"), "A2");
  const third = await shell.files.sync(local, dest);
  assert.deepEqual(third.transferred, ["a.txt"]);

  put(dest, { "stray.txt": "s", "node_modules/x/y.js": "n" });
  const del = await shell.files.sync(local, dest, { delete: true });
  assert.deepEqual(del.deleted, ["stray.txt"]);
  assert.equal(existsSync(join(dest, "node_modules/x/y.js")), true);

  put(dest, { "out/result.xml": "<ok/>", "out/log/run.txt": "log" });
  const pulled = await shell.files.sync(local, dest, { pull: ["out"] });
  assert.deepEqual(pulled.transferred, ["out/log/run.txt", "out/result.xml"]);
  assert.equal(readFileSync(join(local, "out/result.xml"), "utf8"), "<ok/>");
});
