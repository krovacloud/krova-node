import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";

import { domainsCommand } from "../src/commands/domains.js";
import { buildDomainSettings, parseBasicAuthPasswordInput } from "../src/lib/domain-settings.js";
import { cube, json, type MockApi, runCli, startMockApi } from "./helpers/mock-api.js";

// ── buildDomainSettings: one field per flag, nothing for a flag not given ───

test("buildDomainSettings returns an empty object when no flag is given", () => {
  assert.deepEqual(buildDomainSettings({}), {});
});

test("buildDomainSettings maps each flag to its API field", () => {
  assert.deepEqual(buildDomainSettings({ securityHeaders: "app_managed" }), { securityHeadersMode: "app_managed" });
  assert.deepEqual(buildDomainSettings({ securityHeaders: "enforced" }), { securityHeadersMode: "enforced" });
  assert.deepEqual(buildDomainSettings({ responseHeaderTimeout: "120" }), { responseHeaderTimeoutSecs: 120 });
  assert.deepEqual(buildDomainSettings({ maxBodyMb: "50" }), { maxRequestBodyMb: 50 });
  assert.deepEqual(buildDomainSettings({ maxBodyMb: "off" }), { maxRequestBodyMb: null });
  assert.deepEqual(buildDomainSettings({ compression: true }), { responseCompression: true });
  assert.deepEqual(buildDomainSettings({ compression: false }), { responseCompression: false });
  assert.deepEqual(buildDomainSettings({ originScheme: "https" }), { originScheme: "https" });
  assert.deepEqual(buildDomainSettings({ proxyProtocol: "v2" }), { proxyProtocol: "v2" });
  assert.deepEqual(buildDomainSettings({ proxyProtocol: "off" }), { proxyProtocol: null });
  assert.deepEqual(buildDomainSettings({ confirmMixedProxyProtocol: true }), { confirmMixedProxyProtocol: true });
});

test("buildDomainSettings sets and clears the IP lists", () => {
  assert.deepEqual(buildDomainSettings({ allowIp: ["10.0.0.0/8", "203.0.113.7"] }), {
    ipAllowList: ["10.0.0.0/8", "203.0.113.7"],
  });
  assert.deepEqual(buildDomainSettings({ denyIp: ["198.51.100.0/24"] }), { ipDenyList: ["198.51.100.0/24"] });
  assert.deepEqual(buildDomainSettings({ clearAllowIps: true }), { ipAllowList: null });
  assert.deepEqual(buildDomainSettings({ clearDenyIps: true }), { ipDenyList: null });
  assert.throws(() => buildDomainSettings({ allowIp: ["10.0.0.0/8"], clearAllowIps: true }), /--clear-allow-ips cannot be used with --allow-ip/);
  assert.throws(() => buildDomainSettings({ denyIp: ["10.0.0.0/8"], clearDenyIps: true }), /--clear-deny-ips cannot be used with --deny-ip/);
  assert.throws(() => buildDomainSettings({ allowIp: [""] }), /--allow-ip must not be empty/);
});

test("buildDomainSettings checks numbers and choices before any request", () => {
  for (const bad of ["9", "3601", "1.5", "0x10", "", "abc"]) {
    assert.throws(() => buildDomainSettings({ responseHeaderTimeout: bad }), /--response-header-timeout must be a whole number of seconds from 10 to 3600/, bad);
  }
  for (const bad of ["0", "10241", "1.5", "-1", "abc", "OFF"]) {
    assert.throws(() => buildDomainSettings({ maxBodyMb: bad }), /--max-body-mb must be a whole number of MB from 1 to 10240, or "off"/, bad);
  }
  assert.throws(() => buildDomainSettings({ securityHeaders: "none" }), /--security-headers must be "enforced" or "app_managed"/);
});

