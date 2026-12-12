import assert from "node:assert/strict";
import { test } from "node:test";

import { assertMaxOutputBytes, DEFAULT_MAX_OUTPUT_BYTES, truncateText } from "../src/truncate.js";

test("text at or under the cap is returned untouched", () => {
  assert.deepEqual(truncateText("abcde", 5), { text: "abcde", truncated: false, omittedBytes: 0 });
  assert.deepEqual(truncateText("", 1), { text: "", truncated: false, omittedBytes: 0 });
});

test("the cap counts UTF-8 bytes, not characters", () => {
  // Each of these is 3 bytes, so 3 characters are 9 bytes.
  assert.equal(truncateText("\u20ac\u20ac\u20ac", 9).truncated, false);
  assert.equal(truncateText("\u20ac\u20ac\u20ac", 8).truncated, true);
});

test("a cut inside a multi-byte character steps back to the character start and counts those bytes as omitted", () => {
  // "a" + euro sign (3 bytes) = 4 bytes; a cap of 3 lands inside the euro sign.
  const out = truncateText("a\u20ac", 3);
  assert.equal(out.truncated, true);
  assert.equal(out.omittedBytes, 3);
  assert.equal(out.text, "a\n[truncated: 3 more bytes omitted]");
  assert.ok(!out.text.includes("\ufffd"), "no replacement character from a split sequence");
});

test("a four-byte character is dropped whole when the cap falls inside it", () => {
  const rocket = "\ud83d\ude80";
  for (const cap of [1, 2, 3]) {
    const out = truncateText(rocket, cap);
    assert.equal(out.omittedBytes, 4, `cap ${cap}`);
    assert.equal(out.text, "\n[truncated: 4 more bytes omitted]", `cap ${cap}`);
  }
});

test("the omitted count is exact for plain text", () => {
  const out = truncateText("x".repeat(100), 10);
  assert.equal(out.omittedBytes, 90);
  assert.equal(out.text, `${"x".repeat(10)}\n[truncated: 90 more bytes omitted]`);
});

test("assertMaxOutputBytes accepts positive safe integers only", () => {
  assert.doesNotThrow(() => assertMaxOutputBytes(1));
  assert.doesNotThrow(() => assertMaxOutputBytes(DEFAULT_MAX_OUTPUT_BYTES));
  for (const bad of [
    0,
    -1,
    1.5,
    Number.NaN,
    Number.POSITIVE_INFINITY,
    Number.MAX_SAFE_INTEGER + 1,
  ]) {
    assert.throws(() => assertMaxOutputBytes(bad), RangeError, String(bad));
  }
});
