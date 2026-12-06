import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, it } from "node:test";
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
const owned = (name: string): Record<string, string> => ({ sandbox: name, "sandbox-id": sandboxOwnerId(fx.spaceId, name, fx.privateKey) });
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

describe("a Cube that only carries the label sandbox=<name>", () => {
  it("down refuses a protected Cube, for delete and for stop, and changes nothing", async () => {
    fx.addCube({ name: "demo", labels: owned("demo"), terminationProtection: true });
    await assert.rejects(
      sandboxDown(fx.client, { spaceId: fx.spaceId, name: "demo" }),
      (err: unknown) => err instanceof SandboxDownError && err.reason === "protected" && /termination protection/.test(err.message),
    );
    await assert.rejects(
      sandboxDown(fx.client, { spaceId: fx.spaceId, name: "demo", stop: true }),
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
    fx.addCube({ name: "demo", labels: { sandbox: "demo", "sandbox-id": sandboxOwnerId(fx.spaceId, "demo", "some other key") } });
    await assert.rejects(sandboxUp(fx.client, upOptions({ spec: specOf() })), /sandbox-id/);
    assert.deepEqual(fx.commands, []);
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
    fx.addCube({ name: "demo-copy", labels: { sandbox: "demo" } });
    await assert.rejects(
      sandboxDown(fx.client, { spaceId: fx.spaceId, name: "demo" }),
      (err: unknown) => err instanceof SandboxDownError && err.reason === "several" && err.cubeIds.length === 2,
    );
    assert.deepEqual(changes(), []);
  });

  it("with allMatching, down acts on every match but a protected one", async () => {
    fx.addCube({ name: "a", labels: owned("demo") });
    fx.addCube({ name: "b", labels: owned("demo") });
    fx.addCube({ name: "c", labels: owned("demo"), terminationProtection: true });
    const r = await sandboxDown(fx.client, { spaceId: fx.spaceId, name: "demo", allMatching: true });
    assert.deepEqual(r.cubes.map((c) => c.id).sort(), ["cube_1", "cube_2"]);
    assert.deepEqual(r.skipped, [{ id: "cube_3", reason: "protected" }]);
    assert.deepEqual(
      changes().map((c) => c.method + c.url.replace(`/api/v1/spaces/${fx.spaceId}`, "")).sort(),
      ["DELETE/cubes/cube_1", "DELETE/cubes/cube_2"],
    );
  });

  it("checks the label again on every Cube the API returns", async () => {
    fx.addCube({ name: "mine", labels: { sandbox: "demo" } });
    fx.addCube({ name: "other", labels: { sandbox: "other-name" } });
    fx.addCube({ name: "none", labels: {} });
    fx.ignoreLabelFilter = true;
    const found = await findSandboxCubes(fx.client, fx.spaceId, "demo");
    assert.deepEqual(found.map((c) => c.id), ["cube_1"]);
    const r = await sandboxDown(fx.client, { spaceId: fx.spaceId, name: "demo" });
    assert.deepEqual(r.cubes, [{ id: "cube_1", action: "delete" }]);
    assert.equal(changes().length, 1, "only the Cube that carries the label was touched");
  });

  it("the Cubes up makes carry sandbox-id, and a second up finds its own Cube again", async () => {
    const first = await sandboxUp(fx.client, upOptions({ spec: specOf() }));
    assert.equal(fx.cubes.get(first.cubeId)?.labels["sandbox-id"], sandboxOwnerId(fx.spaceId, "demo", fx.privateKey));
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
  it("send one Idempotency-Key, so the API makes one Cube", async () => {
    const spec = specOf();
    const both = await Promise.all([sandboxUp(fx.client, upOptions({ spec })), sandboxUp(fx.client, upOptions({ spec }))]);
    const keys = fx.requests.filter((r) => r.method === "POST" && r.url.endsWith("/cubes")).map((r) => String(r.headers["idempotency-key"]));
    assert.equal(keys.length, 2);
    assert.equal(keys[0], keys[1]);
    assert.equal(fx.cubes.size, 1);
    assert.equal(both[0].cubeId, both[1].cubeId);
  });

  it("send different keys for different requests", async () => {
    await sandboxUp(fx.client, upOptions({ spec: specOf() }));
    fx.cubes.clear();
    await sandboxUp(fx.client, upOptions({ spec: specOf({ resources: { vcpu: 4, ramGb: 8, diskGb: 40 } }) }));
    const keys = fx.requests.filter((r) => r.method === "POST" && r.url.endsWith("/cubes")).map((r) => String(r.headers["idempotency-key"]));
    assert.equal(keys.length, 2);
    assert.notEqual(keys[0], keys[1]);
  });

  it("up after down gets a new Cube, though the API would replay the old one for the same key", async () => {
    await sandboxUp(fx.client, upOptions({ spec: specOf() }));
    await sandboxDown(fx.client, { spaceId: fx.spaceId, name: "demo" });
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
    const t0 = Date.now();
    assert.throws(() => parseSpecText(text), /too many/);
    assert.ok(Date.now() - t0 < 1500, `took ${Date.now() - t0} ms`);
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
});
