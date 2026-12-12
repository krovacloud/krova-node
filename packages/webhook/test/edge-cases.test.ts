import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { test } from "node:test";
import {
  DEFAULT_TOLERANCE_SECONDS,
  KrovaWebhookError,
  krovaWebhook,
  verifyKrovaRequest,
  verifyKrovaWebhook,
  verifyKrovaWebhookOrThrow,
} from "../src/index.js";

const SECRET = "whsec_edge_cases";
const NOW = 1_700_000_000;

function sign(body: string | Buffer, secret: string, timestamp: number): string {
  const sig = createHmac("sha256", secret).update(`${timestamp}.`).update(body).digest("hex");
  return `t=${timestamp},v1=${sig}`;
}

test("the default tolerance is five minutes, and one second past it is a replay", () => {
  assert.equal(DEFAULT_TOLERANCE_SECONDS, 300);
  const body = "{}";
  const ok = verifyKrovaWebhook({ payload: body, signature: sign(body, SECRET, NOW - 300), secret: SECRET, now: NOW });
  assert.equal(ok.valid, true);
  const late = verifyKrovaWebhook({ payload: body, signature: sign(body, SECRET, NOW - 301), secret: SECRET, now: NOW });
  assert.equal(late.valid, false);
  assert.equal(late.reason, "timestamp_out_of_tolerance");
});

test("toleranceSeconds 0 accepts only the exact second", () => {
  const body = "{}";
  const exact = verifyKrovaWebhook({ payload: body, signature: sign(body, SECRET, NOW), secret: SECRET, now: NOW, toleranceSeconds: 0 });
  assert.equal(exact.valid, true);
  const off = verifyKrovaWebhook({ payload: body, signature: sign(body, SECRET, NOW - 1), secret: SECRET, now: NOW, toleranceSeconds: 0 });
  assert.equal(off.valid, false);
  assert.equal(off.reason, "timestamp_out_of_tolerance");
});

test("failures carry the parsed timestamp once the header parsed, and none before", () => {
  const body = "{}";
  const stale = verifyKrovaWebhook({ payload: body, signature: sign(body, SECRET, NOW - 1000), secret: SECRET, now: NOW });
  assert.equal(stale.valid === false && stale.timestamp, NOW - 1000);
  const forged = verifyKrovaWebhook({ payload: body, signature: sign(body, "other", NOW), secret: SECRET, now: NOW });
  assert.equal(forged.valid === false && forged.timestamp, NOW);
  const malformed = verifyKrovaWebhook({ payload: body, signature: "nope", secret: SECRET, now: NOW });
  assert.equal(malformed.valid, false);
  assert.equal(malformed.timestamp, undefined);
});

test("the timestamp is checked before the signature, so a stale forgery reports the replay", () => {
  const result = verifyKrovaWebhook({ payload: "{}", signature: `t=${NOW - 9999},v1=${"0".repeat(64)}`, secret: SECRET, now: NOW });
  assert.equal(result.reason, "timestamp_out_of_tolerance");
});

test("a Uint8Array payload verifies the same as the string and the Buffer", () => {
  const body = "{\"note\":\"caf\u00e9 \u2713 \ud83d\ude80\"}";
  const signature = sign(body, SECRET, NOW);
  for (const payload of [body, Buffer.from(body, "utf8"), new Uint8Array(Buffer.from(body, "utf8"))]) {
    assert.equal(verifyKrovaWebhook({ payload, signature, secret: SECRET, now: NOW }).valid, true);
  }
});

test("a body re-serialized with different whitespace does not verify", () => {
  const raw = "{\"a\":1,\"b\":2}";
  const signature = sign(raw, SECRET, NOW);
  const pretty = JSON.stringify(JSON.parse(raw), null, 2);
  const result = verifyKrovaWebhook({ payload: pretty, signature, secret: SECRET, now: NOW });
  assert.equal(result.reason, "invalid_signature");
});

test("a v1 value of the right length that is not hex is rejected, not thrown on", () => {
  const result = verifyKrovaWebhook({ payload: "{}", signature: `t=${NOW},v1=${"z".repeat(64)}`, secret: SECRET, now: NOW });
  assert.equal(result.valid, false);
  assert.equal(result.reason, "invalid_signature");
});

test("a v1 value with extra characters appended is rejected", () => {
  const body = "{}";
  const result = verifyKrovaWebhook({ payload: body, signature: `${sign(body, SECRET, NOW)}00`, secret: SECRET, now: NOW });
  assert.equal(result.reason, "invalid_signature");
});

test("a signature made for another timestamp does not verify under this one", () => {
  const body = "{}";
  const other = sign(body, SECRET, NOW - 5).split("v1=")[1];
  const result = verifyKrovaWebhook({ payload: body, signature: `t=${NOW},v1=${other}`, secret: SECRET, now: NOW });
  assert.equal(result.reason, "invalid_signature");
});

test("an empty secret never verifies a signature made with a real one", () => {
  const body = "{}";
  const result = verifyKrovaWebhook({ payload: body, signature: sign(body, SECRET, NOW), secret: "", now: NOW });
  assert.equal(result.reason, "invalid_signature");
});

