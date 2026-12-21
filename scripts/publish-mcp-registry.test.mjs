// Runs the real scripts/publish-mcp-registry.mjs against a throwaway copy of the
// repo layout, with fake `npm`, `sleep` and `mcp-publisher` binaries first on PATH.
// No real npm or registry write happens, and no real registry is read either: the
// script's one registry READ goes to a local stub server through MCP_REGISTRY_URL.
// Without a stub the URL points at a closed port, so the read fails soft.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { chmodSync, copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync, existsSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));
const REAL_SERVER_JSON = JSON.parse(readFileSync(join(HERE, "../packages/mcp/server.json"), "utf8"));
const NPM_LATEST = "9.9.9";
const NO_REGISTRY = "http://127.0.0.1:9"; // closed port: the registry read fails soft

// A stub of the official registry's read API. `held` is the set of versions it has.
// Like the real one it returns 404 for an unknown version, and its list endpoint is
// paginated at 30 per page and sorted by version string, so the newest versions can
// sit on page 2. `failWith` makes every request answer with that status instead.
const startRegistry = async ({ held = [], failWith = null } = {}) => {
  const requests = [];
  const name = REAL_SERVER_JSON.name;
  const entry = (version) => ({ server: { name, version }, _meta: { "io.modelcontextprotocol.registry/official": { status: "active", isLatest: false } } });
  const filler = Array.from({ length: 30 }, (_, i) => entry(`0.3.${i}`));
  const http = createServer((req, res) => {
    requests.push(req.url);
    const send = (status, body) => {
      res.writeHead(status, { "content-type": "application/json" });
      res.end(JSON.stringify(body));
    };
    if (failWith) return send(failWith, { error: "stub failure" });
    const path = new URL(req.url, "http://stub").pathname;
    const exact = path.match(/^\/v0\.1\/servers\/([^/]+)\/versions\/([^/]+)$/);
    if (exact) {
      const [serverName, version] = exact.slice(1).map(decodeURIComponent);
      return serverName === name && held.includes(version) ? send(200, entry(version)) : send(404, { error: "not found" });
    }
    if (path === "/v0.1/servers") {
      const url = new URL(req.url, "http://stub");
      return url.searchParams.get("cursor")
        ? send(200, { servers: held.map(entry), metadata: { count: held.length } })
        : send(200, { servers: filler, metadata: { count: 30, nextCursor: `${name}:0.3.29` } });
    }
    return send(404, { error: "not found" });
  });
  await new Promise((resolve) => http.listen(0, "127.0.0.1", resolve));
  return {
    url: `http://127.0.0.1:${http.address().port}`,
    requests,
    close: () => new Promise((resolve) => http.close(resolve)),
  };
};

const shim = (dir, name, body) => {
  const p = join(dir, name);
  writeFileSync(p, `#!/bin/sh\n${body}\n`);
  chmodSync(p, 0o755);
};

