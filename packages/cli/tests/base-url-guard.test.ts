import assert from "node:assert/strict";
import { test } from "node:test";

import { assertSafeBaseUrl } from "../src/lib/base-url.js";
import { makeClient } from "../src/lib/client.js";
import { type Config, resolve } from "../src/lib/config.js";
import { buildProgram } from "../src/program.js";

// The CLI sends the API key in every request, so it holds a base URL to the same rule as the
// SDK's client: https, or http only to a loopback host, unless --allow-insecure-base-url says so.

const cfg: Config = { contexts: [] };

test("assertSafeBaseUrl accepts https and http to a loopback host", () => {
  for (const url of [
    "https://krova.cloud/api/v1",
    "http://localhost:3007/api/v1",
    "http://127.0.0.1:8080/api/v1",
    "http://[::1]:3000/api/v1",
  ]) {
    assert.doesNotThrow(() => assertSafeBaseUrl(url), url);
  }
});

test("assertSafeBaseUrl refuses http to another host, naming only the scheme and host", () => {
  assert.throws(
    () => assertSafeBaseUrl("http://admin:hunter2@krova.internal/api/v1"),
    (err: unknown) => {
      const message = (err as Error).message;
      assert.match(message, /http:\/\/krova\.internal/);
      assert.match(message, /--allow-insecure-base-url/);
      assert.doesNotMatch(message, /hunter2|admin/);
      return true;
    },
  );
});

test("assertSafeBaseUrl refuses a value with no scheme or another scheme", () => {
  for (const url of ["krova.cloud", "not a url", "ftp://krova.cloud/api/v1"]) {
    assert.throws(() => assertSafeBaseUrl(url, true), /base URL/i, url);
  }
});

test("--allow-insecure-base-url permits http to another host", () => {
  assert.doesNotThrow(() => assertSafeBaseUrl("http://krova.internal/api/v1", true));
});

test("resolve refuses a cleartext base URL from the flag, KROVA_BASE_URL or a context", () => {
  assert.throws(() => resolve(cfg, { baseUrl: "http://krova.internal" }), /--allow-insecure-base-url/);
  const saved = process.env.KROVA_BASE_URL;
  process.env.KROVA_BASE_URL = "http://krova.internal";
  try {
    assert.throws(() => resolve(cfg, {}), /--allow-insecure-base-url/);
  } finally {
    if (saved === undefined) delete process.env.KROVA_BASE_URL;
    else process.env.KROVA_BASE_URL = saved;
  }
  const inContext: Config = {
    contexts: [{ name: "lab", apiKey: "kro_x", spaceId: "space_1", baseUrl: "http://krova.internal" }],
    currentContext: "lab",
  };
  assert.throws(() => resolve(inContext, {}), /--allow-insecure-base-url/);
});

test("resolve keeps a loopback http URL, and the allow flag lifts the refusal", () => {
  assert.equal(resolve(cfg, { baseUrl: "http://127.0.0.1:3000" }).baseUrl, "http://127.0.0.1:3000/api/v1");
  const lifted = resolve(cfg, { baseUrl: "http://krova.internal", allowInsecureBaseUrl: true });
  assert.equal(lifted.baseUrl, "http://krova.internal/api/v1");
  assert.equal(lifted.allowInsecureBaseUrl, true);
});

test("makeClient passes the allow flag on to the SDK", () => {
  const res = resolve(cfg, { apiKey: "kro_x", baseUrl: "http://krova.internal", allowInsecureBaseUrl: true });
  assert.equal(makeClient(res).baseUrl, "http://krova.internal/api/v1");
});

test("every command takes --allow-insecure-base-url", () => {
  const program = buildProgram();
  assert.ok(program.commands.every((c) => c.options.some((o) => o.long === "--allow-insecure-base-url")));
});