test("buildDomainSettings takes Basic Auth as a user and a password, or off", () => {
  assert.deepEqual(buildDomainSettings({ basicAuthUser: "deploy", basicAuthPassword: "s3cret" }), {
    basicAuthUser: "deploy",
    basicAuthPassword: "s3cret",
  });
  assert.deepEqual(buildDomainSettings({ basicAuthUser: "off" }), { basicAuthUser: null });
  // The server needs a password with a user, and ignores a password without one.
  assert.throws(() => buildDomainSettings({ basicAuthUser: "deploy" }), /--basic-auth-user needs --basic-auth-password-stdin/);
  assert.throws(() => buildDomainSettings({ basicAuthPassword: "s3cret" }), /--basic-auth-password-stdin needs --basic-auth-user/);
  assert.throws(() => buildDomainSettings({ basicAuthUser: "off", basicAuthPassword: "s3cret" }), /--basic-auth-password-stdin needs --basic-auth-user/);
});

test("parseBasicAuthPasswordInput takes one line, drops only the final newline, and refuses an empty password", () => {
  assert.equal(parseBasicAuthPasswordInput("s3cret\n"), "s3cret");
  assert.equal(parseBasicAuthPasswordInput("s3cret\r\n"), "s3cret");
  assert.equal(parseBasicAuthPasswordInput("s3cret"), "s3cret");
  assert.equal(parseBasicAuthPasswordInput("  spaced  \n"), "  spaced  ");
  assert.throws(() => parseBasicAuthPasswordInput(""), /password on stdin is empty/);
  assert.throws(() => parseBasicAuthPasswordInput("\n"), /password on stdin is empty/);
  assert.throws(() => parseBasicAuthPasswordInput("a".repeat(257)), /at most 256 characters/);
});

// ── JSON flags: inline JSON, @file, or off ──────────────────────────────────

test("--cors takes inline JSON, @file, or off", () => {
  const cors = { allowedOrigins: ["https://app.example.com"], allowCredentials: true };
  assert.deepEqual(buildDomainSettings({ cors: JSON.stringify(cors) }), { corsConfig: cors });
  assert.deepEqual(buildDomainSettings({ cors: "off" }), { corsConfig: null });

  const dir = mkdtempSync(join(tmpdir(), "krova-cli-"));
  const file = join(dir, "cors.json");
  writeFileSync(file, JSON.stringify(cors));
  assert.deepEqual(buildDomainSettings({ cors: `@${file}` }), { corsConfig: cors });
});

test("--response-headers and --request-headers take { set, remove } JSON or off", () => {
  const overrides = { set: { "X-Powered-By": "krova" }, remove: ["Server"] };
  assert.deepEqual(buildDomainSettings({ responseHeaders: JSON.stringify(overrides) }), { responseHeaderOverrides: overrides });
  assert.deepEqual(buildDomainSettings({ requestHeaders: JSON.stringify(overrides) }), { requestHeaderOverrides: overrides });
  assert.deepEqual(buildDomainSettings({ responseHeaders: "off" }), { responseHeaderOverrides: null });
  assert.deepEqual(buildDomainSettings({ requestHeaders: "off" }), { requestHeaderOverrides: null });
});

test("a JSON flag fails clearly on bad JSON, a non-object, a missing file or a wrong shape", () => {
  assert.throws(() => buildDomainSettings({ cors: "{nope" }), /--cors is not valid JSON/);
  assert.throws(() => buildDomainSettings({ cors: "[]" }), /--cors must be a JSON object/);
  assert.throws(() => buildDomainSettings({ cors: "null" }), /--cors must be a JSON object/);
  assert.throws(() => buildDomainSettings({ cors: "@/nonexistent/krova-cors.json" }), /--cors: cannot read \/nonexistent\/krova-cors\.json/);
  assert.throws(() => buildDomainSettings({ cors: "{}" }), /--cors needs "allowedOrigins"/);
  assert.throws(() => buildDomainSettings({ responseHeaders: '{"set":{"A":1}}' }), /--response-headers "set" must map header names to strings/);
  assert.throws(() => buildDomainSettings({ requestHeaders: '{"remove":"Server"}' }), /--request-headers "remove" must be an array of header names/);
  assert.throws(() => buildDomainSettings({ requestHeaders: '{"add":{}}' }), /--request-headers has an unknown key "add" \(use "set" and "remove"\)/);
});

