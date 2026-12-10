import assert from "node:assert/strict";
import { test } from "node:test";

import { createClient, loadConfig } from "../src/config.js";

// A cleartext base URL to a host that is not loopback makes `new KrovaClient` throw, so the server
// needs a way to opt in: KROVA_ALLOW_INSECURE_BASE_URL.
const env = { KROVA_API_KEY: "kro_x" };

test("a cleartext base URL to a non-loopback host is refused by default", () => {
  const config = loadConfig({ ...env, KROVA_BASE_URL: "http://10.0.0.5:3000" });
  assert.equal(config.allowInsecureBaseUrl, false);
  assert.throws(() => createClient(config), /refusing http:\/\/10\.0\.0\.5/);
});

test("KROVA_ALLOW_INSECURE_BASE_URL=true lets it through", () => {
  const config = loadConfig({ ...env, KROVA_BASE_URL: "http://10.0.0.5:3000", KROVA_ALLOW_INSECURE_BASE_URL: "true" });
  assert.equal(config.allowInsecureBaseUrl, true);
  assert.equal(createClient(config).baseUrl, "http://10.0.0.5:3000/api/v1");
});

test("1, true and yes count as on, in any case; anything else is off", () => {
  for (const on of ["1", "true", "TRUE", " yes "]) {
    assert.equal(loadConfig({ ...env, KROVA_ALLOW_INSECURE_BASE_URL: on }).allowInsecureBaseUrl, true, on);
  }
  for (const off of ["", "0", "false", "no", "maybe", undefined]) {
    assert.equal(loadConfig({ ...env, KROVA_ALLOW_INSECURE_BASE_URL: off }).allowInsecureBaseUrl, false, String(off));
  }
});

test("a loopback http URL and an https URL need no opt-in", () => {
  assert.doesNotThrow(() => createClient(loadConfig({ ...env, KROVA_BASE_URL: "http://127.0.0.1:3007" })));
  assert.doesNotThrow(() => createClient(loadConfig({ ...env, KROVA_BASE_URL: "https://staging.example.com" })));
});