test("a header with whitespace around the fields still parses", () => {
  const body = "{}";
  const [t, v1] = sign(body, SECRET, NOW).split(",");
  const result = verifyKrovaWebhook({ payload: body, signature: ` ${t} , ${v1} `, secret: SECRET, now: NOW });
  assert.equal(result.valid, true);
});

test("verifyKrovaWebhookOrThrow throws a KrovaWebhookError whose message defaults to the reason", () => {
  assert.throws(
    () => verifyKrovaWebhookOrThrow({ payload: "{}", signature: "", secret: SECRET, now: NOW }),
    (err: unknown) => {
      assert.ok(err instanceof KrovaWebhookError);
      assert.ok(err instanceof Error);
      assert.equal(err.name, "KrovaWebhookError");
      assert.equal(err.reason, "malformed_header");
      assert.equal(err.message, "malformed_header");
      return true;
    },
  );
});

test("verifyKrovaRequest uses the first value of a repeated header and ignores a missing event", () => {
  const body = "{}";
  const result = verifyKrovaRequest({
    payload: body,
    headers: { "X-Krova-Signature": [sign(body, SECRET, NOW), "t=1,v1=00"], "x-krova-delivery": ["dlv_1", "dlv_2"] },
    secret: SECRET,
    toleranceSeconds: Number.MAX_SAFE_INTEGER,
  });
  assert.equal(result.valid, true);
  if (result.valid) {
    assert.equal(result.delivery, "dlv_1");
    assert.equal("event" in result, false);
  }
});

test("verifyKrovaRequest accepts any object with a get(name) method", () => {
  const body = "{}";
  const seen: string[] = [];
  const headers = {
    get(name: string): string | null {
      seen.push(name);
      return name === "x-krova-signature" ? sign(body, SECRET, NOW) : null;
    },
  };
  const result = verifyKrovaRequest({ payload: body, headers, secret: SECRET, toleranceSeconds: Number.MAX_SAFE_INTEGER });
  assert.equal(result.valid, true);
  assert.ok(seen.includes("x-krova-signature"));
});

test("verifyKrovaRequest returns the failure reason and timestamp for a replay", () => {
  const body = "{}";
  const result = verifyKrovaRequest({ payload: body, headers: { "x-krova-signature": sign(body, SECRET, 1_000) }, secret: SECRET });
  assert.equal(result.valid, false);
  if (!result.valid) {
    assert.equal(result.reason, "timestamp_out_of_tolerance");
    assert.equal(result.timestamp, 1_000);
  }
});

// --- Express middleware ----------------------------------------------------

function run(req: { body: unknown; headers: Record<string, string | string[] | undefined> }, secret = SECRET, toleranceSeconds?: number) {
  const state: { code?: number; body?: unknown; next: number } = { next: 0 };
  const res = {
    status(code: number) {
      state.code = code;
      return res;
    },
    json(body: unknown) {
      state.body = body;
      return res;
    },
  };
  krovaWebhook({ secret, ...(toleranceSeconds === undefined ? {} : { toleranceSeconds }) })(req as never, res as never, () => {
    state.next += 1;
  });
  return state;
}

test("express middleware accepts a string body and a Uint8Array body", () => {
  const body = "{\"ok\":true}";
  const now = Math.floor(Date.now() / 1000);
  const headers = { "x-krova-signature": sign(body, SECRET, now) };
  assert.equal(run({ body, headers }).next, 1);
  assert.equal(run({ body: new Uint8Array(Buffer.from(body)), headers }).next, 1);
});

test("express middleware fails closed on a missing body, as an invalid signature", () => {
  const now = Math.floor(Date.now() / 1000);
  for (const body of [undefined, null]) {
    const state = run({ body, headers: { "x-krova-signature": sign("{}", SECRET, now) } });
    assert.equal(state.next, 0);
    assert.equal(state.code, 401);
    assert.deepEqual(state.body, { error: "invalid_signature" });
  }
});

test("express middleware refuses a parsed array body with raw_body_required", () => {
  const now = Math.floor(Date.now() / 1000);
  const state = run({ body: [], headers: { "x-krova-signature": sign("[]", SECRET, now) } });
  assert.equal(state.next, 0);
  assert.equal(state.code, 401);
  assert.equal((state.body as { error: string }).error, "raw_body_required");
});

test("express middleware honors toleranceSeconds and answers timestamp_out_of_tolerance", () => {
  const body = "{}";
  const now = Math.floor(Date.now() / 1000);
  const headers = { "x-krova-signature": sign(body, SECRET, now - 60) };
  assert.equal(run({ body, headers }).next, 1, "within the default five minutes");
  const strict = run({ body, headers }, SECRET, 10);
  assert.equal(strict.next, 0);
  assert.equal(strict.code, 401);
  assert.deepEqual(strict.body, { error: "timestamp_out_of_tolerance" });
});

test("express middleware attaches no event or delivery key when those headers are absent", () => {
  const body = "{}";
  const now = Math.floor(Date.now() / 1000);
  const req: { body: unknown; headers: Record<string, string>; krovaWebhook?: object } = {
    body,
    headers: { "x-krova-signature": sign(body, SECRET, now) },
  };
  assert.equal(run(req).next, 1);
  assert.deepEqual(Object.keys(req.krovaWebhook ?? {}), ["timestamp"]);
});
