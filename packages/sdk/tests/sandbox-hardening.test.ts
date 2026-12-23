import assert from "node:assert/strict";
import { Scalar } from "yaml";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, it, type TestContext } from "node:test";
import {
  findSandboxCubes,
  maskSecrets,
  parseSpecText,
  resolveSecrets,
  SandboxDownError,
  SandboxUpError,
  sandboxDown,
  sandboxOwnerId,
  sandboxStatus,
  sandboxUp,
  type SandboxUpOptions,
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

const specOf = (extra: Record<string, unknown> = {}) => validateSpec({ version: 1, name: "demo", ...extra }).spec;
/** The labels `up` leaves on a Cube: the id is bound to that Cube's own id. The fixture numbers its Cubes cube_1, cube_2, ... */
const owned = (name: string, cubeId = "cube_1"): Record<string, string> => ({
  sandbox: name,
  "sandbox-id": sandboxOwnerId(fx.spaceId, name, fx.privateKey, cubeId),
});
const key = () => ({ privateKey: fx.privateKey });
const upOptions = (extra: Partial<SandboxUpOptions> & { spec: ReturnType<typeof specOf> }): SandboxUpOptions => ({
  spaceId: fx.spaceId,
  secretValues: {},
  ssh: { privateKey: fx.privateKey },
  pollIntervalMs: 5,
  sshRetryMs: 20,
  ...extra,
});
/** Every request that could change something. */
const changes = () => fx.requests.filter((r) => r.method !== "GET");

// sandboxUp puts the 10-minute window of the clock into its derived Idempotency-Key, so two runs
// that straddle a boundary send different keys. A test about two runs inside one window moves
// Date.now to the start of a window. The clock keeps running, so deadlines still expire.
function holdOneIdempotencyWindow(t: TestContext): void {
  const real = Date.now.bind(Date);
  const started = real();
  const windowStart = started - (started % (10 * 60 * 1000));
  t.mock.method(Date, "now", () => windowStart + (real() - started));
}

describe("a Cube that only carries the label sandbox=<name>", () => {
  it("down refuses a protected Cube, for delete and for stop, and changes nothing", async () => {
    fx.addCube({ name: "demo", labels: owned("demo"), terminationProtection: true });
    await assert.rejects(
      sandboxDown(fx.client, { spaceId: fx.spaceId, name: "demo", ssh: key() }),
      (err: unknown) => err instanceof SandboxDownError && err.reason === "protected" && /termination protection/.test(err.message),
    );
    await assert.rejects(
      sandboxDown(fx.client, { spaceId: fx.spaceId, name: "demo", stop: true, ssh: key() }),
      (err: unknown) => err instanceof SandboxDownError && err.reason === "protected",
    );
    assert.deepEqual(changes(), []);
  });

  it("up refuses a protected Cube and sends nothing to it", async () => {
    fx.addCube({ name: "demo", labels: owned("demo"), terminationProtection: true });
    await assert.rejects(
      sandboxUp(fx.client, upOptions({ spec: specOf({ secrets: ["TOKEN"] }), secretValues: { TOKEN: SECRET } })),
      (err: unknown) => err instanceof SandboxUpError && err.phase === "find" && /termination protection/.test(err.message) && err.deleted === false,
    );
    assert.deepEqual(changes(), []);
    assert.deepEqual(fx.commands, [], "no SSH login, so no secret was sent");
  });

  it("up refuses a Cube a person labeled by hand (no sandbox-id), before any login or secret", async () => {
    fx.addCube({ name: "demo", labels: { sandbox: "demo" } });
    await assert.rejects(
      sandboxUp(fx.client, upOptions({ spec: specOf({ secrets: ["TOKEN"] }), secretValues: { TOKEN: SECRET } })),
      (err: unknown) => err instanceof SandboxUpError && err.phase === "find" && /sandbox-id/.test(err.message),
    );
    assert.deepEqual(changes(), []);
    assert.deepEqual(fx.commands, []);
  });

  it("up refuses a Cube whose sandbox-id was made with another key", async () => {
    fx.addCube({ name: "demo", labels: { sandbox: "demo", "sandbox-id": sandboxOwnerId(fx.spaceId, "demo", "some other key", "cube_1") } });
    await assert.rejects(sandboxUp(fx.client, upOptions({ spec: specOf() })), /sandbox-id/);
    assert.deepEqual(fx.commands, []);
  });

  it("up and down refuse a Cube that carries a label copied from the real sandbox Cube", async () => {
    // cube_1 is the real one; cube_2 got both labels by hand, copied from cube_1.
    const real = fx.addCube({ name: "real", labels: owned("demo", "cube_1") });
    fx.addCube({ name: "copy", labels: { ...real.labels } });
    // The label filter finds both, so the copy is found next to the real one: nothing may be changed.
    await assert.rejects(sandboxDown(fx.client, { spaceId: fx.spaceId, name: "demo", ssh: key() }), (err: unknown) => err instanceof SandboxDownError && err.reason === "several");
    // With the real Cube gone, the copy alone is found, and its id is not the one this key works out for it.
    fx.cubes.delete("cube_1");
    await assert.rejects(
      sandboxDown(fx.client, { spaceId: fx.spaceId, name: "demo", ssh: key() }),
      (err: unknown) => err instanceof SandboxDownError && err.reason === "not-owned",
    );
    await assert.rejects(
      sandboxUp(fx.client, upOptions({ spec: specOf({ secrets: ["TOKEN"] }), secretValues: { TOKEN: SECRET } })),
      (err: unknown) => err instanceof SandboxUpError && err.phase === "find" && /sandbox-id/.test(err.message),
    );
    assert.deepEqual(changes(), []);
    assert.deepEqual(fx.commands, [], "no login, so no secret was sent to the copy");
  });

  it("down, given the key, leaves a hand-labeled Cube alone", async () => {
    fx.addCube({ name: "demo", labels: { sandbox: "demo" } });
    await assert.rejects(
      sandboxDown(fx.client, { spaceId: fx.spaceId, name: "demo", ssh: { privateKey: fx.privateKey } }),
      (err: unknown) => err instanceof SandboxDownError && err.reason === "not-owned",
    );
    assert.deepEqual(changes(), []);
  });

  it("down refuses when two Cubes match, and changes nothing", async () => {
    fx.addCube({ name: "demo", labels: owned("demo") });
    fx.addCube({ name: "demo-copy", labels: owned("demo", "cube_2") });
    await assert.rejects(
      sandboxDown(fx.client, { spaceId: fx.spaceId, name: "demo", ssh: key() }),
      (err: unknown) => err instanceof SandboxDownError && err.reason === "several" && err.cubeIds.length === 2,
    );
    assert.deepEqual(changes(), []);
  });

  it("with allMatching, down acts on every match but a protected one", async () => {
    fx.addCube({ name: "a", labels: owned("demo", "cube_1") });
    fx.addCube({ name: "b", labels: owned("demo", "cube_2") });
    fx.addCube({ name: "c", labels: owned("demo", "cube_3"), terminationProtection: true });
    fx.addCube({ name: "d", labels: owned("demo", "cube_1") });
    const r = await sandboxDown(fx.client, { spaceId: fx.spaceId, name: "demo", allMatching: true, ssh: key() });
    assert.deepEqual(r.cubes.map((c) => c.id).sort(), ["cube_1", "cube_2"]);
    assert.deepEqual(r.skipped.map((s) => `${s.id}:${s.reason}`).sort(), ["cube_3:protected", "cube_4:not-owned"]);
    assert.deepEqual(
      changes().map((c) => c.method + c.url.replace(`/api/v1/spaces/${fx.spaceId}`, "")).sort(),
      ["DELETE/cubes/cube_1", "DELETE/cubes/cube_2"],
    );
  });

  it("checks the label again on every Cube the API returns", async () => {
    fx.addCube({ name: "mine", labels: owned("demo") });
    fx.addCube({ name: "other", labels: { sandbox: "other-name" } });
    fx.addCube({ name: "none", labels: {} });
    fx.ignoreLabelFilter = true;
    const found = await findSandboxCubes(fx.client, fx.spaceId, "demo");
    assert.deepEqual(found.map((c) => c.id), ["cube_1"]);
    const r = await sandboxDown(fx.client, { spaceId: fx.spaceId, name: "demo", ssh: key() });
    assert.deepEqual(r.cubes, [{ id: "cube_1", action: "delete" }]);
    assert.equal(changes().length, 1, "only the Cube that carries the label was touched");
  });

  it("the Cubes up makes carry sandbox-id, and a second up finds its own Cube again", async () => {
    const first = await sandboxUp(fx.client, upOptions({ spec: specOf() }));
    assert.equal(fx.cubes.get(first.cubeId)?.labels["sandbox-id"], sandboxOwnerId(fx.spaceId, "demo", fx.privateKey, first.cubeId));
    assert.equal(fx.cubes.get(first.cubeId)?.labels["sandbox-run"], undefined, "the run label is gone once the Cube is bound");
    const second = await sandboxUp(fx.client, upOptions({ spec: specOf() }));
    assert.equal(second.created, false);
    assert.equal(second.cubeId, first.cubeId);
    // The id does not reveal the key.
    assert.ok(!(fx.cubes.get(first.cubeId)?.labels["sandbox-id"] ?? "").includes(fx.privateKey.slice(40, 60)));
  });
});

describe("the SSH host keys of a Cube that has only just started", () => {
  it("up waits while the API has no host keys yet, and does not delete the new Cube", async () => {
    fx.emptyHostKeys = 2;
    const result = await sandboxUp(fx.client, upOptions({ spec: specOf(), sshTimeoutMs: 10_000 }));
    assert.equal(result.created, true);
    assert.equal(fx.requests.filter((r) => r.url.endsWith("/ssh")).length, 3, "two empty answers, then the keys");
    assert.ok(!fx.requests.some((r) => r.method === "DELETE"));
  });

  it("deletes the new Cube only after the whole wait, and says the keys never came", async () => {
    fx.emptyHostKeys = 10_000;
    const t0 = Date.now();
    await assert.rejects(
      sandboxUp(fx.client, upOptions({ spec: specOf(), sshTimeoutMs: 600 })),
      (err: unknown) => err instanceof SandboxUpError && err.phase === "ssh" && err.deleted === true && /no SSH host keys/.test(err.message),
    );
    assert.ok(Date.now() - t0 >= 500, "it kept trying until the deadline");
    assert.ok(fx.requests.filter((r) => r.url.endsWith("/ssh")).length >= 3);
  });

  it("a key that does not match is not retried", async () => {
    fx.wrongHostKey = true;
    await assert.rejects(
      sandboxUp(fx.client, upOptions({ spec: specOf(), sshTimeoutMs: 10_000 })),
      (err: unknown) => err instanceof SandboxUpError && /mismatch/i.test(err.message),
    );
    assert.equal(fx.requests.filter((r) => r.url.endsWith("/ssh")).length, 1);
  });
});

describe("two runs for one sandbox", () => {
  it("send one Idempotency-Key, so the API makes one Cube", async (t) => {
    holdOneIdempotencyWindow(t);
    const spec = specOf();
    const both = await Promise.all([sandboxUp(fx.client, upOptions({ spec })), sandboxUp(fx.client, upOptions({ spec }))]);
    const keys = fx.requests.filter((r) => r.method === "POST" && r.url.endsWith("/cubes")).map((r) => String(r.headers["idempotency-key"]));
    assert.equal(keys.length, 2);
    assert.equal(keys[0], keys[1]);
    assert.equal(fx.cubes.size, 1);
    assert.equal(both[0].cubeId, both[1].cubeId);
    // Exactly one of the two made the Cube, whichever it was; the other found it, and nothing was deleted.
    assert.deepEqual(both.map((r) => r.created).sort(), [false, true]);
    assert.ok(!fx.requests.some((r) => r.method === "DELETE"));
  });

  describe("when the API answers the create 422 idempotency_key_reused (a key is bound to its body, and every run's body has its own sandbox-run label)", () => {
    const posts = () => fx.requests.filter((r) => r.method === "POST" && r.url.endsWith("/cubes"));
    const keyOf = (r: { headers: Record<string, string | string[] | undefined> }) => String(r.headers["idempotency-key"]);

    it("a second run in the same window, whose key is bound to the first run's body, adopts that run's verified Cube and makes none", async () => {
      fx.reuseOnce = () => {
        fx.addCube({ name: "demo", labels: owned("demo", "cube_1") });
      };
      const r = await sandboxUp(fx.client, upOptions({ spec: specOf() }));
      assert.equal(r.created, false);
      assert.equal(r.cubeId, "cube_1");
      assert.equal(posts().length, 1, "no second create");
      assert.ok(!fx.requests.some((q) => q.method === "DELETE" || q.method === "PATCH"));
    });

    it("waits for a Cube that another run has made and not yet bound, then adopts it", async () => {
      fx.reuseOnce = () => {
        fx.addCube({ name: "demo", labels: { sandbox: "demo", "sandbox-run": "other-run" } });
        setTimeout(() => {
          const c = fx.cubes.get("cube_1");
          if (c) c.labels = owned("demo", "cube_1");
        }, 150);
      };
      const r = await sandboxUp(fx.client, upOptions({ spec: specOf(), ownershipWaitMs: 5000 }));
      assert.deepEqual([r.created, r.cubeId], [false, "cube_1"]);
      assert.equal(posts().length, 1);
      assert.ok(!fx.requests.some((q) => q.method === "DELETE"));
    });

    it("refuses a Cube with the label that does not verify, before any login, and makes no second one", async () => {
      fx.reuseOnce = () => {
        fx.addCube({ name: "demo", labels: { sandbox: "demo" } });
      };
      await assert.rejects(
        sandboxUp(fx.client, upOptions({ spec: specOf({ secrets: ["TOKEN"] }), secretValues: { TOKEN: SECRET } })),
        (err: unknown) => err instanceof SandboxUpError && err.phase === "find" && err.deleted === false && /sandbox-id/.test(err.message),
      );
      assert.equal(posts().length, 1);
      assert.deepEqual(fx.commands, []);
      assert.ok(!fx.requests.some((q) => q.method === "DELETE" || q.method === "PATCH"));
    });

    it("refuses when more than one Cube has the label", async () => {
      fx.reuseOnce = () => {
        fx.addCube({ name: "a", labels: owned("demo", "cube_1") });
        fx.addCube({ name: "b", labels: owned("demo", "cube_2") });
      };
      await assert.rejects(sandboxUp(fx.client, upOptions({ spec: specOf() })), /2 Cubes carry the label/);
      assert.equal(posts().length, 1);
    });

    it("with no Cube to adopt (it was deleted), asks once more under the first key plus a new uuid and makes its own Cube", async () => {
      fx.reuseOnce = () => {};
      const r = await sandboxUp(fx.client, upOptions({ spec: specOf() }));
      assert.equal(r.created, true);
      const keys = posts().map(keyOf);
      assert.equal(keys.length, 2);
      assert.match(keys[1] as string, new RegExp(`^${(keys[0] as string).replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}-[0-9a-f-]{36}$`));
      assert.equal(fx.cubes.get(r.cubeId)?.labels["sandbox-id"], sandboxOwnerId(fx.spaceId, "demo", fx.privateKey, r.cubeId));
    });

    it("a key the caller gave is never retried or replaced: the 422 is raised", async () => {
      fx.reuseOnce = () => {};
      await assert.rejects(
        sandboxUp(fx.client, upOptions({ spec: specOf(), idempotencyKey: "caller-key" })),
        (err: unknown) => err instanceof Error && (err as { status?: number }).status === 422,
      );
      assert.equal(posts().length, 1);
    });

    it("another 422, or a 422 that is not about the key, is raised as it is", async () => {
      fx.failCreateWith = { status: 422, error: "name is not valid" };
      await assert.rejects(sandboxUp(fx.client, upOptions({ spec: specOf() })), (err: unknown) => (err as { status?: number }).status === 422);
      assert.equal(posts().length, 1);
    });
  });

  it("a client clock far ahead of the API, or far behind, does not change which run made the Cube", async () => {
    for (const offsetMs of [-3_600_000, 3_600_000]) {
      fx.cubes.clear();
      fx.createdAtOverride = new Date(Date.now() + offsetMs).toISOString();
      const first = await sandboxUp(fx.client, upOptions({ spec: specOf({ name: `clock${offsetMs > 0 ? "a" : "b"}` }) }));
      assert.equal(first.created, true, `a Cube this run made counts as made (API clock ${offsetMs} ms off)`);
      const again = await sandboxUp(fx.client, upOptions({ spec: specOf({ name: `clock${offsetMs > 0 ? "a" : "b"}` }) }));
      assert.equal(again.created, false);
    }
  });

  it("a run whose create is answered with another run's Cube never deletes it when it fails", async (t) => {
    holdOneIdempotencyWindow(t);
    const spec = specOf({ ready: "false", timeouts: { ready: "2s" }, create: "exit 7" });
    const both = await Promise.allSettled([sandboxUp(fx.client, upOptions({ spec })), sandboxUp(fx.client, upOptions({ spec }))]);
    const deleted = both.map((r) => (r.status === "rejected" && r.reason instanceof SandboxUpError ? r.reason.deleted : null));
    // Whichever made it deletes it on failure; the other, which only adopted it, must say it did not.
    assert.deepEqual(deleted.slice().sort(), [false, true]);
    assert.equal(fx.requests.filter((r) => r.method === "DELETE").length, 1);
  });

  it("up deletes the Cube it made when it cannot bind it to its owner", async () => {
    fx.failRelabel = true;
    await assert.rejects(
      sandboxUp(fx.client, upOptions({ spec: specOf() })),
      (err: unknown) => err instanceof SandboxUpError && err.phase === "create-cube" && err.deleted === true,
    );
    assert.equal(fx.requests.filter((r) => r.method === "DELETE").length, 1);
    assert.deepEqual(fx.commands, [], "no login, so no secret was sent");
  });

  it("a Cube another run has made but not yet bound is waited for, and refused if it is never bound", async () => {
    fx.addCube({ name: "demo", labels: { sandbox: "demo", "sandbox-run": "someone-elses-run" } });
    await assert.rejects(
      sandboxUp(fx.client, upOptions({ spec: specOf({ secrets: ["TOKEN"] }), secretValues: { TOKEN: SECRET }, ownershipWaitMs: 150 })),
      (err: unknown) => err instanceof SandboxUpError && err.phase === "find" && err.deleted === false,
    );
    assert.deepEqual(changes(), []);
    assert.deepEqual(fx.commands, []);
  });

  it("send different keys for different requests", async () => {
    await sandboxUp(fx.client, upOptions({ spec: specOf() }));
    fx.cubes.clear();
    await sandboxUp(fx.client, upOptions({ spec: specOf({ resources: { vcpu: 4, ramGb: 8, diskGb: 40 } }) }));
    const keys = fx.requests.filter((r) => r.method === "POST" && r.url.endsWith("/cubes")).map((r) => String(r.headers["idempotency-key"]));
    assert.equal(keys.length, 2);
    assert.notEqual(keys[0], keys[1]);
  });

  it("up after down gets a new Cube, though the API would replay the old one for the same key", async (t) => {
    holdOneIdempotencyWindow(t);
    await sandboxUp(fx.client, upOptions({ spec: specOf() }));
    await sandboxDown(fx.client, { spaceId: fx.spaceId, name: "demo", ssh: key() });
    const again = await sandboxUp(fx.client, upOptions({ spec: specOf() }));
    assert.equal(again.created, true);
    assert.equal(again.cubeId, "cube_2");
    const keys = fx.requests.filter((r) => r.method === "POST" && r.url.endsWith("/cubes")).map((r) => String(r.headers["idempotency-key"]));
    assert.equal(keys.length, 3, "the replayed answer was noticed and a fresh create followed");
  });
});

describe("secrets in output", () => {
  const forms = (v: string) => [v, Buffer.from(v).toString("base64"), encodeURIComponent(v)];

  it("a value split across two chunks is masked, at every split point", () => {
    const text = `before ${SECRET} after`;
    const mask = maskSecrets([SECRET]);
    for (let cut = 1; cut < text.length; cut += 1) {
      const m = mask.stream();
      const out = m.push(text.slice(0, cut)) + m.push(text.slice(cut)) + m.flush();
      assert.equal(out, "before *** after", `split at ${cut}`);
    }
  });

  it("holds back only a short tail, and a value in the last chunk is found at flush", () => {
    const m = maskSecrets([SECRET]).stream();
    let out = m.push("a".repeat(100));
    assert.ok(out.length >= 100 - 60, "most of the text goes out at once");
    out += m.push(SECRET.slice(0, 10));
    out += m.push(SECRET.slice(10));
    out += m.flush();
    assert.equal(out, `${"a".repeat(100)}***`);
  });

  it("masks the base64 and url-encoded forms", () => {
    const value = "pa ss/wo+rd=&x-9";
    const mask = maskSecrets([value]);
    for (const f of forms(value)) assert.equal(mask(`x ${f} y`), "x *** y", f);
    const m = mask.stream();
    const b64 = Buffer.from(value).toString("base64");
    assert.equal(m.push(`k=${b64.slice(0, 5)}`) + m.push(`${b64.slice(5)}&`) + m.flush(), "k=***&");
  });

  it("refuses a secret shorter than 4 characters, naming it and not the value", () => {
    assert.throws(
      () => resolveSecrets([{ name: "PIN", from: "PIN", required: true }], { env: { PIN: "ab1" } }),
      (e: unknown) => e instanceof Error && /PIN/.test(e.message) && /shorter than 4/.test(e.message) && !e.message.includes("ab1"),
    );
  });

  it("up refuses a short secret before any API call", async () => {
    await assert.rejects(sandboxUp(fx.client, upOptions({ spec: specOf({ secrets: ["PIN"] }), secretValues: { PIN: "123" } })), /shorter than 4/);
    assert.deepEqual(fx.requests, []);
  });

  it("output that arrives in pieces is masked as it streams out of a command", async () => {
    const out: string[] = [];
    const spec = specOf({ secrets: ["TOKEN"], create: `printf '%s' '${SECRET.slice(0, 9)}'; sleep 0.4; printf '%s\\n' '${SECRET.slice(9)}'` });
    await sandboxUp(fx.client, upOptions({ spec, secretValues: { TOKEN: SECRET }, onOutput: (o) => out.push(o.text) }));
    assert.ok(!out.join("").includes(SECRET), "the reassembled output holds the secret");
    assert.ok(out.join("").includes("***"));
  });

  it("is masked before the error text is cut to its last 2000 characters", async () => {
    // The last 2000 characters of this stderr begin in the middle of the value.
    const script = `head -c 3000 /dev/zero | tr '\\0' A >&2; printf '%s' '${SECRET}' >&2; head -c 1990 /dev/zero | tr '\\0' B >&2; exit 5`;
    let message = "";
    try {
      await sandboxUp(fx.client, upOptions({ spec: specOf({ secrets: ["TOKEN"], create: script }), secretValues: { TOKEN: SECRET } }));
    } catch (err) {
      message = String((err as Error).message);
    }
    assert.match(message, /exit code 5/);
    assert.ok(!message.includes(SECRET.slice(-10)), "a piece of the value is in the error text");
  });
});

describe("a secret named like an Object method", () => {
  it("is missing when no value is given, not found on the prototype", async () => {
    await assert.rejects(
      sandboxUp(fx.client, upOptions({ spec: specOf({ secrets: ["toString"] }), secretValues: {} })),
      /Required secrets have no value: toString/,
    );
    assert.deepEqual(fx.requests, []);
  });

  it("resolveSecrets returns values with no prototype, so a name like __proto__ is an entry", () => {
    const r = resolveSecrets([{ name: "__proto__", from: "PV", required: true }], { env: { PV: "value-1234" } });
    assert.equal(Object.getPrototypeOf(r.values), null);
    assert.deepEqual(Object.keys(r.values), ["__proto__"]);
  });
});

describe("a spec file that is too big or has too many keys", () => {
  it("is refused fast, without the quadratic cost of a unique-key check", () => {
    const text = Array.from({ length: 20_000 }, (_, i) => `k${i}: 1`).join("\n");
    assert.ok(text.length < 256 * 1024);
    // Count the work instead of timing it: how often a parsed scalar's value is read. The library's
    // own unique-key check compares every key with every other one (200 million comparisons here);
    // a linear check reads each scalar a few times.
    const values = new WeakMap<object, unknown>();
    let reads = 0;
    Object.defineProperty(Scalar.prototype, "value", {
      configurable: true,
      get() {
        reads += 1;
        return values.get(this);
      },
      set(value: unknown) {
        values.set(this, value);
      },
    });
    try {
      assert.throws(() => parseSpecText(text), /too many/);
    } finally {
      delete (Scalar.prototype as { value?: unknown }).value;
    }
    assert.ok(reads >= 20_000, `the count saw ${reads} reads, so it no longer watches the parser`);
    assert.ok(reads < 200_000, `${reads} reads of a scalar value for 20000 keys`);
  });

  it("is refused over 256 KB", () => {
    assert.throws(() => parseSpecText(`version: 1\n# ${"x".repeat(270_000)}\n`), /256 KB/);
  });

  it("still names a repeated key and its line", () => {
    assert.throws(() => parseSpecText("version: 1\nenv:\n  A: x\n  A: y\n"), /unique.*"A".*line 4/);
  });
});

describe("a failure that cannot delete the new Cube", () => {
  it("mentions a deadline only when the Cube has one", async () => {
    fx.failDelete = true;
    const forever = await sandboxUp(fx.client, upOptions({ spec: specOf({ ttl: null, create: "exit 1" }) })).catch((e: unknown) => e as Error);
    assert.ok(forever instanceof SandboxUpError);
    assert.match(forever.message, /bills until you delete it\./);
    assert.ok(!/deadline/.test(forever.message));
    fx.cubes.clear();
    const timed = await sandboxUp(fx.client, upOptions({ spec: specOf({ ttl: "2h", create: "exit 1" }) })).catch((e: unknown) => e as Error);
    assert.match((timed as Error).message, /or its deadline passes/);
  });
});

describe("interrupting up", () => {
  it("deletes the Cube this run made, and says it was interrupted", async () => {
    const controller = new AbortController();
    const run = sandboxUp(fx.client, upOptions({ spec: specOf({ ready: "false", timeouts: { ready: "60s" } }), signal: controller.signal }));
    setTimeout(() => controller.abort(), 1500);
    await assert.rejects(run, (err: unknown) => err instanceof SandboxUpError && err.deleted === true && /Interrupted/.test(err.message));
    assert.equal(fx.requests.filter((r) => r.method === "DELETE").length, 1);
  });

  it("keeps the Cube when keepOnFailure is set, and says so", async () => {
    const controller = new AbortController();
    const run = sandboxUp(fx.client, upOptions({ spec: specOf({ ready: "false", timeouts: { ready: "60s" } }), signal: controller.signal, keepOnFailure: true }));
    setTimeout(() => controller.abort(), 1500);
    await assert.rejects(run, (err: unknown) => err instanceof SandboxUpError && err.deleted === false && /kept/.test(err.message));
    assert.ok(!fx.requests.some((r) => r.method === "DELETE"));
  });

  it("never deletes a Cube it only found", async () => {
    fx.addCube({ name: "demo", labels: owned("demo") });
    const controller = new AbortController();
    const run = sandboxUp(fx.client, upOptions({ spec: specOf({ ready: "false", timeouts: { ready: "60s" } }), signal: controller.signal }));
    setTimeout(() => controller.abort(), 1500);
    await assert.rejects(run, SandboxUpError);
    assert.ok(!fx.requests.some((r) => r.method === "DELETE"));
  });

  it("a signal that is already aborted stops before any API call", async () => {
    const controller = new AbortController();
    controller.abort();
    await assert.rejects(sandboxUp(fx.client, upOptions({ spec: specOf(), signal: controller.signal })), /Interrupted/);
    assert.deepEqual(fx.requests, []);
  });
});

describe("status that must not run a spec's command", () => {
  it("with runReadyCommands false it checks ports and a port ready, and never runs the ready command", async () => {
    await sandboxUp(fx.client, upOptions({ spec: specOf() }));
    fx.commands.length = 0;
    const spec = specOf({ ready: 'touch "$HOME/ran-ready"', ports: [1] });
    const s = await sandboxStatus(fx.client, { spaceId: fx.spaceId, name: "demo", ssh: { privateKey: fx.privateKey }, spec, runReadyCommands: false });
    assert.equal(s.checks, "done");
    assert.equal(s.ready, null);
    assert.ok(s.notes.some((n) => /ready was not checked/.test(n)));
    assert.equal(s.ports?.[0]?.listening, false);
    assert.ok(!fx.commands.some((c) => c.includes("ran-ready")));
  });

  it("never logs in to, or runs a ready command on, a Cube that this key did not make (a label set by hand)", async () => {
    fx.addCube({ name: "demo", labels: { sandbox: "demo" } });
    const spec = specOf({ ready: 'touch "$HOME/ran-ready"', ports: [1] });
    const s = await sandboxStatus(fx.client, { spaceId: fx.spaceId, name: "demo", ssh: { privateKey: fx.privateKey }, spec });
    assert.equal(s.checks, "skipped");
    assert.equal(s.ready, null);
    assert.ok(s.notes.some((n) => /sandbox-id/.test(n) && /nothing was logged in/.test(n)), s.notes.join(" | "));
    assert.deepEqual(fx.commands, [], "no SSH command at all");
    assert.ok(!fx.requests.some((r) => r.url.endsWith("/ssh")), "not even the SSH info was asked for");
  });

  it("with two Cubes under the label, the checks go to the one this key made", async () => {
    fx.addCube({ name: "copy", labels: { sandbox: "demo" } });
    fx.addCube({ name: "real", labels: owned("demo", "cube_2") });
    const spec = specOf({ ports: [1] });
    const s = await sandboxStatus(fx.client, { spaceId: fx.spaceId, name: "demo", ssh: { privateKey: fx.privateKey }, spec });
    assert.equal(s.checks, "done");
    assert.ok(fx.requests.some((r) => r.url.endsWith("/cube_2/ssh")));
    assert.ok(!fx.requests.some((r) => r.url.endsWith("/cube_1/ssh")));
  });
});

describe("a Cube that up made but could not read back or bind", () => {
  it("is deleted when the read-back after the create fails, and the error says so", async () => {
    fx.failGet = 1;
    await assert.rejects(
      sandboxUp(fx.client, upOptions({ spec: specOf() })),
      (err: unknown) => err instanceof SandboxUpError && err.phase === "create-cube" && err.deleted === true && /could not be read back/.test(err.message),
    );
    assert.equal(fx.requests.filter((r) => r.method === "DELETE").length, 1);
    assert.deepEqual(fx.commands, []);
  });

  it("says how to remove it when the delete fails too", async () => {
    fx.failGet = 1;
    fx.failDelete = true;
    await assert.rejects(
      sandboxUp(fx.client, upOptions({ spec: specOf() })),
      (err: unknown) => err instanceof SandboxUpError && err.deleted === false && /sandbox down removes it/.test(err.message),
    );
  });

  it("down, given the key, removes a Cube left with sandbox-run and no sandbox-id once it is 15 minutes old, and not before", async () => {
    fx.failRelabel = true;
    await assert.rejects(sandboxUp(fx.client, upOptions({ spec: specOf(), keepOnFailure: true })), SandboxUpError);
    const left = fx.cubes.get("cube_1");
    assert.ok(left?.labels["sandbox-run"] && !left.labels["sandbox-id"], "the bind failed, so the Cube has only the run label");
    // Too new: it may still be being bound by a run that is alive.
    await assert.rejects(
      sandboxDown(fx.client, { spaceId: fx.spaceId, name: "demo", ssh: key() }),
      (err: unknown) => err instanceof SandboxDownError && err.reason === "not-owned",
    );
    left.createdAt = new Date(Date.now() - 16 * 60_000).toISOString();
    const r = await sandboxDown(fx.client, { spaceId: fx.spaceId, name: "demo", ssh: key() });
    assert.deepEqual(r.cubes, [{ id: "cube_1", action: "delete" }]);
  });

  it("an old Cube with a run label is still not touched when it carries another key's sandbox-id, or no run label", async () => {
    const old = new Date(Date.now() - 60 * 60_000).toISOString();
    fx.addCube({ name: "a", labels: { sandbox: "demo", "sandbox-id": sandboxOwnerId(fx.spaceId, "demo", "other key", "cube_1"), "sandbox-run": "x" }, createdAt: old });
    await assert.rejects(sandboxDown(fx.client, { spaceId: fx.spaceId, name: "demo", ssh: key() }), (e: unknown) => e instanceof SandboxDownError && e.reason === "not-owned");
    fx.cubes.clear();
    fx.addCube({ name: "b", labels: { sandbox: "demo" }, createdAt: old });
    await assert.rejects(sandboxDown(fx.client, { spaceId: fx.spaceId, name: "demo", ssh: key() }), (e: unknown) => e instanceof SandboxDownError && e.reason === "not-owned");
    assert.deepEqual(changes(), []);
  });

  it("the bind keeps a label that another tool added after the create, and drops only sandbox-run", async () => {
    fx.afterCreate = (cube) => {
      cube.labels = { ...cube.labels, "added-by": "another-tool" };
    };
    const r = await sandboxUp(fx.client, upOptions({ spec: specOf({ labels: { team: "x" } }) }));
    const labels = fx.cubes.get(r.cubeId)?.labels;
    assert.deepEqual(labels, { team: "x", "added-by": "another-tool", sandbox: "demo", "sandbox-id": sandboxOwnerId(fx.spaceId, "demo", fx.privateKey, r.cubeId) });
  });
});

describe("waiting for a Cube another run is still binding", () => {
  it("found by the list, it is waited for and then adopted once the bind has happened", async () => {
    fx.addCube({ name: "demo", labels: { sandbox: "demo", "sandbox-run": "other-run" } });
    setTimeout(() => {
      const c = fx.cubes.get("cube_1");
      if (c) c.labels = owned("demo", "cube_1");
    }, 200);
    const r = await sandboxUp(fx.client, upOptions({ spec: specOf(), ownershipWaitMs: 5000 }));
    assert.deepEqual([r.created, r.cubeId], [false, "cube_1"]);
    assert.ok(!fx.requests.some((q) => q.method !== "GET" && !q.url.endsWith("/cube_1/wake")), "nothing was changed");
  });
});

describe("a Cube that is powered off", () => {
  it("down --stop refuses one that would delete itself, and changes nothing", async () => {
    fx.addCube({ name: "demo", labels: owned("demo"), deleteWhenStopped: true });
    await assert.rejects(
      sandboxDown(fx.client, { spaceId: fx.spaceId, name: "demo", stop: true, ssh: key() }),
      (err: unknown) => err instanceof SandboxDownError && err.reason === "delete-when-stopped" && /deleteWhenStopped/.test(err.message),
    );
    assert.deepEqual(changes(), []);
    assert.ok(fx.cubes.has("cube_1"), "it was not powered off (which would have deleted it)");
  });

  it("down --stop says a Cube is already stopped instead of reporting a stop that did not happen", async () => {
    fx.addCube({ name: "demo", labels: owned("demo"), state: "stopped" });
    const r = await sandboxDown(fx.client, { spaceId: fx.spaceId, name: "demo", stop: true, ssh: key() });
    assert.deepEqual(r.cubes, [{ id: "cube_1", action: "already-stopped" }]);
    assert.deepEqual(changes(), []);
  });

  it("down --stop powers a running Cube off and records it", async () => {
    fx.addCube({ name: "demo", labels: owned("demo") });
    const r = await sandboxDown(fx.client, { spaceId: fx.spaceId, name: "demo", stop: true, ssh: key() });
    assert.deepEqual(r.cubes, [{ id: "cube_1", action: "stop" }]);
    assert.deepEqual(changes().map((c) => `${c.method} ${c.url.replace(`/api/v1/spaces/${fx.spaceId}`, "")}`), ["POST /cubes/cube_1/power-off"]);
  });
});

describe("a Cube deleted while it boots", () => {
  it("is reported as gone, not as one that could not be deleted", async () => {
    // GET 1 is the read-back after the create; GET 2 is the first boot poll, which answers 404 (the Cube is gone).
    fx.failGet404After = 2;
    await assert.rejects(
      sandboxUp(fx.client, upOptions({ spec: specOf() })),
      (err: unknown) => err instanceof SandboxUpError && /went away while it was starting/.test(err.message) && !/could not be deleted/.test(err.message) && err.deleted === true,
    );
  });
});

describe("a ready timeout with no milliseconds value", () => {
  it("fails at once instead of waiting forever", async () => {
    // validateSpec refuses this, but a spec can be built by hand or come from another port.
    const spec = specOf({ ready: "true" });
    spec.timeoutsMs = { ...spec.timeoutsMs, ready: undefined as unknown as number };
    const t0 = Date.now();
    await assert.rejects(sandboxUp(fx.client, upOptions({ spec })), /ready timeout is not a usable duration/);
    assert.ok(Date.now() - t0 < 10_000, `took ${Date.now() - t0} ms`);
  });
});

describe("the owner id does not depend on how the key file was saved", () => {
  const vectors = JSON.parse(readFileSync(join(import.meta.dirname, "..", "spec", "vectors.json"), "utf8")) as {
    ownerId: { cases: { name: string; key: string; spaceId: string; sandbox: string; cubeId: string; id: string }[] };
  };
  for (const c of vectors.ownerId.cases) {
    it(`vector: ${c.name}`, () => {
      assert.equal(sandboxOwnerId(c.spaceId, c.sandbox, c.key, c.cubeId), c.id);
      assert.equal(sandboxOwnerId(c.spaceId, c.sandbox, Buffer.from(c.key), c.cubeId), c.id, "the same as bytes");
    });
  }

  it("another key, another name or another Cube gives another id", () => {
    const base = vectors.ownerId.cases[0] as (typeof vectors.ownerId.cases)[number];
    const id = sandboxOwnerId(base.spaceId, base.sandbox, base.key, base.cubeId);
    assert.notEqual(id, sandboxOwnerId(base.spaceId, base.sandbox, base.key.replace("b3Bl", "b3Bm"), base.cubeId));
    assert.notEqual(id, sandboxOwnerId(base.spaceId, "other", base.key, base.cubeId));
    assert.notEqual(id, sandboxOwnerId(base.spaceId, base.sandbox, base.key, "cube_2"));
    assert.notEqual(id, sandboxOwnerId("space_2", base.sandbox, base.key, base.cubeId));
  });
});
