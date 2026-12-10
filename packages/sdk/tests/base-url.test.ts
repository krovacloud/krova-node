import assert from "node:assert/strict";
import { test } from "node:test";
import { DEFAULT_BASE_URL, KrovaClient } from "../src/index.js";

const VAR = "KROVA_BASE_URL";

/** Run `fn` with `KROVA_BASE_URL` set to `value` (or unset for `undefined`), then restore it. */
function withEnv<T>(value: string | undefined, fn: () => T): T {
  const saved = process.env[VAR];
  if (value === undefined) delete process.env[VAR];
  else process.env[VAR] = value;
  try {
    return fn();
  } finally {
    if (saved === undefined) delete process.env[VAR];
    else process.env[VAR] = saved;
  }
}

const make = (baseUrl?: string) =>
  new KrovaClient({ apiKey: "kro_test", ...(baseUrl === undefined ? {} : { baseUrl }) }).baseUrl;

test("no option and no env falls back to the Krova default", () => {
  assert.equal(
    withEnv(undefined, () => make()),
    DEFAULT_BASE_URL,
  );
});

test("KROVA_BASE_URL is used when no option is given", () => {
  assert.equal(
    withEnv("https://env.test/api/v1", () => make()),
    "https://env.test/api/v1",
  );
});

test("an empty or whitespace KROVA_BASE_URL is treated as unset", () => {
  assert.equal(
    withEnv("", () => make()),
    DEFAULT_BASE_URL,
  );
  assert.equal(
    withEnv("   ", () => make()),
    DEFAULT_BASE_URL,
  );
});

test("the explicit option wins over KROVA_BASE_URL", () => {
  assert.equal(
    withEnv("https://env.test/api/v1", () => make("https://option.test/api/v1")),
    "https://option.test/api/v1",
  );
});

test("an empty or whitespace option is treated as unset (env, then default)", () => {
  assert.equal(
    withEnv("https://env.test/api/v1", () => make("")),
    "https://env.test/api/v1",
  );
  assert.equal(
    withEnv(undefined, () => make("  ")),
    DEFAULT_BASE_URL,
  );
});

test("a bare origin gets /api/v1 appended", () => {
  assert.equal(
    withEnv(undefined, () => make("https://krova.cloud")),
    "https://krova.cloud/api/v1",
  );
  assert.equal(
    withEnv("https://env.test", () => make()),
    "https://env.test/api/v1",
  );
  assert.equal(
    withEnv(undefined, () => make("http://localhost:3007")),
    "http://localhost:3007/api/v1",
  );
});

test("trailing slashes are stripped, and an origin with only slashes is still an origin", () => {
  assert.equal(
    withEnv(undefined, () => make("https://krova.cloud/api/v1/")),
    "https://krova.cloud/api/v1",
  );
  assert.equal(
    withEnv(undefined, () => make("https://krova.cloud/")),
    "https://krova.cloud/api/v1",
  );
  assert.equal(
    withEnv(undefined, () => make("https://krova.cloud///")),
    "https://krova.cloud/api/v1",
  );
});

test("surrounding whitespace is trimmed", () => {
  assert.equal(
    withEnv(undefined, () => make("  https://krova.cloud/api/v1  ")),
    "https://krova.cloud/api/v1",
  );
});

test("any other path is kept as given (gateways)", () => {
  assert.equal(
    withEnv(undefined, () => make("https://gateway.internal/krova/api/v1")),
    "https://gateway.internal/krova/api/v1",
  );
  assert.equal(
    withEnv(undefined, () => make("https://gateway.internal/krova/")),
    "https://gateway.internal/krova",
  );
});

test("a runtime without process falls back to the default without throwing", () => {
  const saved = globalThis.process;
  // biome-ignore lint/suspicious/noExplicitAny: simulating a browser or edge runtime
  (globalThis as any).process = undefined;
  try {
    assert.equal(typeof process, "undefined");
    assert.equal(make(), DEFAULT_BASE_URL);
    assert.equal(make("https://krova.cloud"), "https://krova.cloud/api/v1");
  } finally {
    globalThis.process = saved;
  }
});

test("a runtime whose process has no env falls back to the default", () => {
  const saved = globalThis.process;
  // biome-ignore lint/suspicious/noExplicitAny: simulating an edge runtime shim
  (globalThis as any).process = { versions: {} };
  try {
    assert.equal(make(), DEFAULT_BASE_URL);
  } finally {
    globalThis.process = saved;
  }
});

const makeWith = (baseUrl: string | undefined, allowInsecureBaseUrl?: boolean) =>
  new KrovaClient({
    apiKey: "kro_test",
    ...(baseUrl === undefined ? {} : { baseUrl }),
    ...(allowInsecureBaseUrl === undefined ? {} : { allowInsecureBaseUrl }),
  }).baseUrl;

test("http is accepted to a loopback host", () => {
  for (const url of [
    "http://localhost:3007",
    "http://LOCALHOST/api/v1",
    "http://127.0.0.1:8080",
    "http://127.1.2.3",
    "http://[::1]:3000",
  ]) {
    assert.doesNotThrow(() => withEnv(undefined, () => make(url)), url);
  }
});

test("http to any other host is refused, because the API key travels in every request", () => {
  for (const url of [
    "http://krova.internal",
    "http://10.0.0.5:3000/api/v1",
    "http://127.0.0.1.evil.example",
    "http://localhost.evil.example",
    "http://[2001:db8::1]/api/v1",
  ]) {
    assert.throws(() => withEnv(undefined, () => make(url)), /allowInsecureBaseUrl/, url);
  }
});

test("the refusal names the scheme and host but never the credentials in the URL", () => {
  assert.throws(
    () => withEnv(undefined, () => make("http://admin:hunter2@krova.internal/api/v1")),
    (err: unknown) => {
      const message = (err as Error).message;
      assert.match(message, /http:\/\/krova\.internal/);
      assert.doesNotMatch(message, /hunter2|admin/);
      return true;
    },
  );
});

test("allowInsecureBaseUrl: true permits http to any host", () => {
  assert.equal(
    withEnv(undefined, () => makeWith("http://krova.internal", true)),
    "http://krova.internal/api/v1",
  );
  assert.throws(
    () => withEnv(undefined, () => makeWith("http://krova.internal", false)),
    /allowInsecureBaseUrl/,
  );
});

test("a base URL from KROVA_BASE_URL is checked the same way", () => {
  assert.throws(() => withEnv("http://krova.internal", () => make()), /allowInsecureBaseUrl/);
  assert.equal(
    withEnv("http://krova.internal", () => makeWith(undefined, true)),
    "http://krova.internal/api/v1",
  );
});

test("a URL with no scheme, or a scheme other than http and https, is refused", () => {
  for (const url of ["krova.cloud", "localhost:3007", "ftp://krova.cloud", "//krova.cloud", "https://"]) {
    assert.throws(() => withEnv(undefined, () => makeWith(url, true)), /base URL/i, url);
  }
});
