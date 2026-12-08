import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";
import {
  applyDockerfile,
  BUILDER_ID_LABEL,
  BUILDER_LABEL,
  builderOwnerId,
  SPEC_HASH_LABEL,
  SandboxUpError,
  SpecError,
  sandboxDown,
  sandboxPrune,
  sandboxUp,
  type SandboxUpOptions,
  specHash,
  type UpEvent,
  validateSpec,
} from "../src/sandbox.js";
import { type FakeCube, type RecordedRequest, type SandboxFixture, startSandboxFixture } from "./helpers/sandbox-fixture.js";

const SECRET = "s3cr3t-token-VALUE-9f2c";
const DAY = 86_400_000;
let fx: SandboxFixture;

beforeEach(async () => {
  fx = await startSandboxFixture();
});
afterEach(async () => {
  await fx.close();
});

const specOf = (extra: Record<string, unknown> = {}) => validateSpec({ version: 1, name: "demo", setup: 'echo built >> "$HOME/builds"', ...extra }).spec;

function opts(spec: ReturnType<typeof specOf>, extra: Partial<SandboxUpOptions> = {}, events: UpEvent[] = []): SandboxUpOptions {
  return {
    spaceId: fx.spaceId,
    spec,
    secretValues: {},
    ssh: { privateKey: fx.privateKey },
    pollIntervalMs: 5,
    sshRetryMs: 20,
    onEvent: (e) => events.push(e),
    templateCache: { deleteRetryMs: 5, deleteTimeoutMs: 2000 },
    ...extra,
  };
}

const read = (rel: string) => readFileSync(join(fx.home, rel), "utf8");
const buildCount = () => (existsSync(join(fx.home, "builds")) ? read("builds").trim().split("\n").length : 0);
const posts = (): RecordedRequest[] => fx.requests.filter((r) => r.method === "POST" && r.url.endsWith("/cubes"));
const body = (r: RecordedRequest) => JSON.parse(r.body) as Record<string, unknown>;
const builders = (): FakeCube[] => [...fx.cubes.values()].filter((c) => c.labels[BUILDER_LABEL] !== undefined);
const alive = (c: FakeCube) => c.operation !== "deleting";
const indexOf = (method: string, match: RegExp, from = 0) => fx.requests.findIndex((r, i) => i >= from && r.method === method && match.test(r.url));
const hashOf = (spec: ReturnType<typeof specOf>) => specHash(spec);

/** A finished builder and its template, as a run with `key` would leave them. */
function seedTemplate(spec: ReturnType<typeof specOf>, key = fx.privateKey, extra: { createdAt?: string } = {}) {
  const hash = hashOf(spec);
  const builder = fx.addCube({ name: "seeded-builder", state: "stopped", createdAt: extra.createdAt ?? new Date().toISOString() });
  builder.labels = { [BUILDER_LABEL]: hash, [SPEC_HASH_LABEL]: hash, [BUILDER_ID_LABEL]: builderOwnerId(fx.spaceId, hash, key, builder.id) };
  const created = extra.createdAt ?? new Date().toISOString();
  const snap = { id: `seed_${builder.id}`, cubeId: builder.id, name: `template-${hash}`, status: "complete", isTemplate: true, labels: { [SPEC_HASH_LABEL]: hash }, createdAt: created, completedAt: created };
  fx.snapshots.set(snap.id, snap);
  return { builder, snap, hash };
}

