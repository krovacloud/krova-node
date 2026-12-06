import assert from "node:assert/strict";
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";

import { sshSyncTransport } from "../src/lib/sync-transport.js";

// macOS's bsdtar turns a file's extended attributes (nearly every file a Mac user downloaded has
// com.apple.provenance) into an extra `._<name>` entry, and the tar on the Cube unpacks it as a
// real file. `COPYFILE_DISABLE=1` is the documented way to stop that when creating an archive;
// `--no-mac-metadata` is documented for extract mode only (tar(1) on macOS). These tests run the
// transport with stand-in `rsync`, `tar` and `ssh` programs, so no sshd is needed.

const dirs: string[] = [];
after(() => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
});

function fakeProgram(dir: string, name: string, body: string): string {
  const file = join(dir, name);
  writeFileSync(file, `#!/bin/sh\n${body}\n`);
  chmodSync(file, 0o755);
  return file;
}

test("push by tar creates the archive with COPYFILE_DISABLE=1, whatever the user's environment says", { skip: process.platform === "win32" }, async () => {
  const dir = mkdtempSync(join(tmpdir(), "krova-tar-env-"));
  dirs.push(dir);
  const seen = join(dir, "tar-env.txt");
  const tar = fakeProgram(dir, "fake-tar", `printf '%s|%s\\n' "$COPYFILE_DISABLE" "$*" > '${seen}'; cat >/dev/null`);
  const ssh = fakeProgram(dir, "fake-ssh", "cat >/dev/null");
  const rsync = fakeProgram(dir, "fake-rsync", "exit 23"); // an rsync that cannot do the job, like openrsync
  const target = { info: { host: "127.0.0.1", port: 22, user: "u", hostKeys: [] }, knownHosts: "" };

  const before = process.env.COPYFILE_DISABLE;
  process.env.COPYFILE_DISABLE = "0";
  try {
    await sshSyncTransport(target, { tar, ssh, rsync }).push("/remote", dir, ["a.txt"]);
  } finally {
    if (before === undefined) delete process.env.COPYFILE_DISABLE;
    else process.env.COPYFILE_DISABLE = before;
  }
  const [value, args] = readFileSync(seen, "utf8").trim().split("|");
  assert.equal(value, "1");
  assert.match(args ?? "", /^-c -f - -C .* -T -$/);
});
