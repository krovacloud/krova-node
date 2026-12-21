// Publish the MCP server to the official registry at registry.modelcontextprotocol.io.
//
// ⛔ THE VERSION IS DERIVED FROM npm, NEVER READ FROM THE COMMITTED FILE.
//
// That is the whole point of this script. `server.json` carries a version
// field, and the obvious thing — publish whatever it says — silently rots:
//
//   * `scripts/release.mjs` computes each release's version by patch-bumping
//     npm's latest, so the number never comes from the repo in the first place.
//   * CI never commits that bump back to main.
//   * `server.json` is not in the package's `files` list, so it does not ship
//     inside the tarball either.
//
// The result, observed on 2026-09-05: the registry advertised 0.3.5 while npm
// served 0.3.6, within an hour of publishing. Nothing errored. The registry
// only validates that the declared version EXISTS on npm carrying the
// `mcpName` marker — not that it is the latest — so a stale entry is a silent,
// permanent lie about which version users get.
//
// Deriving the version at publish time makes that class of drift impossible:
// there is no stored number to go stale.
//
// The `version` fields in the committed `server.json` are therefore PLACEHOLDERS.
// They are overwritten in the CI workspace on every run and never committed back
// (main is protected, and `release.mjs` never commits its package.json bumps
// either), so the repo copy is expected to lag npm. Do not "fix" it by hand and
// do not add a step that commits it. `scripts/publish-mcp-registry.test.mjs`
// pins this behavior.
//
// Usage:
//   node scripts/publish-mcp-registry.mjs [--dry-run]
//
// Prerequisites (both the owner's, not this script's):
//   * `mcp-publisher` on PATH        — brew install mcp-publisher
//   * an authenticated session       — mcp-publisher login dns --domain krova.cloud …

import { execFileSync, execSync } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const DRY = process.argv.includes("--dry-run");
const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const SERVER_JSON = join(ROOT, "packages/mcp/server.json");

const die = (msg) => {
  console.error(`✗ ${msg}`);
  process.exit(1);
};

if (!existsSync(SERVER_JSON)) {
  die(`no server.json at ${SERVER_JSON}`);
}

const server = JSON.parse(readFileSync(SERVER_JSON, "utf8"));
const pkg = (server.packages ?? []).find((p) => p.registryType === "npm");
if (!pkg) {
  die("server.json declares no npm package — nothing to derive a version from");
}

const identifier = pkg.identifier;
console.log(`▸ server   : ${server.name}`);
console.log(`▸ package  : ${identifier}`);

// ── The version, straight from npm ──────────────────────────────────────────
//
// ⛔ POLLED, NOT READ ONCE. This script runs immediately after `release.mjs`
// publishes, and npm is read-after-write eventual: the first read routinely
// returns the PREVIOUS version. That is not theoretical — on 2026-09-06
// release.mjs published 0.3.9 at 05:29:43 and this step, moments later, read
// 0.3.8 and published *that* to the registry. The entry then advertised a
// version older than npm's, which is the exact drift the automation exists to
// prevent, reintroduced by the automation itself.
//
// `release.mjs` writes the version it just published into package.json, so the
// local manifest is the floor npm has to reach. When nothing was released this
// run the local version is already <= npm's and the first read passes.
const localVersion = JSON.parse(
  readFileSync(join(ROOT, "packages/mcp/package.json"), "utf8")
).version;

const cmpSemver = (a, b) => {
  const pa = a.split(".").map(Number);
  const pb = b.split(".").map(Number);
  for (let i = 0; i < 3; i++) {
    if ((pa[i] || 0) !== (pb[i] || 0)) return (pa[i] || 0) - (pb[i] || 0);
  }
  return 0;
};

const readNpm = () => {
  try {
    return JSON.parse(
      execSync(`npm view ${identifier} --json`, {
        stdio: ["ignore", "pipe", "ignore"],
      }).toString()
    );
  } catch {
    return null;
  }
};

// ⛔ The wait is about 10 minutes, not 60 seconds.
//
// On 2026-12-04 npm took longer than a minute to serve 0.4.4 and again for 0.4.5, this step failed, the whole CI run went red and the job was re-run by hand, and both times npm caught up within a few minutes. A normal run passes on the first read, so a long ceiling costs nothing.
//
// The CI job sets no `timeout-minutes` (the 360-minute default applies), so it cannot cut the wait short. If one is ever added it must stay above MAX_WAIT_MS plus the rest of the job.
const WAIT_MS = 10_000;
const MAX_WAIT_MS = 600_000;
// One read before each wait, plus a final read after the last wait.
const ATTEMPTS = MAX_WAIT_MS / WAIT_MS + 1;
let manifest = null;
let latest = null;

