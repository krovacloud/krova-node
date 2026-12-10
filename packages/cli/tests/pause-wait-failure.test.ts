import assert from "node:assert/strict";
import { after, before, test } from "node:test";

import { waitForCubeState } from "../src/lib/wait.js";
import { cube, json, type MockApi, runCli, startMockApi } from "./helpers/mock-api.js";

// `cubes pause --wait` and `cubes resume --wait` must stop with an error when the action did not
// happen, instead of polling out the whole timeout. The API claims the Cube before it answers
// (a pause answers `stopping` with operation `pausing`, a resume `booting` with `resuming`), so a
// Cube that is back where it started after that has refused the action: a failed pause returns to
// `running` (or ends `stopped` when it keeps failing), a refused resume goes back to `paused`.

type Look = { state: string; operation: string | null };
const PAUSING: Look = { state: "stopping", operation: "pausing" };
const RESUMING: Look = { state: "booting", operation: "resuming" };
const at = (state: string): Look => ({ state, operation: null });

let api: MockApi;
/** What the POST to /pause or /resume answers with. */
let actionAnswer: Look;
/** What each GET of the Cube answers with, in turn; the last one repeats. */
let looks: Look[];
let gets = 0;

before(async () => {
  api = await startMockApi();
  api.on((req, res) => {
    const url = new URL(req.url ?? "", "http://x");
    if (req.method === "GET" && url.pathname === "/api/v1/spaces/space_1/cubes") {
      return json(res, 200, { cubes: [cube("cube_1", "web")], pagination: { page: 1, limit: 100, total: 1, totalPages: 1 } });
    }
    if (req.method === "GET" && url.pathname === "/api/v1/spaces/space_1/cubes/cube_1") {
      const look = looks[Math.min(gets, looks.length - 1)] as Look;
      gets += 1;
      return json(res, 200, { cube: cube("cube_1", "web", look) });
    }
    if (req.method === "POST") return json(res, 200, { success: true, cube: cube("cube_1", "web", actionAnswer) });
    json(res, 404, { error: "not found" });
  });
});

after(() => api.close());

const wait = (kind: "pause" | "resume", answer: Look, sequence: Look[]) => {
  actionAnswer = answer;
  looks = sequence;
  gets = 0;
  return runCli(api.baseUrl, ["cubes", kind, "web", "--wait", "--wait-timeout", "60"]);
};

test("pause --wait stops when the Cube goes back to running after the pause began", async () => {
  const run = await wait("pause", PAUSING, [PAUSING, at("running")]);
  assert.equal(run.code, 1, run.stdout);
  assert.match(run.stderr, /the pause did not happen: cube web is running again/);
  assert.ok(gets <= 3, `polled ${gets} times`);
});

test("pause --wait stops when the Cube is already running again at the first look", async () => {
  const run = await wait("pause", PAUSING, [at("running")]);
  assert.equal(run.code, 1, run.stdout);
  assert.match(run.stderr, /the pause did not happen: cube web is running again/);
  assert.equal(gets, 1);
});

test("pause --wait stops when a pause that keeps failing ends the Cube stopped", async () => {
  const run = await wait("pause", PAUSING, [PAUSING, at("stopped")]);
  assert.equal(run.code, 1, run.stdout);
  assert.match(run.stderr, /the pause did not happen: cube web ended stopped/);
});

test("pause --wait succeeds when the pause finishes", async () => {
  const run = await wait("pause", PAUSING, [PAUSING, at("paused")]);
  assert.equal(run.code, 0, run.stderr);
  assert.match(run.stdout, /Cube cube_1 is paused/);
});

test("pause --wait does not take running before the pause began for a failure", async () => {
  // A server that does not report operation: the Cube reads running until the pause starts.
  const run = await wait("pause", at("running"), [at("running"), at("running"), at("paused")]);
  assert.equal(run.code, 0, run.stderr);
  assert.match(run.stdout, /Cube cube_1 is paused/);
});

test("resume --wait stops when a refused resume puts the Cube back to paused", async () => {
  const run = await wait("resume", RESUMING, [RESUMING, at("paused")]);
  assert.equal(run.code, 1, run.stdout);
  assert.match(run.stderr, /the resume did not happen: cube web is paused again/);
});

test("resume --wait still stops at once on stopped, and succeeds on running", async () => {
  const stopped = await wait("resume", RESUMING, [at("stopped")]);
  assert.equal(stopped.code, 1);
  assert.match(stopped.stderr, /"stopped" state, so it will not become running/);
  const ok = await wait("resume", RESUMING, [RESUMING, at("running")]);
  assert.equal(ok.code, 0, ok.stderr);
});

test("waitForCubeState arms the failure states only once the operation was seen", async () => {
  const failure = {
    operation: "pausing",
    states: ["running"],
    message: (state: string) => `back to ${state}`,
  };
  const run = (sequence: Look[], seen?: boolean) => {
    let i = 0;
    return waitForCubeState({
      cubeRef: "web",
      target: "paused",
      timeoutS: 60,
      failure: seen === undefined ? failure : { ...failure, seen },
      get: async () => sequence[Math.min(i++, sequence.length - 1)] as Look,
      sleep: async () => {},
    });
  };
  // Never seen pausing: running is just where the Cube still is.
  assert.equal((await run([at("running"), at("running"), at("paused")])).state, "paused");
  // Seen pausing in a look, then running: the pause failed.
  await assert.rejects(run([PAUSING, at("running")]), /back to running/);
  // Seen pausing in the action's own answer, then running at the first look: the pause failed.
  await assert.rejects(run([at("running")], true), /back to running/);
  // The target wins over a failure state.
  assert.equal((await run([PAUSING, at("paused")])).state, "paused");
});
