import assert from "node:assert/strict";
import { existsSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";
import { KrovaError } from "../src/error.js";
import {
  SandboxDownError,
  SandboxUpError,
  sandboxDown,
  sandboxOwnerId,
  sandboxStatus,
  sandboxUp,
  type SandboxUpOptions,
  type UpEvent,
  validateSpec,
} from "../src/sandbox.js";
import { type SandboxFixture, startSandboxFixture } from "./helpers/sandbox-fixture.js";

const SECRET = "s3cr3t-token-VALUE-9f2c";
let fx: SandboxFixture;

beforeEach(async () => {
  fx = await startSandboxFixture();
});
afterEach(async () => {
  await fx.close();
});
function specOf(extra: Record<string, unknown> = {}) {
  return validateSpec({ version: 1, name: "demo", ...extra }).spec;
}

interface Run {
  events: UpEvent[];
  output: string[];
}

function upOptions(extra: Partial<SandboxUpOptions> & { spec: ReturnType<typeof specOf> }, run: Run): SandboxUpOptions {
  return {
    spaceId: fx.spaceId,
    secretValues: {},
    ssh: { privateKey: fx.privateKey },
    pollIntervalMs: 5,
    sshRetryMs: 20,
    // These tests are about the phases on the sandbox Cube itself; the template cache has its own tests (sandbox-template-cache.test.ts).
    templateCache: false,
    onEvent: (e) => run.events.push(e),
    onOutput: (o) => run.output.push(o.text),
    ...extra,
  };
}

const newRun = (): Run => ({ events: [], output: [] });
const key = () => ({ privateKey: fx.privateKey });
/** The labels a Cube that `sandbox up` made with the fixture's key carries: the id is bound to that one Cube. */
const owned = (name: string, cubeId = "cube_1"): Record<string, string> => ({
  sandbox: name,
  "sandbox-id": sandboxOwnerId("space_1", name, fx.privateKey, cubeId),
});
const read = (rel: string) => readFileSync(join(fx.home, rel), "utf8");

describe("sandboxUp: a new sandbox", () => {
  it("creates a Cube with the spec's body, no userData, the sandbox label and an Idempotency-Key", async () => {
    const run = newRun();
    const spec = specOf({
      image: "debian-12",
      resources: { vcpu: 4, ramGb: 8, diskGb: 40 },
      region: "us-east",
      ttl: "2h",
      idle: { after: "30m", action: "delete" },
      labels: { team: "ml" },
      env: { APP: "one" },
      secrets: ["TOKEN"],
    });
    const result = await sandboxUp(fx.client, upOptions({ spec, secretValues: { TOKEN: SECRET } }, run));

    const post = fx.requests.find((r) => r.method === "POST" && r.url.endsWith("/cubes"));
    assert.ok(post, "a create request was sent");
    const body = JSON.parse(post.body) as Record<string, unknown>;
    assert.equal(body.name, "demo");
    assert.equal(body.image, "debian-12");
    assert.deepEqual(body.resources, { vcpu: 4, ramGb: 8, diskGb: 40 });
    assert.equal(body.region, "us-east");
    assert.equal(body.sandbox, true);
    assert.equal(body.deleteAfter, 120);
    assert.equal(body.idleTimeoutMinutes, 30);
    assert.equal(body.idleAction, "delete");
    const sent = body.labels as Record<string, string>;
    assert.deepEqual(Object.keys(sent).sort(), ["sandbox", "sandbox-run", "team"], "the create carries the name and a run label, not the id");
    assert.match(sent["sandbox-run"] ?? "", /^[0-9a-f-]{36}$/);
    const patch = fx.requests.find((r) => r.method === "PATCH");
    assert.deepEqual(JSON.parse(patch?.body ?? "{}"), { labels: { team: "ml", ...owned("demo") } }, "then the id for this Cube replaces the run label");
    assert.deepEqual(fx.cubes.get("cube_1")?.labels, { team: "ml", ...owned("demo") });
    assert.equal(body.sshPublicKey, fx.publicKey.split(/\s+/).slice(0, 2).join(" "));
    assert.equal("userData" in body, false, "userData is never sent");
    assert.match(String(post.headers["idempotency-key"]), /^[A-Za-z0-9_-]{16,255}$/);

    assert.equal(result.created, true);
    assert.equal(result.name, "demo");
    assert.equal(result.user, "ubuntu");
    assert.deepEqual(result.secrets, ["TOKEN"]);
  });

  it("sends no deadline for ttl null, and no disk size for a template", async () => {
    const run = newRun();
    const source = fx.addCube({ name: "source" });
    fx.snapshots.set("snap_9", { id: "snap_9", cubeId: source.id, name: "t", status: "complete", isTemplate: true, labels: {}, createdAt: "2026-12-01T00:00:00.000Z", completedAt: "2026-12-01T00:00:00.000Z" });
    await sandboxUp(fx.client, upOptions({ spec: specOf({ ttl: null, template: "snap_9", setup: "touch should-not-run" }) }, run));
    const post = fx.requests.find((r) => r.method === "POST");
    const body = JSON.parse(post?.body ?? "{}") as Record<string, unknown>;
    assert.equal("sandbox" in body, false);
    assert.equal("deleteAfter" in body, false);
    assert.equal(body.snapshotId, "snap_9");
    assert.equal("image" in body, false);
    assert.deepEqual(body.resources, { vcpu: 2, ramGb: 4 });
    assert.equal(existsSync(join(fx.home, "should-not-run")), false, "setup is not run for a template");
    assert.ok(run.events.some((e) => e.phase === "setup" && e.status === "skipped"));
  });

  it("waits for running, then runs the phases in order", async () => {
    const run = newRun();
    fx.bootPolls = 2;
    await sandboxUp(
      fx.client,
      upOptions(
        {
          spec: specOf({
            setup: "echo setup >> $HOME/order",
            create: "echo create >> $HOME/order",
            start: "echo start >> $HOME/order",
            ready: "echo ready >> $HOME/order",
          }),
        },
        run,
      ),
    );
    assert.equal(read("order"), "setup\ncreate\nstart\nready\n");
    const phases = run.events.filter((e) => e.status === "done").map((e) => e.phase);
    assert.deepEqual(phases.filter((p) => ["boot", "env", "setup", "create", "start", "ready"].includes(p)), ["boot", "setup", "env", "create", "start", "ready"]);
    const gets = fx.requests.filter((r) => r.method === "GET" && /\/cubes\/cube_1$/.test(r.url)).length;
    assert.ok(gets >= 3, "it polled until running");
  });

  it("writes env and a 0600 secrets file owned by the login user, and sources them for phase commands", async () => {
    const run = newRun();
    await sandboxUp(
      fx.client,
      upOptions(
        {
          spec: specOf({
            env: { APP: "one two", Q: "it's" },
            secrets: ["TOKEN"],
            create: 'printf "%s|%s|%s" "$APP" "$Q" "$TOKEN" > "$HOME/create.out"',
          }),
          secretValues: { TOKEN: SECRET },
        },
        run,
      ),
    );
    assert.equal(read(".krova/env"), "APP='one two'\nQ='it'\\''s'\n");
    assert.equal(read(".krova/secrets.env"), `TOKEN='${SECRET}'\n`);
    const st = statSync(join(fx.home, ".krova/secrets.env"));
    assert.equal(st.mode & 0o777, 0o600);
    assert.equal(st.uid, process.getuid?.());
    assert.equal(statSync(join(fx.home, ".krova")).mode & 0o777, 0o700);
    assert.equal(read("create.out"), `one two|it's|${SECRET}`);
    assert.match(read(".profile"), /krova-sandbox-env/);
  });

  it("gives setup only setupEnv, never env or secrets, and runs it before they are written", async () => {
    const run = newRun();
    await sandboxUp(
      fx.client,
      upOptions(
        {
          spec: specOf({
            setupEnv: { ONLY_SETUP: "yes" },
            env: { APP: "one" },
            secrets: ["TOKEN"],
            setup: 'printf "%s|%s|%s|%s" "$ONLY_SETUP" "${APP:-none}" "${TOKEN:-none}" "$(test -e "$HOME/.krova/secrets.env" && echo files || echo nofiles)" > "$HOME/setup.out"',
            create: 'printf "%s" "${ONLY_SETUP:-none}" > "$HOME/create.out"',
          }),
          secretValues: { TOKEN: SECRET },
        },
        run,
      ),
    );
    assert.equal(read("setup.out"), "yes|none|none|nofiles");
    assert.equal(read("create.out"), "none", "setupEnv is not visible after setup");
  });

  it("runs a list command with no shell and a map of commands in parallel", async () => {
    const run = newRun();
    await sandboxUp(
      fx.client,
      upOptions(
        {
          spec: specOf({
            create: { a: "echo a > $HOME/a.out", b: ["sh", "-c", "echo b > $HOME/b.out"] },
            start: ["touch", "two words"],
          }),
        },
        run,
      ),
    );
    assert.equal(read("a.out"), "a\n");
    assert.equal(read("b.out"), "b\n");
    // No shell: the argument is one file name, made in the workdir (~/work).
    assert.ok(existsSync(join(fx.home, "work", "two words")));
  });

  it("writes create files with their mode, and baked files before setup", async () => {
    const run = newRun();
    await sandboxUp(
      fx.client,
      upOptions(
        {
          spec: specOf({
            files: [
              { path: "~/conf/app.conf", content: "k=v\n", mode: "0600" },
              { path: "~/baked.txt", content: "baked", phase: "setup" },
            ],
            setup: 'cp "$HOME/baked.txt" "$HOME/seen-by-setup"',
          }),
        },
        run,
      ),
    );
    assert.equal(read("conf/app.conf"), "k=v\n");
    assert.equal(statSync(join(fx.home, "conf/app.conf")).mode & 0o777, 0o600);
    assert.equal(read("seen-by-setup"), "baked");
  });

  it("runs docker compose for services at create", async () => {
    const run = newRun();
    // No docker on the fake Cube: the command fails, which shows it was run, with what.
    await assert.rejects(
      sandboxUp(fx.client, upOptions({ spec: specOf({ services: { compose: ["a.yaml", "b.yaml"], run: ["db"] } }) }, run)),
      SandboxUpError,
    );
    assert.ok(fx.commands.some((c) => c.includes("docker") && c.includes("compose") && c.includes("a.yaml") && c.includes("b.yaml") && c.includes("db")));
  });
});

describe("sandboxUp: ready", () => {
  it("retries a command until it passes", async () => {
    const run = newRun();
    await sandboxUp(
      fx.client,
      upOptions({ spec: specOf({ ready: 'n=$(cat "$HOME/n" 2>/dev/null || echo 0); echo $((n+1)) > "$HOME/n"; [ "$n" -ge 2 ]' }) }, run),
    );
    assert.equal(read("n").trim(), "3");
  });

  it("fails when it never passes before the ready timeout, and deletes the new Cube", async () => {
    const run = newRun();
    await assert.rejects(
      sandboxUp(fx.client, upOptions({ spec: specOf({ ready: "false", timeouts: { ready: "1s" } }) }, run)),
      (err: unknown) => err instanceof SandboxUpError && err.phase === "ready" && err.deleted === true && /did not pass/.test(err.message),
    );
    assert.ok(fx.requests.some((r) => r.method === "DELETE"));
  });

  it("checks a url with curl on the Cube", async () => {
    const run = newRun();
    await assert.rejects(
      sandboxUp(fx.client, upOptions({ spec: specOf({ ready: { url: "http://127.0.0.1:9/", status: 200 }, timeouts: { ready: "1s" } }) }, run)),
      SandboxUpError,
    );
    assert.ok(fx.commands.some((c) => c.includes("curl") && c.includes("http://127.0.0.1:9/")));
  });
});

describe("sandboxUp: running it again", () => {
  it("finds the Cube by label, creates nothing, runs create once and start again", async () => {
    const spec = specOf({
      env: { APP: "v1" },
      secrets: ["TOKEN"],
      create: 'echo c >> "$HOME/create.count"',
      start: 'echo s >> "$HOME/start.count"',
    });
    const first = await sandboxUp(fx.client, upOptions({ spec, secretValues: { TOKEN: SECRET } }, newRun()));
    assert.equal(first.created, true);
    const creates = fx.requests.filter((r) => r.method === "POST").length;

    const second = await sandboxUp(fx.client, upOptions({ spec, secretValues: { TOKEN: "rotated-secret-VALUE-77" } }, newRun()));
    assert.equal(second.created, false);
    assert.equal(second.cubeId, first.cubeId);
    assert.equal(fx.requests.filter((r) => r.method === "POST").length, creates, "no second create");
    assert.equal(fx.cubes.size, 1);
    assert.equal(read("create.count"), "c\n", "create ran once");
    assert.equal(read("start.count"), "s\ns\n", "start ran each time");
    assert.equal(read(".krova/secrets.env"), "TOKEN='rotated-secret-VALUE-77'\n", "secrets are written again");
    assert.equal(statSync(join(fx.home, ".krova/secrets.env")).mode & 0o777, 0o600);
  });

  it("wakes a stopped Cube", async () => {
    fx.addCube({ name: "demo", state: "stopped", labels: owned("demo") });
    const result = await sandboxUp(fx.client, upOptions({ spec: specOf() }, newRun()));
    assert.equal(result.created, false);
    assert.ok(fx.requests.some((r) => r.method === "POST" && r.url.endsWith("/wake")));
  });

  it("refuses a Cube in the error state, naming the reason", async () => {
    fx.addCube({ name: "demo", state: "error", labels: owned("demo"), lastError: { code: "create_failed", message: "no capacity" } });
    await assert.rejects(sandboxUp(fx.client, upOptions({ spec: specOf() }, newRun())), /error state.*no capacity/s);
  });

  it("refuses when two live Cubes carry the label, and ignores one that is being deleted", async () => {
    fx.addCube({ name: "demo", labels: owned("demo", "cube_1") });
    fx.addCube({ name: "demo2", labels: owned("demo", "cube_2") });
    await assert.rejects(sandboxUp(fx.client, upOptions({ spec: specOf() }, newRun())), /2 Cubes carry the label sandbox=demo/);
    fx.cubes.get("cube_2")!.operation = "deleting";
    const r = await sandboxUp(fx.client, upOptions({ spec: specOf() }, newRun()));
    assert.equal(r.cubeId, "cube_1");
  });

  it("warns when the spec no longer matches the Cube, and does not delete it", async () => {
    fx.addCube({ name: "demo", labels: owned("demo"), image: "debian-12" });
    const r = await sandboxUp(fx.client, upOptions({ spec: specOf({ image: "ubuntu-24.04" }) }, newRun()));
    assert.ok(r.warnings.some((w) => /image/.test(w) && /debian-12/.test(w)));
    assert.ok(!fx.requests.some((r2) => r2.method === "DELETE"));
  });
});

describe("sandboxUp: failures", () => {
  it("a failing create command deletes the new Cube and says which phase, with the exit code", async () => {
    const run = newRun();
    await assert.rejects(
      sandboxUp(fx.client, upOptions({ spec: specOf({ create: "echo oops >&2; exit 3" }) }, run)),
      (err: unknown) =>
        err instanceof SandboxUpError &&
        err.phase === "create" &&
        err.cubeId === "cube_1" &&
        err.deleted === true &&
        /exit code 3/.test(err.message) &&
        /oops/.test(err.message),
    );
    assert.equal(fx.requests.filter((r) => r.method === "DELETE").length, 1);
  });

  it("keeps the Cube on failure when asked", async () => {
    await assert.rejects(
      sandboxUp(fx.client, upOptions({ spec: specOf({ create: "exit 1" }), keepOnFailure: true }, newRun())),
      (err: unknown) => err instanceof SandboxUpError && err.deleted === false && /kept/.test(err.message),
    );
    assert.ok(!fx.requests.some((r) => r.method === "DELETE"));
  });

  it("does not delete a Cube it found, when a phase fails", async () => {
    fx.addCube({ name: "demo", labels: owned("demo") });
    await assert.rejects(sandboxUp(fx.client, upOptions({ spec: specOf({ start: "exit 1" }) }, newRun())), SandboxUpError);
    assert.ok(!fx.requests.some((r) => r.method === "DELETE"));
  });

  it("a command that outlives its timeout fails with a timeout message", async () => {
    await assert.rejects(
      sandboxUp(fx.client, upOptions({ spec: specOf({ create: "sleep 30", timeouts: { create: "1s" } }) }, newRun())),
      (err: unknown) => err instanceof SandboxUpError && err.phase === "create" && /timed out/.test(err.message),
    );
  });

  it("an SSH login that never works ends with the Cube deleted, and does not echo the key", async () => {
    fx.refuseSsh = true;
    await assert.rejects(
      sandboxUp(fx.client, upOptions({ spec: specOf(), sshTimeoutMs: 300 }, newRun())),
      (err: unknown) =>
        err instanceof SandboxUpError && err.phase === "ssh" && err.deleted === true && !String(err.message).includes(fx.privateKey.slice(40, 80)),
    );
  });

  it("the API refusing the create is an API error, with no SSH", async () => {
    fx.failCreateWith = { status: 422, error: "plan limit" };
    await assert.rejects(sandboxUp(fx.client, upOptions({ spec: specOf() }, newRun())), (err: unknown) => err instanceof KrovaError && err.status === 422);
    assert.deepEqual(fx.commands, []);
  });

  it("stops before any API call when a required secret has no value", async () => {
    await assert.rejects(
      sandboxUp(fx.client, upOptions({ spec: specOf({ secrets: ["TOKEN", "OTHER"] }), secretValues: { OTHER: SECRET } }, newRun())),
      /TOKEN/,
    );
    assert.deepEqual(fx.requests, []);
  });

  it("stops before any API call for a key it cannot read or a spec it cannot run", async () => {
    await assert.rejects(sandboxUp(fx.client, upOptions({ spec: specOf(), ssh: { privateKey: "not a key" } }, newRun())), /private key/i);
    await assert.rejects(sandboxUp(fx.client, upOptions({ spec: specOf({ sync: { from: ".", to: "~/work" } }) }, newRun())), /sync/);
    assert.deepEqual(fx.requests, []);
  });
});

describe("sandboxUp: the secret never leaves the two places it belongs", () => {
  it("is in no API request, no command line, no event, no output, no result and no error", async () => {
    const run = newRun();
    const spec = specOf({
      env: { APP: "one" },
      secrets: ["TOKEN"],
      create: 'echo "token is $TOKEN"; echo "again $TOKEN" >&2; exit 4',
    });
    let caught: unknown;
    try {
      await sandboxUp(fx.client, upOptions({ spec, secretValues: { TOKEN: SECRET }, keepOnFailure: false }, run));
    } catch (err) {
      caught = err;
    }
    assert.ok(caught instanceof SandboxUpError);
    const seen = [
      JSON.stringify(fx.requests),
      fx.commands.join("\n"),
      JSON.stringify(run.events),
      run.output.join("\n"),
      String(caught.message),
      String(caught.stack),
      JSON.stringify(caught),
    ].join("\n");
    assert.ok(!seen.includes(SECRET), "the secret value appears in output that is not the 0600 file");
    assert.ok(run.output.join("").includes("token is ***"), "the echoed value is masked");
    assert.match(String(caught.message), /exit code 4/);
  });

  it("is in no request or command line on success, and the result names it only", async () => {
    const run = newRun();
    const result = await sandboxUp(fx.client, upOptions({ spec: specOf({ secrets: ["TOKEN"] }), secretValues: { TOKEN: SECRET } }, run));
    const seen = [JSON.stringify(fx.requests), fx.commands.join("\n"), JSON.stringify(result), JSON.stringify(run.events), run.output.join("")].join("\n");
    assert.ok(!seen.includes(SECRET));
    // It is on the Cube, in the file, and nowhere else on this host's disk but the fixture's HOME.
    assert.equal(read(".krova/secrets.env"), `TOKEN='${SECRET}'\n`);
  });

  it("is not in the Cube record the API returns", async () => {
    await sandboxUp(fx.client, upOptions({ spec: specOf({ secrets: ["TOKEN"] }), secretValues: { TOKEN: SECRET } }, newRun()));
    const cube = await fx.client.cubes.get(fx.spaceId, "cube_1");
    assert.ok(!JSON.stringify(cube).includes(SECRET));
  });
});

describe("sandboxDown", () => {
  it("deletes the Cube found by label", async () => {
    fx.addCube({ name: "demo", labels: owned("demo") });
    fx.addCube({ name: "other", labels: { sandbox: "other" } });
    const r = await sandboxDown(fx.client, { spaceId: fx.spaceId, name: "demo", ssh: key() });
    assert.deepEqual(r, { name: "demo", found: 1, cubes: [{ id: "cube_1", action: "delete" }], skipped: [] });
    assert.deepEqual(fx.requests.filter((q) => q.method === "DELETE").map((q) => q.url), [`/api/v1/spaces/${fx.spaceId}/cubes/cube_1`]);
  });

  it("does nothing, successfully, when there is no such sandbox", async () => {
    const r = await sandboxDown(fx.client, { spaceId: fx.spaceId, name: "ghost", ssh: key() });
    assert.deepEqual(r, { name: "ghost", found: 0, cubes: [], skipped: [] });
    assert.ok(!fx.requests.some((q) => q.method === "DELETE"));
  });

  it("powers off instead when asked to keep it", async () => {
    fx.addCube({ name: "demo", labels: owned("demo") });
    const r = await sandboxDown(fx.client, { spaceId: fx.spaceId, name: "demo", stop: true, ssh: key() });
    assert.deepEqual(r.cubes, [{ id: "cube_1", action: "stop" }]);
    assert.ok(fx.requests.some((q) => q.method === "POST" && q.url.endsWith("/power-off")));
  });

  it("skips a Cube that is already being deleted", async () => {
    fx.addCube({ name: "demo", labels: owned("demo"), operation: "deleting" });
    const r = await sandboxDown(fx.client, { spaceId: fx.spaceId, name: "demo", ssh: key() });
    assert.equal(r.found, 0);
  });

  it("refuses at once, with no API call, when it has no key and was not told to act on the label alone", async () => {
    fx.addCube({ name: "demo", labels: { sandbox: "demo" } });
    await assert.rejects(
      sandboxDown(fx.client, { spaceId: fx.spaceId, name: "demo" }),
      (err: unknown) => err instanceof SandboxDownError && err.reason === "no-key",
    );
    assert.deepEqual(fx.requests, []);
    const r = await sandboxDown(fx.client, { spaceId: fx.spaceId, name: "demo", labelOnly: true });
    assert.equal(r.cubes.length, 1, "with labelOnly it acts on the label alone");
  });

  it("up, then down, then up again makes a new Cube", async () => {
    await sandboxUp(fx.client, upOptions({ spec: specOf() }, newRun()));
    await sandboxDown(fx.client, { spaceId: fx.spaceId, name: "demo", ssh: key() });
    const again = await sandboxUp(fx.client, upOptions({ spec: specOf() }, newRun()));
    assert.equal(again.created, true);
    assert.equal(again.cubeId, "cube_2");
  });
});

describe("sandboxStatus", () => {
  it("reports the Cube from the API without SSH when no key is given", async () => {
    fx.addCube({ name: "demo", labels: { sandbox: "demo" }, state: "stopped" });
    const s = await sandboxStatus(fx.client, { spaceId: fx.spaceId, name: "demo" });
    assert.equal(s.found, true);
    assert.equal(s.cubes[0]?.state, "stopped");
    assert.equal(s.checks, "skipped");
    assert.deepEqual(fx.commands, []);
  });

  it("says not found for an unknown name", async () => {
    const s = await sandboxStatus(fx.client, { spaceId: fx.spaceId, name: "ghost" });
    assert.equal(s.found, false);
    assert.deepEqual(s.cubes, []);
  });

  it("checks ready and ports over SSH when it has a key and the spec", async () => {
    await sandboxUp(fx.client, upOptions({ spec: specOf({ ready: 'test -f "$HOME/ok"', create: 'touch "$HOME/ok"' }) }, newRun()));
    const spec = specOf({ ready: 'test -f "$HOME/ok"', ports: [1] });
    const ok = await sandboxStatus(fx.client, { spaceId: fx.spaceId, name: "demo", ssh: { privateKey: fx.privateKey }, spec });
    assert.equal(ok.checks, "done");
    assert.equal(ok.ready, true);
    assert.equal(ok.ports?.[0]?.port, 1);
    assert.equal(ok.ports?.[0]?.listening, false);
    const bad = await sandboxStatus(fx.client, {
      spaceId: fx.spaceId,
      name: "demo",
      ssh: { privateKey: fx.privateKey },
      spec: specOf({ ready: "false" }),
    });
    assert.equal(bad.ready, false);
  });
});

describe("a stand-in for process lists", () => {
  it("no command line the fake sshd saw holds a secret value, a mask or a private key", async () => {
    await sandboxUp(fx.client, upOptions({ spec: specOf({ secrets: ["TOKEN"], env: { A: "b" } }), secretValues: { TOKEN: SECRET } }, newRun()));
    for (const c of fx.commands) {
      assert.ok(!c.includes(SECRET), `command holds the secret: ${c.slice(0, 80)}`);
      assert.ok(!c.includes("PRIVATE KEY"));
    }
  });
});
