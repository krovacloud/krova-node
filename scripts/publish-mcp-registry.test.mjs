// Runs the real scripts/publish-mcp-registry.mjs against a throwaway copy of the
// repo layout, with fake `npm`, `sleep` and `mcp-publisher` binaries first on PATH.
// No real npm or registry write happens. (The script's one registry READ fails
// soft when offline and finds nothing live for the fake version when online.)
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));
const REAL_SERVER_JSON = JSON.parse(readFileSync(join(HERE, "../packages/mcp/server.json"), "utf8"));
const NPM_LATEST = "9.9.9"; // never a real MCP version, so the registry cannot already serve it

const shim = (dir, name, body) => {
  const p = join(dir, name);
  writeFileSync(p, `#!/bin/sh\n${body}\n`);
  chmodSync(p, 0o755);
};

// Builds <tmp>/scripts/publish-mcp-registry.mjs + <tmp>/packages/mcp/{server.json,package.json}
// and runs it. `committed` is the version stored in server.json (both fields);
// `local` is packages/mcp/package.json's version; `npmLatest` is what fake npm serves.
const run = ({ committed, local = "0.4.0", npmLatest = NPM_LATEST, mcpName = REAL_SERVER_JSON.name }) => {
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
    shim(join(root, "bin"), "mcp-publisher", `echo "$PWD $*" >> "${calls}"`);

    const res = spawnSync(process.execPath, [join(root, "scripts/publish-mcp-registry.mjs")], {
      encoding: "utf8",
      env: { ...process.env, PATH: `${join(root, "bin")}:${process.env.PATH}`, MCP_PUBLISHER_BIN: join(root, "bin/mcp-publisher") },
    });
    return {
      status: res.status,
      output: `${res.stdout}${res.stderr}`,
      after: JSON.parse(readFileSync(serverPath, "utf8")),
      publisherCalls: existsSync(calls) ? readFileSync(calls, "utf8").trim().split("\n") : [],
      sleeps: existsSync(sleeps) ? readFileSync(sleeps, "utf8").trim().split("\n").map(Number) : [],
    };
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
};

test("publishes npm's version whatever number server.json has committed (stale or ahead)", () => {
  for (const committed of ["0.0.1", "0.3.9", "99.0.0"]) {
    const r = run({ committed });
    assert.equal(r.status, 0, r.output);
    assert.equal(r.after.version, NPM_LATEST, `committed ${committed}`);
    assert.deepEqual(r.after.packages.map((p) => p.version), [NPM_LATEST], `committed ${committed}`);
    assert.equal(r.publisherCalls.length, 2, "validate + publish");
    assert.match(r.publisherCalls[0], /packages\/mcp validate$/);
    assert.match(r.publisherCalls[1], /packages\/mcp publish$/);
  }
});

test("does not tell anyone to commit server.json, since the committed version is a placeholder", () => {
  const r = run({ committed: "0.0.1" });
  assert.equal(r.status, 0, r.output);
  assert.match(r.output, new RegExp(`published ${REAL_SERVER_JSON.name} ${NPM_LATEST}`));
  assert.doesNotMatch(r.output, /commit the server\.json/i);
});

test("refuses to publish when npm is older than package.json (read-after-write lag)", () => {
  const r = run({ committed: "0.0.1", local: "9.9.10" });
  assert.equal(r.status, 1, r.output);
  assert.match(r.output, /older than npm's/);
  assert.equal(r.after.version, "0.0.1", "server.json untouched");
  assert.deepEqual(r.publisherCalls, []);
});

// npm took more than a minute to serve a fresh version on 2026-12-04 (0.4.4 and
// 0.4.5), and the old 60 s wait failed the whole CI run both times.
test("waits about 10 minutes for npm to catch up before refusing", () => {
  const r = run({ committed: "0.0.1", local: "9.9.10" });
  assert.equal(r.status, 1, r.output);
  assert.equal(
    r.sleeps.reduce((a, b) => a + b, 0),
    600,
    `slept ${r.sleeps.length} times: ${r.sleeps.join(",")}`
  );
  assert.match(r.output, /after 600s/);
});

test("stops waiting as soon as npm serves the new version", () => {
  const r = run({ committed: "0.0.1", local: "9.9.9" });
  assert.equal(r.status, 0, r.output);
  assert.deepEqual(r.sleeps, [], "no wait when the first read is already current");
});

test("refuses to publish when the npm tarball's mcpName does not match server.json", () => {
  const r = run({ committed: "0.0.1", mcpName: "someone.else/mcp" });
  assert.equal(r.status, 1, r.output);
  assert.match(r.output, /mcpName/);
  assert.deepEqual(r.publisherCalls, []);
});
