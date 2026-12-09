import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";

import { writeKnownHosts } from "../src/lib/ssh.js";
import { type OpenSsh, startOpenSsh } from "./helpers/openssh.js";

// A real sshd: the pin writeKnownHosts produces must be one the system ssh
// accepts, or every later Cube connection fails closed for the wrong reason.

let sshd: OpenSsh | undefined;
let configHome: string;
let previousXdg: string | undefined;

before(async () => {
  sshd = await startOpenSsh();
  configHome = mkdtempSync(join(tmpdir(), "krova-cli-pin-e2e-"));
  previousXdg = process.env.XDG_CONFIG_HOME;
  process.env.XDG_CONFIG_HOME = configHome;
});

after(async () => {
  await sshd?.close();
  if (previousXdg === undefined) delete process.env.XDG_CONFIG_HOME;
  else process.env.XDG_CONFIG_HOME = previousXdg;
  rmSync(configHome, { recursive: true, force: true });
});

test("a normal host key is pinned and the real ssh connects with it", async (t) => {
  if (!sshd) return t.skip("no sshd binary on this machine");

  const path = writeKnownHosts({
    host: sshd.host,
    port: sshd.port,
    user: sshd.username,
    hostKeys: sshd.hostKeys,
  });
  assert.equal(readFileSync(path, "utf8").trim().split("\n").length, 1);

  const r = spawnSync(
    "ssh",
    [
      "-o",
      `UserKnownHostsFile=${path}`,
      "-o",
      "StrictHostKeyChecking=yes",
      "-o",
      "BatchMode=yes",
      "-o",
      "ConnectTimeout=10",
      "-i",
      sshd.identityFile,
      "-p",
      String(sshd.port),
      "--",
      `${sshd.username}@${sshd.host}`,
      "true",
    ],
    { encoding: "utf8" }
  );
  assert.equal(r.status, 0, r.stderr);
});
