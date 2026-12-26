import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { after, before, test } from "node:test";
import { KrovaError } from "../src/error.js";
import { RunJobError, type RunJobClient, runJob } from "../src/ssh.js";
import { type ShellServer, startShellServer } from "./helpers/shell-server.js";

// `runJob` against a fake Krova API and the in-process SSH server in helpers/shell-server.ts
// (which runs every command with a real /bin/sh). Nothing here creates a real Cube.

let server: ShellServer;
const cleanup: string[] = [];

before(async () => {
  server = await startShellServer();
});
after(async () => {
  await server.close();
  for (const d of cleanup) rmSync(d, { recursive: true, force: true });
});

function project(files: Record<string, string>): string {
  const dir = mkdtempSync(join(tmpdir(), "krova-job-"));
  cleanup.push(dir);
  for (const [name, text] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, name)), { recursive: true });
    writeFileSync(join(dir, name), text);
  }
  return dir;
}

let n = 0;
const remoteDir = () => join(server.home, `job-${n++}`, "work");

interface Fake {
  client: RunJobClient;
  created: Record<string, unknown>[];
  deleted: string[];
  gets: number;
}

function fakeApi(
  o: {
    states?: string[];
    deleteFails?: boolean;
    sshHostFirstNull?: boolean;
    allowKey?: boolean;
  } = {},
): Fake {
  const fake: Fake = { created: [], deleted: [], gets: 0 } as unknown as Fake;
  const states = o.states ?? ["pending", "running"];
  let sshCalls = 0;
  fake.client = {
    cubes: {
      async create(_space: string, body: Record<string, unknown>) {
        fake.created.push(body);
        if (o.allowKey !== false) server.allowKey(body.sshPublicKey as string);
        return { id: "cube_job", state: "pending", deleteAt: "2030-01-01T00:00:00Z" } as never;
      },
      async get() {
        const state = states[Math.min(fake.gets++, states.length - 1)] as string;
        return { id: "cube_job", state } as never;
      },
      async delete(_space: string, id: string) {
        if (o.deleteFails) throw new Error("delete refused");
        fake.deleted.push(id);
        return {} as never;
      },
      async ssh() {
        sshCalls++;
        if (o.sshHostFirstNull && sshCalls === 1) {
          return { host: null, port: 0, user: "root", hostKeys: [] } as never;
        }
        return server.address as never;
      },
    },
  };
  return fake;
}

const base = { spaceId: "space_1", image: "ubuntu-24.04", pollIntervalMs: 5 };

test("runJob: creates a sandbox Cube, syncs, runs in the folder, streams output, deletes the Cube", async () => {
  const api = fakeApi();
  const dir = project({ "a.txt": "hello\n" });
  const remotePath = remoteDir();
  let out = "";
  let err = "";
  const res = await runJob(
    api.client,
    { ...base, localDir: dir, remotePath },
    "cat a.txt && echo oops >&2",
    { onStdout: (c) => (out += c), onStderr: (c) => (err += c) },
  );
  assert.equal(res.exitCode, 0);
  assert.equal(out, "hello\n");
  assert.equal(err, "oops\n");
  assert.equal(res.stdout, "hello\n");
  assert.deepEqual(res.sync.transferred, ["a.txt"]);
  assert.equal(res.created, true);
  assert.equal(res.deleted, true);
  assert.deepEqual(api.deleted, ["cube_job"]);
  const body = api.created[0] as Record<string, unknown>;
  assert.equal(body.image, "ubuntu-24.04");
  assert.equal(body.sandbox, true);
  assert.equal(body.deleteAfter, 120);
  assert.deepEqual(body.resources, { vcpu: 1, ramGb: 1, diskGb: 10 });
  assert.match(body.sshPublicKey as string, /^ssh-ed25519 /, "an ephemeral key, not the user's");
  assert.equal(api.gets >= 2, true, "it waited for running");
});

test("runJob: the command's exit code comes back, results are still pulled, and the Cube is still deleted", async () => {
  const api = fakeApi();
  const dir = project({ "a.txt": "x" });
  const remotePath = remoteDir();
  const res = await runJob(
    api.client,
    { ...base, localDir: dir, remotePath },
    "mkdir -p out && echo FAIL > out/report.txt; exit 7",
    { pull: ["out"] },
  );
  assert.equal(res.exitCode, 7);
  assert.equal(readFileSync(join(dir, "out/report.txt"), "utf8"), "FAIL\n");
  assert.deepEqual(res.pulled?.transferred, ["out/report.txt"]);
  assert.deepEqual(api.deleted, ["cube_job"]);
});