for (let attempt = 1; attempt <= ATTEMPTS; attempt++) {
  manifest = readNpm();
  latest = manifest?.["dist-tags"]?.latest ?? manifest?.version ?? null;
  if (latest && cmpSemver(latest, localVersion) >= 0) break;

  if (attempt === ATTEMPTS) {
    die(
      `npm still serves ${latest ?? "nothing"} for ${identifier} after ` +
        `${MAX_WAIT_MS / 1000}s, but package.json says ${localVersion}. ` +
        `Publishing now would advertise a version older than npm's. Re-run once ` +
        `npm has caught up.`
    );
  }
  console.log(
    `▸ npm serves ${latest ?? "nothing"}, waiting for >= ${localVersion} ` +
      `(waited ${((attempt - 1) * WAIT_MS) / 1000}s of ${MAX_WAIT_MS / 1000}s)`
  );
  execSync(`sleep ${WAIT_MS / 1000}`);
}

if (!latest) {
  die(`npm returned no latest version for ${identifier}`);
}

// ⛔ The registry REJECTS a version whose published tarball does not carry an
// `mcpName` matching the server name. Checking here turns a confusing
// "Registry validation failed for package" into a message that says which
// version is wrong and why — and stops us publishing a version that was cut
// before the marker existed (0.3.0 through 0.3.3 are exactly that).
const publishedName = manifest.mcpName;
if (publishedName !== server.name) {
  die(
    `${identifier}@${latest} declares mcpName ${JSON.stringify(publishedName ?? null)}, ` +
      `but server.json is named "${server.name}". The registry verifies package ownership ` +
      `through that field, so publishing would be rejected. Republish the package with a ` +
      `matching mcpName before running this.`
  );
}

console.log(`▸ npm latest: ${latest} (mcpName verified)`);

// ── Write it, only if it actually moved ─────────────────────────────────────
const stale = server.version !== latest || pkg.version !== latest;
if (stale) {
  console.log(`▸ syncing server.json: ${server.version} → ${latest}`);
  server.version = latest;
  for (const p of server.packages ?? []) {
    if (p.identifier === identifier) p.version = latest;
  }
  if (!DRY) {
    writeFileSync(SERVER_JSON, `${JSON.stringify(server, null, 2)}\n`);
  }
} else {
  console.log("▸ server.json already matches npm");
}

// ── Already published? Then this is a no-op ─────────────────────────────────
// ⛔ Required for running on EVERY release. `release.mjs` only republishes
// packages that changed, so most runs leave the MCP package untouched and npm's
// latest is already in the registry. Without this the step would try to publish
// a version the registry already holds and fail the release for no reason.
//
// ⛔ Ask for THIS version directly. Do not list and scan.
//
// This check used to read `GET /v0.1/servers?search=cloud.krova` and look for the version in the result. That list is paginated (30 per page by default), one record per version, ordered by version STRING ascending ("0.10.0" sorts before "0.3.5"), and the registry's own docs say "the first result for a server is not necessarily its latest version". Once cloud.krova/mcp had more than 30 versions, the newest one (0.7.4) sat on page 2 behind `metadata.nextCursor`, the scan never saw it, the script went on to publish, and the registry answered `version_already_exists`. That failed the release run 50753929340 on 2026-12-21 although nothing needed publishing.
//
// `GET /v0.1/servers/{serverName}/versions/{version}` returns one exact version, or 404 when the registry does not have it. It does not depend on how many versions exist. Source: https://registry.modelcontextprotocol.io/openapi.yaml, path `/v0.1/servers/{serverName}/versions/{version}`.
//
// Presence is the test, not `isLatest`: the registry refuses to publish any version it already holds, latest or not.
const REGISTRY_URL = (process.env.MCP_REGISTRY_URL || "https://registry.modelcontextprotocol.io").replace(/\/+$/, "");
let alreadyLive = false;
try {
  const url = `${REGISTRY_URL}/v0.1/servers/${encodeURIComponent(server.name)}/versions/${encodeURIComponent(latest)}`;
  const res = await fetch(url);
  if (res.ok) {
    const body = await res.json();
    const detail = body.server ?? body;
    alreadyLive = detail.name === server.name && detail.version === latest;
  }
} catch {
  // A registry read failure is not a reason to skip — fall through and let
  // publish decide. Worst case it reports the version already exists.
}

if (alreadyLive) {
  console.log(`▸ ${server.name} ${latest} is already published to the registry — nothing to do`);
  process.exit(0);
}

if (DRY) {
  console.log("\n(dry run — nothing written, nothing published)");
  process.exit(0);
}

// ── Validate, then publish ──────────────────────────────────────────────────
// CI downloads the binary into the workspace rather than onto PATH.
const PUBLISHER = process.env.MCP_PUBLISHER_BIN || "mcp-publisher";

const run = (args) =>
  execFileSync(PUBLISHER, args, {
    cwd: join(ROOT, "packages/mcp"),
    stdio: "inherit",
  });

try {
  run(["validate"]);
  run(["publish"]);
} catch {
  die(
    "mcp-publisher failed. If it is not installed: `brew install mcp-publisher`. " +
      "If the error mentions an expired or missing token, re-authenticate: " +
      "`mcp-publisher login dns --domain krova.cloud --private-key <key>`."
  );
}

// Deliberately no "commit the server.json change" advice: the version in the
// repo is a placeholder (see the header), and main is protected, so CI cannot
// push such a commit anyway.
console.log(
  `\n✓ published ${server.name} ${latest}\n` +
    `  verify: curl "https://registry.modelcontextprotocol.io/v0.1/servers?search=${server.name}"`
);