describe("template cache: a miss builds a template and forks it", () => {
  it("builds on a builder Cube with the right body, marks the template, keeps the builder and forks the Cube from it", async () => {
    const spec = specOf();
    const events: UpEvent[] = [];
    const result = await sandboxUp(fx.client, opts(spec, {}, events));
    const hash = hashOf(spec);

    assert.equal(result.template?.outcome, "built");
    assert.equal(result.template?.hash, hash);
    assert.equal(buildCount(), 1, "setup ran once, on the builder");
    assert.ok(events.some((e) => e.phase === "setup" && e.status === "skipped" && /template cache/.test(e.detail ?? "")), "the sandbox Cube skipped setup");

    const [builderPost, sandboxPost] = posts();
    assert.ok(builderPost && sandboxPost, "two creates: a builder, then the sandbox");
    const b = body(builderPost);
    assert.equal(b.image, "ubuntu-24.04");
    assert.deepEqual(b.labels, { [BUILDER_LABEL]: hash, [SPEC_HASH_LABEL]: hash });
    assert.equal(b.deleteAfter, 40, "build timeout (setup 10m + 15m) plus 15 minutes");
    assert.equal(b.backupOnDelete, false);
    assert.equal(b.autoSnapshots, false);
    assert.equal("sandbox" in b, false, "no sandbox shortcut: it would not let the deadline be cleared");
    assert.equal("userData" in b, false);
    assert.match(String(builderPost.headers["idempotency-key"]), /^sandbox-builder-/);
    assert.deepEqual(Object.keys(b.resources as object).sort(), ["diskGb", "ramGb", "vcpu"]);

    const s = body(sandboxPost);
    assert.equal(s.snapshotId, [...fx.snapshots.keys()][0]);
    assert.equal("image" in s, false);
    assert.deepEqual(s.resources, { vcpu: 2, ramGb: 4 });

    // The order of the build: lookup, builder, power off, snapshot, template mark with labels, then the deadline is cleared.
    const lookup = indexOf("GET", /\/templates\?label=spec-hash%3Dh1-/);
    const create = indexOf("POST", /\/cubes$/);
    const off = indexOf("POST", /\/power-off$/);
    const snap = indexOf("POST", /\/snapshots$/);
    const mark = indexOf("PATCH", /\/snapshots\/snap_1$/);
    const clear = indexOf("PATCH", /\/cubes\/cube_1$/, mark);
    assert.ok(lookup >= 0 && lookup < create && create < off && off < snap && snap < mark && mark < clear, `order: ${[lookup, create, off, snap, mark, clear].join(" ")}`);
    assert.deepEqual(JSON.parse(fx.requests[mark]?.body ?? "{}"), { isTemplate: true, labels: { [SPEC_HASH_LABEL]: hash } }, "the mark and the label in one PATCH");
    assert.deepEqual(JSON.parse(fx.requests[clear]?.body ?? "{}"), { deleteAfter: null });

    const builder = fx.cubes.get("cube_1");
    assert.equal(builder?.state, "stopped");
    assert.equal(builder?.deleteAt, null, "the builder is kept");
    assert.equal(alive(builder as FakeCube), true);
    assert.equal(builder?.labels.sandbox, undefined, "a builder never carries the sandbox label");
    assert.equal(builder?.labels[BUILDER_ID_LABEL], builderOwnerId(fx.spaceId, hash, fx.privateKey, "cube_1"));
    assert.equal(fx.snapshots.get("snap_1")?.isTemplate, true);
    assert.deepEqual(fx.snapshots.get("snap_1")?.labels, { [SPEC_HASH_LABEL]: hash });
  });

  it("keeps the protections of #116 on a forked Cube: it carries sandbox-id for itself and no builder label", async () => {
    const spec = specOf();
    const result = await sandboxUp(fx.client, opts(spec));
    const cube = fx.cubes.get(result.cubeId);
    assert.deepEqual(Object.keys(cube?.labels ?? {}).sort(), ["sandbox", "sandbox-id"]);
    assert.equal(result.created, true);
    assert.notEqual(result.cubeId, "cube_1", "the sandbox is not the builder");
  });

  it("never lets sandbox down touch the builder, and never lets up adopt it, even with the sandbox label put on it by hand", async () => {
    const spec = specOf();
    const first = await sandboxUp(fx.client, opts(spec));
    const down = await sandboxDown(fx.client, { spaceId: fx.spaceId, name: "demo", ssh: { privateKey: fx.privateKey } });
    assert.deepEqual(down.cubes.map((c) => c.id), [first.cubeId]);
    assert.equal(alive(fx.cubes.get("cube_1") as FakeCube), true, "the builder stays");

    // Someone labels the builder by hand. up finds it by the label and refuses it: it has no sandbox-id of this key for it.
    (fx.cubes.get("cube_1") as FakeCube).labels.sandbox = "demo";
    await assert.rejects(sandboxUp(fx.client, opts(spec)), (err: unknown) => err instanceof SandboxUpError && err.phase === "find" && /not made by this tool/.test(err.message));
    assert.equal(alive(fx.cubes.get("cube_1") as FakeCube), true, "refused, not deleted");
  });

  it("a spec without a setup never touches the cache", async () => {
    const spec = validateSpec({ version: 1, name: "demo" }).spec;
    const result = await sandboxUp(fx.client, opts(spec));
    assert.equal(result.template, undefined);
    assert.equal(fx.requests.some((r) => /templates|snapshots|power-off/.test(r.url)), false);
    assert.equal(posts().length, 1);
  });
});