test("runJob: a result file that is not there is reported as pullError and does not change the exit code", async () => {
  const api = fakeApi();
  const dir = project({ "a.txt": "x" });
  const res = await runJob(api.client, { ...base, localDir: dir, remotePath: remoteDir() }, "true", {
    pull: ["missing/report.xml"],
  });
  assert.equal(res.exitCode, 0);
  assert.match(res.pullError ?? "", /missing\/report\.xml/);
  assert.equal(res.deleted, true);
});

test("runJob: keep leaves the Cube alone and says when the safety net deletes it", async () => {
  const api = fakeApi();
  const dir = project({ "a.txt": "x" });
  const res = await runJob(api.client, { ...base, localDir: dir, remotePath: remoteDir() }, "true", { keep: true });
  assert.equal(res.kept, true);
  assert.equal(res.deleted, false);
  assert.deepEqual(api.deleted, []);
  assert.equal(res.cubeId, "cube_job");
  assert.equal(res.deleteAt, "2030-01-01T00:00:00Z");
});

test("runJob: an existing Cube is used as it is and never deleted", async () => {
  const api = fakeApi({ states: ["running"] });
  const dir = project({ "a.txt": "x" });
  const res = await runJob(
    api.client,
    { spaceId: "space_1", cubeId: "cube_mine", privateKey: server.privateKey, localDir: dir, remotePath: remoteDir(), pollIntervalMs: 5 },
    "true",
  );
  assert.equal(res.created, false);
  assert.equal(res.cubeId, "cube_mine");
  assert.deepEqual(api.created, []);
  assert.deepEqual(api.deleted, []);
});

test("runJob: a failed sync still deletes the Cube, and the error says which Cube it was", async () => {
  const api = fakeApi();
  await assert.rejects(
    // /proc cannot be written to, so the copy fails on the Cube.
    () => runJob(api.client, { ...base, localDir: project({ "a.txt": "x" }), remotePath: "/proc/krova-no-such" }, "true"),
    (err: unknown) => {
      assert.ok(err instanceof RunJobError);
      assert.equal(err.cubeId, "cube_job");
      assert.equal(err.deleted, true);
      assert.match(err.message, /Could not create/);
      return true;
    },
  );
  assert.deepEqual(api.deleted, ["cube_job"]);
});

test("runJob: a local folder that does not exist is refused before a Cube is made", async () => {
  const api = fakeApi();
  await assert.rejects(
    () => runJob(api.client, { ...base, localDir: join(tmpdir(), "krova-job-no-such-dir"), remotePath: remoteDir() }, "true"),
    /does not exist/,
  );
  assert.deepEqual(api.created, []);
});

test("runJob: aborting during the command stops it, deletes the Cube and rejects with aborted", async () => {
  const api = fakeApi();
  const dir = project({ "a.txt": "x" });
  const ac = new AbortController();
  const started = Date.now();
  const job = runJob(api.client, { ...base, localDir: dir, remotePath: remoteDir() }, "sleep 30", {
    signal: ac.signal,
    onStatus: (m) => {
      if (m.startsWith("running")) setTimeout(() => ac.abort(), 100);
    },
  });
  await assert.rejects(job, (err: unknown) => {
    assert.ok(err instanceof RunJobError);
    assert.equal(err.aborted, true);
    assert.equal(err.deleted, true);
    return true;
  });
  assert.ok(Date.now() - started < 10_000, "it did not wait for sleep 30");
  assert.deepEqual(api.deleted, ["cube_job"]);
});

test("runJob: a Cube that lands in error is deleted and reported", async () => {
  const api = fakeApi({ states: ["pending", "error"] });
  await assert.rejects(
    () => runJob(api.client, { ...base, localDir: project({}), remotePath: remoteDir() }, "true"),
    (err: unknown) => {
      assert.ok(err instanceof RunJobError);
      assert.match(err.message, /error/);
      assert.equal(err.deleted, true);
      return true;
    },
  );
});

test("runJob: waits for the SSH address to appear after the Cube is running", async () => {
  const api = fakeApi({ sshHostFirstNull: true });
  const res = await runJob(api.client, { ...base, localDir: project({ "a": "1" }), remotePath: remoteDir() }, "true");
  assert.equal(res.exitCode, 0);
});

test("runJob: running out of time waiting for the Cube deletes it", async () => {
  const api = fakeApi({ states: ["pending"] });
  await assert.rejects(
    () => runJob(api.client, { ...base, localDir: project({}), remotePath: remoteDir() }, "true", { waitTimeoutMs: 60 }),
    (err: unknown) => {
      assert.ok(err instanceof RunJobError);
      assert.match(err.message, /timed out/i);
      assert.equal(err.deleted, true);
      return true;
    },
  );
});

