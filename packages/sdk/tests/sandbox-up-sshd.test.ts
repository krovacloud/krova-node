import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { after, before, describe, it } from "node:test";
import { sandboxDown, sandboxUp, validateSpec } from "../src/sandbox.js";
import { type RealSshd, startRealSshd } from "./helpers/real-sshd.js";
import { type SandboxFixture, startSandboxFixture } from "./helpers/sandbox-fixture.js";

// The same flow as sandbox-up.test.ts, against a real OpenSSH sshd and its real login shell, so
// what the fake server could hide (EOF on stdin, exit statuses, quoting by a real shell, what
// `ps` shows) is checked. It needs an `sshd` binary and `ps`; without them the tests skip.
const SECRET = "real-sshd-secret-VALUE-5d1e";

let sshd: RealSshd | undefined;
let fx: SandboxFixture | undefined;
let hasPs = true;

before(async () => {
  sshd = await startRealSshd();
  if (!sshd) return;
  fx = await startSandboxFixture({ sshd });
  try {
    execFileSync("ps", ["-eo", "args"], { stdio: "ignore" });
  } catch {
    hasPs = false;
  }
});
after(async () => {
  await fx?.close();
  await sshd?.close();
});

const spec = (extra: Record<string, unknown> = {}) => validateSpec({ version: 1, name: "real", ...extra }).spec;

describe("sandbox up against a real sshd", { skip: process.platform === "win32" }, () => {
  it("writes the secret at mode 0600 owned by the login user, and keeps it out of the process list", async (t) => {
    if (!sshd || !fx) return t.skip("no sshd binary on this machine");
    if (!hasPs) return t.skip("no ps on this machine");
    const seen: string[] = [];
    let polling = true;
    const poll = (async () => {
      while (polling) {
        seen.push(execFileSync("ps", ["-eo", "args"], { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 }));
        await new Promise((r) => setTimeout(r, 100));
      }
    })();
    try {
      const result = await sandboxUp(fx.client, {
        spaceId: fx.spaceId,
        spec: spec({
          env: { APP: "one" },
          secrets: ["TOKEN"],
          create: 'printf %s "$TOKEN" | wc -c > "$HOME/token.len"',
          // Long enough for the polling above to look at the Cube's process list.
          start: "sleep 3",
          ready: 'test "$(cat "$HOME/token.len")" -gt 10',
        }),
        secretValues: { TOKEN: SECRET },
        ssh: { privateKey: fx.privateKey },
        pollIntervalMs: 20,
        sshRetryMs: 50,
      });
      assert.equal(result.created, true);
    } finally {
      polling = false;
      await poll;
    }
    const file = join(sshd.home, ".krova", "secrets.env");
    assert.equal(readFileSync(file, "utf8"), `TOKEN='${SECRET}'\n`);
    const st = statSync(file);
    assert.equal(st.mode & 0o777, 0o600);
    assert.equal(st.uid, process.getuid?.());
    assert.equal(readFileSync(join(sshd.home, ".krova", "env"), "utf8"), "APP='one'\n");
    assert.ok(seen.length > 5, "the process list was sampled while the sandbox came up");
    for (const snapshot of seen) assert.ok(!snapshot.includes(SECRET), "the secret appeared in a process list");
    for (const r of fx.requests) assert.ok(!`${r.url}${r.body}`.includes(SECRET));
  });

  it("running it again finds the Cube, and down deletes it", async (t) => {
    if (!sshd || !fx) return t.skip("no sshd binary on this machine");
    const options = { spaceId: fx.spaceId, spec: spec({ start: 'echo s >> "$HOME/start.count"' }), secretValues: {}, ssh: { privateKey: fx.privateKey }, pollIntervalMs: 20, sshRetryMs: 50 };
    const again = await sandboxUp(fx.client, options);
    assert.equal(again.created, false);
    assert.equal(fx.cubes.size, 1);
    assert.equal(readFileSync(join(sshd.home, "start.count"), "utf8"), "s\n");
    const down = await sandboxDown(fx.client, { spaceId: fx.spaceId, name: "real", ssh: { privateKey: fx.privateKey } });
    assert.equal(down.found, 1);
  });
});
