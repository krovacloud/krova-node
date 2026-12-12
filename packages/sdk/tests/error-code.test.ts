import assert from "node:assert/strict";
import { test } from "node:test";
import { KrovaError, krovaErrorFrom } from "../src/index.js";

function failing(status: number, headers: Record<string, string> = {}, statusText = ""): Response {
  return new Response(null, { status, statusText, headers });
}

test("krovaErrorFrom reads a flat body code", () => {
  const err = krovaErrorFrom(failing(409), { error: "Nope.", code: "some_code" });
  assert.ok(err instanceof KrovaError);
  assert.equal(err.message, "Nope.");
  assert.equal(err.code, "some_code");
  assert.deepEqual(err.body, { error: "Nope.", code: "some_code" });
});

test("krovaErrorFrom reads a nested error.code and error.message", () => {
  const err = krovaErrorFrom(failing(409), {
    error: { code: "termination_protected", message: "Termination protection is on." },
  });
  assert.equal(err.message, "Termination protection is on.");
  assert.equal(err.code, "termination_protected");
  // Only the flat shape is carried on `body`.
  assert.equal(err.body, undefined);
});

test("krovaErrorFrom lets the X-Error-Code header win over the body", () => {
  const flat = krovaErrorFrom(failing(400, { "x-error-code": "from_header" }), {
    error: "Bad.",
    code: "from_body",
  });
  assert.equal(flat.code, "from_header");
  const nested = krovaErrorFrom(failing(400, { "x-error-code": "from_header" }), {
    error: { code: "from_body", message: "Bad." },
  });
  assert.equal(nested.code, "from_header");
});

test("krovaErrorFrom leaves code undefined when neither header nor body has one", () => {
  const flat = krovaErrorFrom(failing(500), { error: "Boom." });
  assert.equal(flat.code, undefined);
  assert.equal(flat.message, "Boom.");
  const nested = krovaErrorFrom(failing(500), { error: { message: "Boom." } });
  assert.equal(nested.code, undefined);
  assert.equal(nested.message, "Boom.");
  const empty = krovaErrorFrom(failing(502, {}, "Bad Gateway"), null);
  assert.equal(empty.code, undefined);
  assert.equal(empty.message, "Bad Gateway");
});

test("krovaErrorFrom ignores a non-string code", () => {
  assert.equal(krovaErrorFrom(failing(400), { error: "x", code: 7 }).code, undefined);
  assert.equal(krovaErrorFrom(failing(400), { error: { code: 7, message: "x" } }).code, undefined);
});

test("real shape: pausing an already paused Cube carries code already_paused", () => {
  // Body the API sends for POST /cubes/{id}/pause on a paused Cube
  // (krova-cloud lib/cube-actions/pause.ts, spread by the pause route).
  const err = krovaErrorFrom(failing(409, { "x-request-id": "req_1" }), {
    error: "Cube is already paused.",
    code: "already_paused",
  });
  assert.equal(err.status, 409);
  assert.equal(err.message, "Cube is already paused.");
  assert.equal(err.code, "already_paused");
  assert.equal(err.requestId, "req_1");
});