// ── Flag surface ────────────────────────────────────────────────────────────

const SETTINGS_FLAGS = [
  "--origin-scheme",
  "--proxy-protocol",
  "--confirm-mixed-proxy-protocol",
  "--security-headers",
  "--response-header-timeout",
  "--max-body-mb",
  "--compression",
  "--no-compression",
  "--allow-ip",
  "--deny-ip",
  "--clear-allow-ips",
  "--clear-deny-ips",
  "--basic-auth-user",
  "--basic-auth-password-stdin",
  "--cors",
  "--response-headers",
  "--request-headers",
];

test("domains add and domains update both take every domain setting, and add takes --idempotency-key", () => {
  const domains = domainsCommand();
  const add = domains.commands.find((c) => c.name() === "add");
  const update = domains.commands.find((c) => c.name() === "update");
  assert.ok(add && update, "domains must expose add and update");
  assert.equal(update.registeredArguments.length, 2, "<cube> <domain-id>");
  for (const cmd of [add, update]) {
    const longs = new Set(cmd.options.map((o) => o.long));
    for (const flag of SETTINGS_FLAGS) assert.ok(longs.has(flag), `domains ${cmd.name()} is missing ${flag}`);
  }
  assert.ok(add.options.some((o) => o.long === "--idempotency-key"));
});

test("no flag takes a password on the command line", () => {
  const all = domainsCommand().commands.flatMap((c) => c.options.map((o) => o.long ?? ""));
  assert.ok(!all.includes("--basic-auth-password"), "a password on argv shows up in ps and shell history");
});

// ── End to end against a mock API ───────────────────────────────────────────

let api: MockApi;
let calls: { method?: string; url?: string; key?: string | string[]; body: unknown }[];

before(async () => {
  api = await startMockApi();
  api.on((req, res, body) => {
    calls.push({
      method: req.method,
      url: req.url,
      key: req.headers["idempotency-key"],
      body: body ? JSON.parse(body) : undefined,
    });
    const url = new URL(req.url ?? "", "http://x");
    if (req.method === "GET" && url.pathname === "/api/v1/spaces/space_1/cubes") {
      return json(res, 200, { cubes: [cube("cube_1", "web")], pagination: { page: 1, limit: 100, total: 1, totalPages: 1 } });
    }
    const domain = { id: "dom_1", domain: "app.example.com", port: 8080, status: "active" };
    if (req.method === "POST") return json(res, 201, { domain, records: [] });
    json(res, 200, { domain });
  });
});

after(() => api.close());

const run = (args: string[], stdin?: string) => runCli(api.baseUrl, ["domains", ...args], { stdin });
const lastCall = () => calls[calls.length - 1];

test("`domains add` sends the settings and the Idempotency-Key header", async () => {
  calls = [];
  const out = await run([
    "add",
    "web",
    "--domain",
    "app.example.com",
    "--port",
    "8080",
    "--security-headers",
    "app_managed",
    "--response-header-timeout",
    "120",
    "--max-body-mb",
    "50",
    "--no-compression",
    "--allow-ip",
    "10.0.0.0/8",
    "--deny-ip",
    "198.51.100.0/24",
    "--idempotency-key",
    "add-1",
  ]);
  assert.equal(out.code, 0, out.stderr);
  assert.equal(lastCall()?.method, "POST");
  assert.equal(lastCall()?.url, "/api/v1/spaces/space_1/cubes/cube_1/domains");
  assert.equal(lastCall()?.key, "add-1");
  assert.deepEqual(lastCall()?.body, {
    domain: "app.example.com",
    port: 8080,
    securityHeadersMode: "app_managed",
    responseHeaderTimeoutSecs: 120,
    maxRequestBodyMb: 50,
    responseCompression: false,
    ipAllowList: ["10.0.0.0/8"],
    ipDenyList: ["198.51.100.0/24"],
  });
});