// Builds <tmp>/scripts/publish-mcp-registry.mjs + <tmp>/packages/mcp/{server.json,package.json}
// and runs it. `committed` is the version stored in server.json (both fields);
// `local` is packages/mcp/package.json's version; `npmLatest` is what fake npm serves;
// `registry` is the URL the script reads the registry from; `publisherExit` is the
// exit code of the fake mcp-publisher `publish` command.
const run = async ({ committed, local = "0.4.0", npmLatest = NPM_LATEST, mcpName = REAL_SERVER_JSON.name, registry = NO_REGISTRY, publisherExit = 0 }) => {
  const root = mkdtempSync(join(tmpdir(), "mcp-registry-test-"));
  try {
    mkdirSync(join(root, "scripts"));
    mkdirSync(join(root, "packages/mcp"), { recursive: true });
    mkdirSync(join(root, "bin"));
    copyFileSync(join(HERE, "publish-mcp-registry.mjs"), join(root, "scripts/publish-mcp-registry.mjs"));

    const server = structuredClone(REAL_SERVER_JSON);
    server.version = committed;
    for (const p of server.packages) p.version = committed;
    const serverPath = join(root, "packages/mcp/server.json");
    writeFileSync(serverPath, `${JSON.stringify(server, null, 2)}\n`);
    writeFileSync(join(root, "packages/mcp/package.json"), JSON.stringify({ name: "@krovacloud/mcp", version: local }));

    const npmJson = JSON.stringify({ "dist-tags": { latest: npmLatest }, version: npmLatest, mcpName });
    shim(join(root, "bin"), "npm", `printf '%s' '${npmJson}'`);
    // Fake `sleep` returns at once and records the seconds it was asked for, so
    // tests stay fast and can still pin how long the script would really wait.
    const sleeps = join(root, "sleeps.log");
    shim(join(root, "bin"), "sleep", `echo "$1" >> "${sleeps}"`);
    const calls = join(root, "publisher-calls.log");
    shim(join(root, "bin"), "mcp-publisher", `echo "$PWD $*" >> "${calls}"\n[ "$1" = publish ] && exit ${publisherExit}\nexit 0`);

    // Async spawn: the stub registry lives in this process, so a blocking spawn would deadlock on it.
    const child = spawn(process.execPath, [join(root, "scripts/publish-mcp-registry.mjs")], {
      env: {
        ...process.env,
        PATH: `${join(root, "bin")}:${process.env.PATH}`,
        MCP_PUBLISHER_BIN: join(root, "bin/mcp-publisher"),
        MCP_REGISTRY_URL: registry,
      },
    });
    let output = "";
    child.stdout.on("data", (d) => (output += d));
    child.stderr.on("data", (d) => (output += d));
    const status = await new Promise((resolve) => child.on("close", resolve));
    return {
      status,
      output,
      after: JSON.parse(readFileSync(serverPath, "utf8")),
      publisherCalls: existsSync(calls) ? readFileSync(calls, "utf8").trim().split("\n") : [],
      sleeps: existsSync(sleeps) ? readFileSync(sleeps, "utf8").trim().split("\n").map(Number) : [],
    };
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
};

test("publishes npm's version whatever number server.json has committed (stale or ahead)", async () => {
  for (const committed of ["0.0.1", "0.3.9", "99.0.0"]) {
    const r = await run({ committed });
    assert.equal(r.status, 0, r.output);
    assert.equal(r.after.version, NPM_LATEST, `committed ${committed}`);
    assert.deepEqual(r.after.packages.map((p) => p.version), [NPM_LATEST], `committed ${committed}`);
    assert.equal(r.publisherCalls.length, 2, "validate + publish");
    assert.match(r.publisherCalls[0], /packages\/mcp validate$/);
    assert.match(r.publisherCalls[1], /packages\/mcp publish$/);
  }
});

test("does not tell anyone to commit server.json, since the committed version is a placeholder", async () => {
  const r = await run({ committed: "0.0.1" });
  assert.equal(r.status, 0, r.output);
  assert.match(r.output, new RegExp(`published ${REAL_SERVER_JSON.name} ${NPM_LATEST}`));
  assert.doesNotMatch(r.output, /commit the server\.json/i);
});

test("refuses to publish when npm is older than package.json (read-after-write lag)", async () => {
  const r = await run({ committed: "0.0.1", local: "9.9.10" });
  assert.equal(r.status, 1, r.output);
  assert.match(r.output, /older than npm's/);
  assert.equal(r.after.version, "0.0.1", "server.json untouched");
  assert.deepEqual(r.publisherCalls, []);
});

// npm took more than a minute to serve a fresh version on 2026-12-04 (0.4.4 and
// 0.4.5), and the old 60 s wait failed the whole CI run both times.
test("waits about 10 minutes for npm to catch up before refusing", async () => {
  const r = await run({ committed: "0.0.1", local: "9.9.10" });
  assert.equal(r.status, 1, r.output);
  assert.equal(
    r.sleeps.reduce((a, b) => a + b, 0),
    600,
    `slept ${r.sleeps.length} times: ${r.sleeps.join(",")}`
  );
  assert.match(r.output, /after 600s/);
});

test("stops waiting as soon as npm serves the new version", async () => {
  const r = await run({ committed: "0.0.1", local: "9.9.9" });
  assert.equal(r.status, 0, r.output);
  assert.deepEqual(r.sleeps, [], "no wait when the first read is already current");
});

test("refuses to publish when the npm tarball's mcpName does not match server.json", async () => {
  const r = await run({ committed: "0.0.1", mcpName: "someone.else/mcp" });
  assert.equal(r.status, 1, r.output);
  assert.match(r.output, /mcpName/);
  assert.deepEqual(r.publisherCalls, []);
});

// Release run 50753929340 (2026-12-21) failed with `version_already_exists:
// cloud.krova/mcp@0.7.4` although nothing needed publishing. The old check listed
// `/v0.1/servers?search=cloud.krova`, which pages at 30 versions sorted by version
// string, so 0.7.4 sat on page 2 and was never seen. The stub reproduces that: its
// list endpoint holds only filler on page 1.
test("is a no-op when the registry already has the version, even when it is past page 1 of the list", async () => {
  const registry = await startRegistry({ held: [NPM_LATEST] });
  try {
    const r = await run({ committed: "0.0.1", registry: registry.url });
    assert.equal(r.status, 0, r.output);
    assert.match(r.output, /already published/);
    assert.deepEqual(r.publisherCalls, [], "neither validate nor publish ran");
    assert.deepEqual(registry.requests, [`/v0.1/servers/cloud.krova%2Fmcp/versions/${NPM_LATEST}`]);
  } finally {
    await registry.close();
  }
});

test("publishes when the registry does not have the version yet (404)", async () => {
  const registry = await startRegistry({ held: ["0.3.5"] });
  try {
    const r = await run({ committed: "0.0.1", registry: registry.url });
    assert.equal(r.status, 0, r.output);
    assert.equal(r.publisherCalls.length, 2, "validate + publish");
    assert.match(r.output, new RegExp(`published ${REAL_SERVER_JSON.name} ${NPM_LATEST}`));
  } finally {
    await registry.close();
  }
});

test("publishes when the registry read itself fails (500)", async () => {
  const registry = await startRegistry({ failWith: 500 });
  try {
    const r = await run({ committed: "0.0.1", registry: registry.url });
    assert.equal(r.status, 0, r.output);
    assert.equal(r.publisherCalls.length, 2, "validate + publish");
  } finally {
    await registry.close();
  }
});

test("a real publish failure still fails the step", async () => {
  const registry = await startRegistry({ held: [] });
  try {
    const r = await run({ committed: "0.0.1", registry: registry.url, publisherExit: 1 });
    assert.equal(r.status, 1, r.output);
    assert.match(r.output, /mcp-publisher failed/);
    assert.equal(r.publisherCalls.length, 2, "validate + publish both ran");
  } finally {
    await registry.close();
  }
});