describe("template cache: a hit forks and skips setup", () => {
  it("a second up after down forks the template: no new builder, setup does not run again", async () => {
    const spec = specOf();
    await sandboxUp(fx.client, opts(spec));
    await sandboxDown(fx.client, { spaceId: fx.spaceId, name: "demo", ssh: { privateKey: fx.privateKey } });
    const before = posts().length;
    const events: UpEvent[] = [];
    const second = await sandboxUp(fx.client, opts(spec, {}, events));
    assert.equal(second.template?.outcome, "hit");
    assert.equal(second.template?.outcome === "hit" && second.template.snapshotId, "snap_1");
    // The fork is asked for twice: the API answers its Idempotency-Key with the first fork, which `down` deleted, so up asks again with a new key.
    assert.ok(posts().slice(before).every((r) => typeof body(r).snapshotId === "string"), "every create is a fork: no builder was made");
    assert.equal(builders().length, 1);
    assert.equal(buildCount(), 1, "setup ran only on the first builder");
    assert.equal(body(posts().at(-1) as RecordedRequest).snapshotId, "snap_1");
    assert.ok(events.some((e) => e.phase === "template" && e.status === "done" && /forking the template snap_1/.test(e.detail ?? "")));
    assert.ok(events.some((e) => e.phase === "setup" && e.status === "skipped"));
    assert.equal(fx.requests.filter((r) => r.method === "POST" && /power-off|snapshots$/.test(r.url)).length, 2, "the only power-off and snapshot are the first build's");
  });

  it("changes in what the template does not hold still hit: resources, ttl, env, labels, name", async () => {
    await sandboxUp(fx.client, opts(specOf()));
    await sandboxDown(fx.client, { spaceId: fx.spaceId, name: "demo", ssh: { privateKey: fx.privateKey } });
    const other = specOf({ name: "other", resources: { vcpu: 4, ramGb: 8 }, ttl: "2h", env: { A: "1" }, labels: { team: "ml" } });
    const second = await sandboxUp(fx.client, opts(other));
    assert.equal(second.template?.outcome, "hit");
    assert.equal(builders().length, 1);
  });

  it("a changed setup is a miss and builds a second template with its own hash", async () => {
    const a = specOf();
    const b = specOf({ setup: 'echo different >> "$HOME/builds"' });
    await sandboxUp(fx.client, opts(a));
    await sandboxDown(fx.client, { spaceId: fx.spaceId, name: "demo", ssh: { privateKey: fx.privateKey } });
    const second = await sandboxUp(fx.client, opts(b));
    assert.equal(second.template?.outcome, "built");
    assert.notEqual(hashOf(a), hashOf(b));
    assert.deepEqual(builders().map((c) => c.labels[BUILDER_LABEL]).sort(), [hashOf(a), hashOf(b)].sort());
    assert.ok(builders().every(alive), "the old template stays for its own spec");
  });

  it("an up that finds the Cube already there never looks at the cache", async () => {
    const spec = specOf();
    await sandboxUp(fx.client, opts(spec));
    const mark = fx.requests.length;
    const again = await sandboxUp(fx.client, opts(spec));
    assert.equal(again.created, false);
    assert.equal(again.template, undefined);
    assert.equal(fx.requests.slice(mark).some((r) => /templates|snapshots/.test(r.url)), false);
  });
});