test("`domains add` with no settings sends only domain and port", async () => {
  calls = [];
  const out = await run(["add", "web", "--domain", "app.example.com", "--port", "8080"]);
  assert.equal(out.code, 0, out.stderr);
  assert.deepEqual(lastCall()?.body, { domain: "app.example.com", port: 8080 });
  assert.equal(lastCall()?.key, undefined);
});

test("`domains update` PATCHes only the flags given", async () => {
  calls = [];
  const out = await run(["update", "web", "dom_1", "--compression", "--clear-allow-ips", "--max-body-mb", "off"]);
  assert.equal(out.code, 0, out.stderr);
  assert.equal(lastCall()?.method, "PATCH");
  assert.equal(lastCall()?.url, "/api/v1/spaces/space_1/cubes/cube_1/domains/dom_1");
  assert.deepEqual(lastCall()?.body, { responseCompression: true, ipAllowList: null, maxRequestBodyMb: null });
});

test("`domains update` sends the Basic Auth password read from stdin, never from argv", async () => {
  calls = [];
  const out = await run(
    ["update", "web", "dom_1", "--basic-auth-user", "deploy", "--basic-auth-password-stdin"],
    "s3cret\n",
  );
  assert.equal(out.code, 0, out.stderr);
  assert.deepEqual(lastCall()?.body, { basicAuthUser: "deploy", basicAuthPassword: "s3cret" });
  assert.doesNotMatch(out.stdout + out.stderr, /s3cret/, "the password is never echoed");
});

test("`domains update --basic-auth-user off` clears Basic Auth", async () => {
  calls = [];
  const out = await run(["update", "web", "dom_1", "--basic-auth-user", "off"]);
  assert.equal(out.code, 0, out.stderr);
  assert.deepEqual(lastCall()?.body, { basicAuthUser: null });
});

test("`domains update --cors @file` sends the file's JSON", async () => {
  calls = [];
  const dir = mkdtempSync(join(tmpdir(), "krova-cli-"));
  const file = join(dir, "cors.json");
  writeFileSync(file, '{"allowedOrigins":["*"]}');
  const out = await run(["update", "web", "dom_1", "--cors", `@${file}`]);
  assert.equal(out.code, 0, out.stderr);
  assert.deepEqual(lastCall()?.body, { corsConfig: { allowedOrigins: ["*"] } });
});

test("`domains update` with no flag, and a bad value, send nothing", async () => {
  calls = [];
  const none = await run(["update", "web", "dom_1"]);
  assert.equal(none.code, 1);
  assert.match(none.stderr, /nothing to update/);

  const bad = await run(["update", "web", "dom_1", "--max-body-mb", "0"]);
  assert.equal(bad.code, 1);
  assert.match(bad.stderr, /--max-body-mb must be a whole number of MB/);

  const noPassword = await run(["update", "web", "dom_1", "--basic-auth-user", "deploy"]);
  assert.equal(noPassword.code, 1);
  assert.match(noPassword.stderr, /--basic-auth-user needs --basic-auth-password-stdin/);

  const emptyPassword = await run(["update", "web", "dom_1", "--basic-auth-user", "deploy", "--basic-auth-password-stdin"], "\n");
  assert.equal(emptyPassword.code, 1);
  assert.match(emptyPassword.stderr, /password on stdin is empty/);

  assert.deepEqual(calls, [], "no request, not even the Cube lookup");
});

test("set-origin and set-proxy-protocol still work", async () => {
  calls = [];
  const origin = await run(["set-origin", "web", "dom_1", "https"]);
  assert.equal(origin.code, 0, origin.stderr);
  assert.deepEqual(lastCall()?.body, { originScheme: "https" });

  const proxy = await run(["set-proxy-protocol", "web", "dom_1", "off"]);
  assert.equal(proxy.code, 0, proxy.stderr);
  assert.deepEqual(lastCall()?.body, { proxyProtocol: null });
});
