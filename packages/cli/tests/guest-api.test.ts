import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { join } from "node:path";
import { after, before, beforeEach, describe, test } from "node:test";

import { frame, type GuestStandIn, reply, startGuestStandIn, stream } from "../../sdk/tests/helpers/guest-fixture.js";

// `krova exec --api` and `krova files --api`: the built CLI against a local stand-in for the API.

let stand: GuestStandIn;

before(async () => {
  stand = await startGuestStandIn();
});
after(async () => {
  await stand.close();
});
beforeEach(() => {
  stand.calls.length = 0;
  stand.mintAnswer = undefined;
});

// Settings go in the environment: a flag after `--` would be part of the command.
function run(args: string[]) {
  const child = spawn(process.execPath, [join(import.meta.dirname, "..", "dist", "index.js"), ...args], {
    env: {
      PATH: process.env.PATH ?? "",
      HOME: "/nonexistent-krova-home",
      KROVA_API_KEY: "kro_test",
      KROVA_SPACE_ID: "space_1",
      KROVA_BASE_URL: stand.apiUrl,
    },
  });
  return new Promise<{ code: number | null; stdout: string; stderr: string }>((resolve) => {
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (d) => (stdout += d));
    child.stderr.on("data", (d) => (stderr += d));
    child.on("close", (code) => resolve({ code, stdout, stderr }));
  });
}

describe("--api", () => {
  test("exec streams the output, exits with the command's code and needs no SSH key", async () => {
    stand.on((req, res) =>
      stream(res, [frame.start(req.json().id), frame.stdout("out\n"), frame.stderr("err\n"), frame.exit(7)])
    );
    const r = await run(["exec", "cube_1", "--api", "--cwd", "/srv", "-e", "A=b c", "--", "npm", "test"]);
    assert.equal(r.code, 7, r.stderr);
    assert.equal(r.stdout, "out\n");
    assert.equal(r.stderr, "err\n");
    const body = stand.calls[0]!.json();
    assert.equal(body.command, "npm test");
    assert.equal(body.cwd, "/srv");
    assert.deepEqual(body.env, { A: "b c" });
    assert.equal(body.timeoutMs, 86_400_000);
  });

  test("says clearly that the API is not available, and that SSH still works", async () => {
    stand.mintAnswer = { status: 409, body: { error: "no", code: "exec_unavailable" } };
    const r = await run(["exec", "cube_1", "--api", "--", "true"]);
    assert.equal(r.code, 1);
    assert.match(r.stderr, /not enabled or not available.*SSH still works/);
    assert.doesNotMatch(r.stderr, /try again/i);
  });

  test("files cat writes the exact bytes and files rm removes", async () => {
    stand.on((req, res) => {
      if (req.path === "/files/read") {
        res.writeHead(200);
        res.end("hello");
      } else {
        res.writeHead(204);
        res.end();
      }
    });
    const cat = await run(["files", "cat", "cube_1", "a", "--api"]);
    assert.equal(cat.stdout, "hello", cat.stderr);
    const rm = await run(["files", "rm", "cube_1", "a", "--api", "-y"]);
    assert.equal(rm.code, 0, rm.stderr);
    assert.deepEqual(stand.calls.map((c) => c.path), ["/files/read", "/files/remove"]);
  });

  test("refuses --identity with --api", async () => {
    const r = await run(["files", "ls", "cube_1", "--api", "-i", "key"]);
    assert.equal(r.code, 1);
    assert.match(r.stderr, /--identity is for SSH/);
    assert.equal(stand.calls.length, 0);
  });

  test("lists a directory", async () => {
    stand.on((_req, res) =>
      reply(res, 200, { entries: [{ name: "f.txt", kind: "file", sizeBytes: 1, modifiedAt: "", mode: 420, permissions: "0644" }], truncated: false })
    );
    const r = await run(["files", "ls", "cube_1", "--api"]);
    assert.match(r.stdout, /f\.txt/, r.stderr);
  });

  test("an unknown outcome gets no advice to try again", async () => {
    stand.on((_req, res) => {
      res.writeHead(502);
      res.end();
    });
    const r = await run(["files", "rm", "cube_1", "a", "--api", "-y"]);
    assert.equal(r.code, 1);
    assert.equal(r.stderr, "Error: The outcome is unknown: the operation may have run.\n");
  });
});
