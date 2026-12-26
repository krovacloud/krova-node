import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, it } from "node:test";
import { KrovaError } from "../src/error.js";
import { SandboxUpError, sandboxOwnerId, sandboxUp, validateSpec } from "../src/sandbox.js";
import { type SandboxFixture, startSandboxFixture } from "./helpers/sandbox-fixture.js";

let fx: SandboxFixture;

beforeEach(async () => {
  fx = await startSandboxFixture();
});
afterEach(async () => {
  await fx.close();
});

const up = () =>
  sandboxUp(fx.client, {
    spaceId: fx.spaceId,
    spec: validateSpec({ version: 1, name: "demo" }).spec,
    secretValues: {},
    ssh: { privateKey: fx.privateKey },
    pollIntervalMs: 5,
    sshRetryMs: 20,
    // Short, so a wait that would never end fails the test quickly.
    bootTimeoutMs: 1500,
    templateCache: false,
  });
const add = (state: string) =>
  fx.addCube({ name: "demo", state: state as never, labels: { sandbox: "demo", "sandbox-id": sandboxOwnerId("space_1", "demo", fx.privateKey, "cube_1") } });
const posted = (suffix: string) => fx.requests.filter((r) => r.method === "POST" && r.url.endsWith(suffix)).length;
const failure = async (): Promise<SandboxUpError> => {
  const err = await up().then(
    () => assert.fail("sandbox up should have failed"),
    (e: unknown) => e,
  );
  assert.ok(err instanceof SandboxUpError, String(err));
  return err;
};

describe("sandboxUp: a paused sandbox", () => {
  it("resumes it and never cold starts it", async () => {
    add("paused");
    const result = await up();
    assert.equal(result.created, false);
    assert.equal(posted("/resume"), 1);
    assert.equal(posted("/wake"), 0);
  });

  it("waits out a pause that is under way, then resumes", async () => {
    const cube = add("stopping");
    setTimeout(() => (cube.state = "paused" as never), 50);
    await up();
    assert.equal(posted("/resume"), 1);
  });

  for (const [status, code, message] of [
    [503, "host_full", "This Cube's server has no room for it right now."],
    [409, "pool_full", "The Sandbox Pool is full."],
  ] as const) {
    it(`reports a ${code} refusal at once and leaves the Cube alone`, async () => {
      add("paused");
      fx.resumeRefusal = { status, body: { error: message, code } };
      const err = await failure();
      assert.match(err.message, new RegExp(`paused and could not be resumed: .*${code}`));
      assert.equal(err.deleted, false);
      assert.equal(posted("/wake"), 0);
      assert.equal(fx.requests.filter((r) => r.method === "DELETE").length, 0);
    });
  }

  it("stops waiting when the resume ends paused again", async () => {
    add("paused");
    fx.resumeEnds = "paused";
    assert.match((await failure()).message, /resume did not happen.*paused again/);
  });

  it("stops waiting when the memory could not be loaded", async () => {
    add("paused");
    fx.resumeEnds = "stopped";
    assert.match((await failure()).message, /memory could not be loaded.*Run sandbox up again/);
    assert.equal(posted("/wake"), 0);
  });

  // Another caller wins the resume: the loser gets a refusal, sometimes with no code, while the Cube is already on its way.
  for (const [name, status, code, state] of [
    ["is told it is already being resumed", 409, "resume_in_progress", "booting"],
    ["gets a 409 with no code", 409, undefined, "booting"],
    ["finds the pool taken by the winner", 409, "pool_full", "booting"],
    ["finds the Cube already running", 409, undefined, "running"],
  ] as const) {
    it(`waits when another caller resumed and it ${name}`, async () => {
      const cube = add("paused");
      fx.client.cubes.resume = (async () => {
        cube.state = state;
        cube.operation = state === "booting" ? ("resuming" as never) : null;
        setTimeout(() => {
          cube.state = "running";
          cube.operation = null;
        }, 50);
        throw new KrovaError("Cube is no longer paused.", { status, ...(code !== undefined ? { code } : {}) });
      }) as typeof fx.client.cubes.resume;
      await up();
    });
  }
});