test("runJob: a delete that fails is reported loudly in the result and the Cube id is there to clean up", async () => {
  const api = fakeApi({ deleteFails: true });
  const res = await runJob(api.client, { ...base, localDir: project({ "a": "1" }), remotePath: remoteDir() }, "true");
  assert.equal(res.exitCode, 0);
  assert.equal(res.deleted, false);
  assert.match(res.deleteError ?? "", /delete refused/);
  assert.equal(res.cubeId, "cube_job");
});

test("runJob: bad input is refused before anything is created", async () => {
  const api = fakeApi();
  const dir = project({});
  await assert.rejects(() => runJob(api.client, { spaceId: "s", localDir: dir }, "true"), /image|snapshotId|cubeId/);
  await assert.rejects(() => runJob(api.client, { spaceId: "s", cubeId: "c", localDir: dir }, "true"), /privateKey/);
  await assert.rejects(() => runJob(api.client, { ...base, localDir: dir, deleteAfterMinutes: 2 }, "true"), /deleteAfterMinutes/);
  await assert.rejects(() => runJob(api.client, { ...base, localDir: dir, vcpu: 0 }, "true"), /vcpu/);
  await assert.rejects(() => runJob(api.client, { ...base, localDir: dir }, ""), /command/i);
  await assert.rejects(() => runJob(api.client, { ...base, localDir: dir, sshPublicKey: "ssh-ed25519 AAAA" }, "true"), /privateKey/);
  assert.deepEqual(api.created, []);
  assert.equal(existsSync(join(dir, "x")), false);
});

test("runJob: resumes a paused Cube it was given", async () => {
  const api = fakeApi({ states: ["paused", "booting", "running"] });
  let resumes = 0;
  api.client.cubes.resume = async () => {
    resumes++;
    return {} as never;
  };
  const res = await runJob(api.client, { spaceId: "space_1", cubeId: "cube_job", privateKey: server.privateKey, localDir: project({ "a.txt": "x" }), remotePath: remoteDir(), pollIntervalMs: 5 }, "true", { waitTimeoutMs: 3000 });
  assert.equal(res.exitCode, 0);
  assert.equal(resumes, 1);
  assert.deepEqual(api.deleted, []);
});

for (const [name, states, text] of [
  ["paused again", ["paused", "booting", "paused"], /resume did not happen.*cube_job is paused again/],
  ["stopped", ["paused", "booting", "stopped"], /memory could not be loaded/],
] as const) {
  test(`runJob: a resume that ends ${name} fails at once`, async () => {
    const api = fakeApi({ states: [...states] });
    api.client.cubes.resume = async () => ({}) as never;
    await assert.rejects(
      runJob(api.client, { spaceId: "space_1", cubeId: "cube_job", privateKey: server.privateKey, localDir: project({ "a.txt": "x" }), remotePath: remoteDir(), pollIntervalMs: 5 }, "true", { waitTimeoutMs: 3000 }),
      (err: RunJobError) => text.test(err.message),
    );
  });
}

const resumeJob = (client: RunJobClient) =>
  runJob(client, { spaceId: "space_1", cubeId: "cube_job", privateKey: server.privateKey, localDir: project({ "a.txt": "x" }), remotePath: remoteDir(), pollIntervalMs: 5 }, "true", { waitTimeoutMs: 3000 });

test("runJob: waits out a pause that is under way, then resumes", async () => {
  const api = fakeApi({ states: ["stopping", "stopping", "paused", "booting", "running"] });
  let resumes = 0;
  api.client.cubes.resume = async () => {
    resumes++;
    return {} as never;
  };
  assert.equal((await resumeJob(api.client)).exitCode, 0);
  assert.equal(resumes, 1);
});

test("runJob: a refused resume fails with the reason and leaves the Cube alone", async () => {
  const api = fakeApi({ states: ["paused"] });
  api.client.cubes.resume = async () => {
    throw new KrovaError("No room.", { status: 503, code: "host_full" });
  };
  await assert.rejects(resumeJob(api.client), (err: RunJobError) => /paused and could not be resumed: No room\. \(host_full\)/.test(err.message));
  assert.deepEqual(api.deleted, []);
});

test("runJob: a client with no resume method fails at once on a paused Cube", async () => {
  const api = fakeApi({ states: ["paused"] });
  await assert.rejects(resumeJob(api.client), (err: RunJobError) => /is paused: resume it first/.test(err.message));
});

test("runJob: waits when another caller resumed and the refusal has no code", async () => {
  const api = fakeApi();
  let state = "paused";
  api.client.cubes.get = async () => ({ id: "cube_job", state, operation: state === "booting" ? "resuming" : null }) as never;
  api.client.cubes.resume = async () => {
    state = "booting";
    setTimeout(() => (state = "running"), 50);
    throw new KrovaError("Cube is no longer paused.", { status: 409 });
  };
  assert.equal((await resumeJob(api.client)).exitCode, 0);
});