describe("template cache: age, fresh and trust", () => {
  it("does not fork a template older than the max age (14 days by default) and rebuilds, deleting the expired builder", async () => {
    const spec = specOf();
    fx.createdAtOverride = new Date(Date.now() - 20 * DAY).toISOString();
    await sandboxUp(fx.client, opts(spec));
    fx.createdAtOverride = undefined;
    await sandboxDown(fx.client, { spaceId: fx.spaceId, name: "demo", ssh: { privateKey: fx.privateKey } });
    const old = fx.snapshots.get("snap_1");
    assert.ok(old);
    old.createdAt = old.completedAt = new Date(Date.now() - 15 * DAY).toISOString();

    const second = await sandboxUp(fx.client, opts(spec));
    assert.equal(second.template?.outcome, "built");
    assert.equal(buildCount(), 2);
    const live = builders().filter(alive);
    assert.equal(live.length, 1, "only the new builder is left");
    assert.notEqual(live[0]?.id, "cube_1");
    assert.equal(alive(fx.cubes.get("cube_1") as FakeCube), false, "the expired builder is deleted, so it stops renting its disk");
  });

  it("takes the max age from the option: a template a few seconds old is too old for 1 second", async () => {
    const spec = specOf();
    await sandboxUp(fx.client, opts(spec));
    await sandboxDown(fx.client, { spaceId: fx.spaceId, name: "demo", ssh: { privateKey: fx.privateKey } });
    const snap = fx.snapshots.get("snap_1");
    assert.ok(snap);
    snap.completedAt = new Date(Date.now() - 5000).toISOString();
    const second = await sandboxUp(fx.client, opts(spec, { templateCache: { maxAgeMs: 1000, deleteRetryMs: 5 } }));
    assert.equal(second.template?.outcome, "built");
  });

  it("fresh builds a new template even when a good one exists, marks it first, then deletes the older builder", async () => {
    const spec = specOf();
    fx.createdAtOverride = "2026-12-01T00:00:00.000Z";
    await sandboxUp(fx.client, opts(spec));
    fx.createdAtOverride = undefined;
    await sandboxDown(fx.client, { spaceId: fx.spaceId, name: "demo", ssh: { privateKey: fx.privateKey } });
    const mark = fx.requests.length;
    const second = await sandboxUp(fx.client, opts(spec, { templateCache: { fresh: true, deleteRetryMs: 5 } }));
    assert.equal(second.template?.outcome, "built");
    assert.equal(buildCount(), 2);
    const after = fx.requests.slice(mark);
    assert.equal(after.some((r) => r.method === "GET" && /\/templates/.test(r.url)), false, "fresh does not look for a template first");
    const markNew = after.findIndex((r) => r.method === "PATCH" && /\/snapshots\//.test(r.url));
    const deleteOld = after.findIndex((r) => r.method === "DELETE" && /\/cubes\/cube_1$/.test(r.url));
    assert.ok(markNew >= 0 && deleteOld > markNew, "the old builder goes only after the new template is marked");
    assert.equal(alive(fx.cubes.get("cube_1") as FakeCube), false);
    assert.equal(builders().filter(alive).length, 1);
  });

  it("fresh never deletes a builder that someone else's key made, or one still being built", async () => {
    const spec = specOf();
    const mine = seedTemplate(spec, fx.privateKey, { createdAt: "2026-12-01T00:00:00.000Z" });
    const theirs = seedTemplate(spec, "another key entirely", { createdAt: "2026-12-01T00:00:00.000Z" });
    const building = fx.addCube({ name: "building", state: "running", createdAt: "2026-12-01T00:00:00.000Z" });
    building.deleteAt = new Date(Date.now() + 600_000).toISOString();
    building.labels = { [BUILDER_LABEL]: mine.hash, [SPEC_HASH_LABEL]: mine.hash, [BUILDER_ID_LABEL]: builderOwnerId(fx.spaceId, mine.hash, fx.privateKey, building.id) };
    await sandboxUp(fx.client, opts(spec, { templateCache: { fresh: true, deleteRetryMs: 5 } }));
    assert.equal(alive(mine.builder), false, "my older finished builder goes");
    assert.equal(alive(theirs.builder), true, "a builder of another key is never touched");
    assert.equal(alive(building), true, "a builder with a deadline is still being built");
  });

  it("never forks a template whose builder was not made by this SSH key, and says so, then builds its own", async () => {
    const spec = specOf();
    const stranger = seedTemplate(spec, "someone else's key");
    // And a template whose source Cube is no builder at all: a snapshot a teammate labeled by hand.
    const plain = fx.addCube({ name: "plain", state: "stopped" });
    fx.snapshots.set("plain_snap", { id: "plain_snap", cubeId: plain.id, name: "x", status: "complete", isTemplate: true, labels: { [SPEC_HASH_LABEL]: hashOf(spec) }, createdAt: new Date().toISOString(), completedAt: new Date().toISOString() });
    const result = await sandboxUp(fx.client, opts(spec));
    assert.equal(result.template?.outcome, "built", "a new template, built by this key");
    assert.ok(result.warnings.some((w) => /2 templates .* not built with this SSH key/.test(w)), result.warnings.join("|"));
    const sandboxPost = body(posts().at(-1) as RecordedRequest);
    assert.notEqual(sandboxPost.snapshotId, `seed_${stranger.builder.id}`);
    assert.notEqual(sandboxPost.snapshotId, "plain_snap");
  });

  it("takes the newest of two good templates", async () => {
    const spec = specOf();
    const older = seedTemplate(spec, fx.privateKey, { createdAt: new Date(Date.now() - 3 * DAY).toISOString() });
    const newer = seedTemplate(spec, fx.privateKey, { createdAt: new Date(Date.now() - 1 * DAY).toISOString() });
    const result = await sandboxUp(fx.client, opts(spec));
    assert.equal(result.template?.outcome === "hit" && result.template.snapshotId, newer.snap.id);
    assert.notEqual(result.template?.outcome === "hit" && result.template.snapshotId, older.snap.id);
  });

  it("ignores a template that is not complete, and one that is no template", async () => {
    const spec = specOf();
    const pending = seedTemplate(spec);
    pending.snap.status = "creating";
    const notTemplate = seedTemplate(spec);
    notTemplate.snap.isTemplate = false;
    const result = await sandboxUp(fx.client, opts(spec));
    assert.equal(result.template?.outcome, "built");
  });
});

describe("template cache: it never stops up when the API cannot do it", () => {
  const sandboxRanSetup = (result: Awaited<ReturnType<typeof sandboxUp>>, runs = 1) => {
    assert.equal(result.template?.outcome, "uncached");
    assert.equal(buildCount(), runs, runs === 1 ? "setup ran, once, on the sandbox Cube" : "setup ran on the builder, which was thrown away, and again on the sandbox Cube");
    assert.ok(result.warnings.some((w) => /template cache was not used/.test(w)), result.warnings.join("|"));
    assert.equal(fx.cubes.get(result.cubeId)?.labels.sandbox, "demo");
  };

  it("carries on when the template lookup is refused (a key limited to one Cube: 403)", async () => {
    fx.failTemplatesList = { status: 403, error: "forbidden_cube_scoped_key" };
    const result = await sandboxUp(fx.client, opts(specOf()));
    sandboxRanSetup(result);
    assert.equal(posts().length, 1, "no builder was made");
  });

  it("carries on when the templates route does not exist (404) or the update is still being applied (503)", async () => {
    for (const status of [404, 503]) {
      fx.failTemplatesList = { status, error: "nope" };
      const result = await sandboxUp(fx.client, opts(specOf({ name: `n${status}` })));
      assert.equal(result.template?.outcome, "uncached");
      assert.equal(posts().length > 0, true);
    }
  });

  it("carries on, with no builder, when the API has no snapshot labels and a template without labels shows it", async () => {
    fx.noSnapshotLabels = true;
    const stray = fx.addCube({ name: "stray", state: "stopped" });
    fx.snapshots.set("stray", { id: "stray", cubeId: stray.id, name: "x", status: "complete", isTemplate: true, labels: {}, createdAt: new Date().toISOString(), completedAt: new Date().toISOString() });
    const result = await sandboxUp(fx.client, opts(specOf()));
    sandboxRanSetup(result);
    assert.match(result.template?.outcome === "uncached" ? result.template.reason : "", /snapshot labels/);
    assert.equal(posts().length, 1, "no builder was made: the unfiltered list showed labels are missing");
  });

  it("carries on, and deletes the builder, when the API has no snapshot labels and nothing shows it until the snapshot is made", async () => {
    fx.noSnapshotLabels = true;
    fx.freshDisks = true;
    const result = await sandboxUp(fx.client, opts(specOf()));
    sandboxRanSetup(result, 2);
    assert.equal(builders().filter(alive).length, 0, "the builder is deleted: a template that cannot be found again is no template");
    assert.equal(posts().length, 2);
  });

  it("carries on, with no builder, on a plan with no manual snapshots (Free), and says so", async () => {
    fx.manualSnapshotLimit = 0;
    const result = await sandboxUp(fx.client, opts(specOf()));
    sandboxRanSetup(result);
    assert.match(result.warnings.join("|"), /Lite plan has no manual snapshots/);
    assert.equal(posts().length, 1);
  });

  it("carries on when the pricing lookup itself fails: it tries the build", async () => {
    fx.manualSnapshotLimit = null;
    const result = await sandboxUp(fx.client, opts(specOf()));
    assert.equal(result.template?.outcome, "built");
  });
});

/** Each step of the build that can fail: the builder must be deleted every time, and up either carries on or stops, as each case says. */
describe("template cache: the builder is deleted on every failure", () => {
  const cases: { name: string; arrange: () => void; fatal?: RegExp; extra?: Partial<SandboxUpOptions>; spec?: Record<string, unknown> }[] = [
    { name: "the setup command fails", spec: { setup: "echo oops >&2; exit 3" }, arrange: () => {}, fatal: /setup failed on the template builder: failed with exit code 3: oops/ },
    { name: "the setup command times out", spec: { setup: "sleep 30", timeouts: { setup: "5s" } }, arrange: () => {}, fatal: /setup failed on the template builder: timed out/ },
    { name: "the snapshot is refused", arrange: () => void (fx.failSnapshotCreate = { status: 422, error: "no snapshots left" }) },
    { name: "the snapshot ends failed", arrange: () => void (fx.snapshotFails = true) },
    { name: "the template mark and label are refused", arrange: () => void (fx.failTemplatePatch = true) },
    { name: "the deadline cannot be cleared", arrange: () => void (fx.failClearTtl = true) },
    { name: "the snapshot is still in flight at the timeout (the delete answers 409 while it is)", arrange: () => void ((fx.snapshotPolls = 1_000_000), (fx.deleteConflicts = 2)), extra: { templateCache: { buildTimeoutMs: 2500, deleteRetryMs: 5, deleteTimeoutMs: 2000 } } },
  ];
  for (const c of cases) {
    it(c.name, async () => {
      c.arrange();
      const run = sandboxUp(fx.client, opts(specOf(c.spec), c.extra));
      if (c.fatal) {
        await assert.rejects(run, (err: unknown) => err instanceof SandboxUpError && err.phase === "template" && c.fatal?.test(err.message) === true && err.cubeId === undefined);
        assert.equal(posts().length, 1, "up stopped: no sandbox Cube was made");
      } else {
        const result = await run;
        assert.equal(result.template?.outcome, "uncached");
        assert.equal(posts().length, 2, "the sandbox Cube was made from the image");
      }
      const made = builders();
      assert.equal(made.length, 1);
      assert.equal(alive(made[0] as FakeCube), false, "the builder is deleted");
      if (c.extra) assert.equal(fx.requests.filter((r) => r.method === "DELETE" && /cube_1$/.test(r.url)).length, 3, "two 409s retried, then deleted");
    });
  }

  it("binding the builder to the key fails: the builder is deleted and up goes on without the cache (and then meets the same refusal on the sandbox, which is deleted too)", async () => {
    fx.failRelabel = true;
    await assert.rejects(sandboxUp(fx.client, opts(specOf())), (err: unknown) => err instanceof SandboxUpError && err.phase === "create-cube" && err.deleted);
    assert.equal(alive(fx.cubes.get("cube_1") as FakeCube), false, "the builder is deleted");
    assert.equal(alive(fx.cubes.get("cube_2") as FakeCube), false, "so is the sandbox Cube");
  });

  it("a Ctrl-C during the build deletes the builder and stops", async () => {
    const ac = new AbortController();
    const run = sandboxUp(fx.client, opts(specOf(), { signal: ac.signal, onEvent: (e) => e.phase === "template" && /no usable template/.test(e.detail ?? "") && ac.abort() }));
    await assert.rejects(run, (err: unknown) => err instanceof SandboxUpError && err.phase === "template" && /Interrupted/.test(err.message));
    assert.equal(builders().filter(alive).length, 0);
    assert.equal(posts().length, 1);
  });

  it("says which builder is left, and what to do, when it cannot be deleted at all", async () => {
    fx.failTemplatePatch = true;
    fx.failDelete = true;
    const result = await sandboxUp(fx.client, opts(specOf(), { templateCache: { deleteRetryMs: 5, deleteTimeoutMs: 100 } }));
    assert.equal(result.template?.outcome, "uncached");
    assert.match(result.warnings.join("|"), /builder Cube cube_1 could not be deleted .* sandbox prune/);
  });

  it("when the template cannot be forked (deleted since the lookup), makes the Cube from the image and runs setup there", async () => {
    fx.freshDisks = true;
    fx.failCreateFromSnapshot = { status: 422, error: "The snapshot is not complete." };
    const result = await sandboxUp(fx.client, opts(specOf()));
    assert.equal(result.template?.outcome, "uncached");
    assert.match(result.warnings.join("|"), /template snap_1 could not be used/);
    assert.equal(body(posts().at(-1) as RecordedRequest).image, "ubuntu-24.04");
    assert.equal(buildCount(), 2, "setup ran on the builder, and again on the sandbox Cube");
  });
});

describe("template cache: no secrets in setup", () => {
  it("refuses a secret value in the setup command, before any API call", async () => {
    const spec = specOf({ secrets: ["TOKEN"], setup: `curl -H "Authorization: ${SECRET}" example.com` });
    await assert.rejects(sandboxUp(fx.client, opts(spec, { secretValues: { TOKEN: SECRET } })), (err: unknown) => err instanceof SpecError && /holds the value of the secret TOKEN/.test(err.message) && !err.message.includes(SECRET));
    assert.equal(fx.requests.length, 0);
  });

  it("refuses a secret value in a baked file and in setupEnv", async () => {
    const inFile = specOf({ secrets: ["TOKEN"], files: [{ path: "/tmp/x", content: `key=${SECRET}\n`, phase: "setup" }] });
    await assert.rejects(sandboxUp(fx.client, opts(inFile, { secretValues: { TOKEN: SECRET } })), /holds the value of the secret TOKEN/);
    const inEnv = specOf({ secrets: ["TOKEN"], setupEnv: { PLAIN: SECRET } });
    await assert.rejects(sandboxUp(fx.client, opts(inEnv, { secretValues: { TOKEN: SECRET } })), /holds the value of the secret TOKEN/);
    assert.equal(fx.requests.length, 0);
  });

  it("refuses a setupEnv name that looks like a secret", async () => {
    const spec = specOf({ setupEnv: { API_TOKEN: "abcdef" } });
    await assert.rejects(sandboxUp(fx.client, opts(spec)), (err: unknown) => err instanceof SpecError && /setupEnv\/API_TOKEN/.test(err.message));
    assert.equal(fx.requests.length, 0);
  });

  it("lets a secret stay a reference in setup (it is empty there) and never sends it to the builder", async () => {
    const spec = specOf({ secrets: ["TOKEN"], setup: 'echo "[${TOKEN:-none}]" >> "$HOME/builds"' });
    const result = await sandboxUp(fx.client, opts(spec, { secretValues: { TOKEN: SECRET } }));
    assert.equal(result.template?.outcome, "built");
    assert.equal(read("builds").trim(), "[none]");
    assert.equal(fx.commands.filter((c) => c.includes(SECRET)).length, 0);
    assert.equal(JSON.stringify(fx.requests).includes(SECRET), false, "the secret is in no API request");
  });
});

describe("template cache: a Dockerfile is the build", () => {
  it("builds from a Dockerfile (FROM, ENV, COPY, RUN) once and forks it the second time", async () => {
    const dir = mkdtempSync(join(tmpdir(), "krova-dockerfile-up-"));
    try {
      writeFileSync(join(dir, "app.conf"), "listen 80;\n");
      const dest = join(fx.home, "baked.conf");
      const text = `FROM ubuntu:24.04\nENV GREETING='hello there'\nCOPY app.conf ${dest}\nRUN echo "$GREETING" >> "$HOME/builds"\n`;
      const spec = applyDockerfile(validateSpec({ version: 1, name: "demo" }).spec, text, { contextDir: dir });
      const first = await sandboxUp(fx.client, opts(spec));
      assert.equal(first.template?.outcome, "built");
      assert.equal(readFileSync(dest, "utf8"), "listen 80;\n");
      assert.equal(read("builds"), "hello there\n");
      await sandboxDown(fx.client, { spaceId: fx.spaceId, name: "demo", ssh: { privateKey: fx.privateKey } });
      const second = await sandboxUp(fx.client, opts(applyDockerfile(validateSpec({ version: 1, name: "demo" }).spec, text, { contextDir: dir })));
      assert.equal(second.template?.outcome, "hit");
      assert.equal(buildCount(), 1);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("sandboxPrune", () => {
  const key = () => ({ privateKey: fx.privateKey });

  it("deletes the older builders beyond keep, and a builder with no template, and leaves the rest", async () => {
    const spec = specOf();
    const newest = seedTemplate(spec, fx.privateKey, { createdAt: "2026-12-05T00:00:00.000Z" });
    const older = seedTemplate(spec, fx.privateKey, { createdAt: "2026-12-03T00:00:00.000Z" });
    const other = seedTemplate(specOf({ setup: "true" }), fx.privateKey, { createdAt: "2026-12-01T00:00:00.000Z" });
    const noTemplate = fx.addCube({ name: "orphan", state: "stopped" });
    noTemplate.labels = { [BUILDER_LABEL]: newest.hash, [SPEC_HASH_LABEL]: newest.hash, [BUILDER_ID_LABEL]: builderOwnerId(fx.spaceId, newest.hash, fx.privateKey, noTemplate.id) };
    const building = fx.addCube({ name: "building", state: "running" });
    building.deleteAt = new Date(Date.now() + 600_000).toISOString();
    building.labels = { [BUILDER_LABEL]: newest.hash, [SPEC_HASH_LABEL]: newest.hash, [BUILDER_ID_LABEL]: builderOwnerId(fx.spaceId, newest.hash, fx.privateKey, building.id) };
    const stranger = seedTemplate(spec, "another key entirely");

    const result = await sandboxPrune(fx.client, { spaceId: fx.spaceId, ssh: key(), deleteRetryMs: 5 });
    assert.deepEqual(result.deleted.map((d) => [d.id, d.reason]).sort(), [[noTemplate.id, "no-template"], [older.builder.id, "over-keep"]].sort());
    assert.deepEqual(result.kept.map((k) => k.id).sort(), [newest.builder.id, other.builder.id].sort());
    assert.deepEqual(result.skipped.map((s) => [s.id, s.reason]).sort(), [[building.id, "in-progress"], [stranger.builder.id, "not-owned"]].sort());
    assert.equal(alive(older.builder), false);
    assert.equal(alive(noTemplate), false);
    for (const c of [newest.builder, other.builder, building, stranger.builder]) assert.equal(alive(c), true);
  });

  it("with keep 0 or a max age deletes finished builders too; a dry run deletes nothing", async () => {
    const spec = specOf();
    const old = seedTemplate(spec, fx.privateKey, { createdAt: new Date(Date.now() - 20 * DAY).toISOString() });
    const dry = await sandboxPrune(fx.client, { spaceId: fx.spaceId, ssh: key(), maxAgeMs: 14 * DAY, dryRun: true });
    assert.deepEqual(dry.deleted.map((d) => [d.id, d.reason]), [[old.builder.id, "expired"]]);
    assert.equal(dry.dryRun, true);
    assert.equal(alive(old.builder), true);
    assert.equal(fx.requests.some((r) => r.method === "DELETE"), false);
    const real = await sandboxPrune(fx.client, { spaceId: fx.spaceId, ssh: key(), keep: 0, deleteRetryMs: 5 });
    assert.deepEqual(real.deleted.map((d) => d.id), [old.builder.id]);
    assert.equal(alive(old.builder), false);
  });

  it("retries a delete that answers 409 while a snapshot is in flight, and reports one it cannot delete", async () => {
    const spec = specOf();
    const a = seedTemplate(spec, fx.privateKey, { createdAt: "2026-12-05T00:00:00.000Z" });
    const b = seedTemplate(spec, fx.privateKey, { createdAt: "2026-12-04T00:00:00.000Z" });
    fx.deleteConflicts = 2;
    const ok = await sandboxPrune(fx.client, { spaceId: fx.spaceId, ssh: key(), deleteRetryMs: 5 });
    assert.deepEqual(ok.deleted.map((d) => d.id), [b.builder.id]);
    assert.equal(fx.requests.filter((r) => r.method === "DELETE").length, 3);
    fx.failDelete = true;
    const failed = await sandboxPrune(fx.client, { spaceId: fx.spaceId, ssh: key(), keep: 0, deleteRetryMs: 5 });
    assert.deepEqual(failed.skipped.map((s) => [s.id, s.reason]), [[a.builder.id, "delete-failed"]]);
    assert.equal(alive(a.builder), true);
  });

  it("refuses a keep that is not a whole number", async () => {
    await assert.rejects(sandboxPrune(fx.client, { spaceId: fx.spaceId, ssh: key(), keep: -1 }), TypeError);
    await assert.rejects(sandboxPrune(fx.client, { spaceId: fx.spaceId, ssh: key(), keep: 1.5 }), TypeError);
  });
});

describe("builder id", () => {
  it("matches the shared vector, so the Python port computes the same id", () => {
    const vectors = JSON.parse(readFileSync(join(import.meta.dirname, "..", "spec", "vectors.json"), "utf8")) as {
      builder: { id: { cases: { privateKey: string; spaceId: string; hash: string; cubeId: string; id: string }[] } };
    };
    for (const c of vectors.builder.id.cases) assert.equal(builderOwnerId(c.spaceId, c.hash, c.privateKey, c.cubeId), c.id);
  });
});
