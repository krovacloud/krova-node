// Schema drift gate for the spec krova.yaml is validated against.
//
// `packages/sdk/spec/krova-spec-v1.json` is the schema the SDK validates a
// spec with, and `https://krova.cloud/schemas/krova-spec/v1.json` is the same
// document published at the `$id` it declares. Both copies are hand-synced, so
// they can drift exactly like the OpenAPI snapshot can: the SDK kept accepting
// `resources.diskGb` up to 64,000 GB after the published schema and the API
// capped it at 500.
//
// This script fetches the published schema and compares it with the packaged
// copy. It is deliberately NOT a CI step yet: the packaged schema ships ahead
// of the krova-cloud deploy, so the strict check fails until that deploy
// serves the new file. Wire it into `.github/workflows/ci-release.yml` beside
// `check-openapi-drift.mjs` once the deploy is out.
//
//   node scripts/check-krova-spec-drift.mjs           check, exit 1 on drift
//   node scripts/check-krova-spec-drift.mjs --write   refresh the packaged copy
//
// Exit codes match the OpenAPI drift gate:
//   0  packaged schema matches the published schema (or --write refreshed it)
//   1  drift: the documents differ
//   2  could not reach or parse the published schema — NOT a drift verdict
//
// Override the origin with KROVA_API_BASE when checking against a preview
// deployment or a local dev server.

import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const BASE = (process.env.KROVA_API_BASE ?? "https://krova.cloud").replace(/\/+$/, "");
const SCHEMA_URL = `${BASE}/schemas/krova-spec/v1.json`;
const SNAPSHOT = join("packages", "sdk", "spec", "krova-spec-v1.json");
const WRITE = process.argv.includes("--write");

const sortKeys = (value) => {
  if (Array.isArray(value)) return value.map(sortKeys);
  if (value === null || typeof value !== "object") return value;
  return Object.fromEntries(
    Object.keys(value)
      .sort()
      .map((k) => [k, sortKeys(value[k])]),
  );
};

const serialise = (doc) => `${JSON.stringify(sortKeys(doc), null, 2)}\n`;

const fail = (code, message) => {
  console.error(message);
  process.exit(code);
};

let liveText;
try {
  const res = await fetch(SCHEMA_URL, { headers: { accept: "application/json" } });
  if (!res.ok) fail(2, `Could not fetch ${SCHEMA_URL}: HTTP ${res.status} ${res.statusText}`);
  liveText = await res.text();
} catch (err) {
  fail(2, `Could not fetch ${SCHEMA_URL}: ${err.message}`);
}

let live;
try {
  live = JSON.parse(liveText);
} catch (err) {
  fail(2, `Could not parse ${SCHEMA_URL}: ${err.message}`);
}

let snapshot;
try {
  snapshot = JSON.parse(readFileSync(SNAPSHOT, "utf8"));
} catch (err) {
  fail(2, `Could not read ${SNAPSHOT}: ${err.message}`);
}

const liveSerialised = serialise(live);
const snapshotSerialised = serialise(snapshot);

if (WRITE) {
  writeFileSync(SNAPSHOT, liveSerialised);
  const verb = liveSerialised === snapshotSerialised ? "already current" : "updated";
  console.log(`${SNAPSHOT} ${verb} from ${SCHEMA_URL}`);
  process.exit(0);
}

if (liveSerialised === snapshotSerialised) {
  console.log(`${SNAPSHOT} matches ${SCHEMA_URL}`);
  process.exit(0);
}

console.error(`DRIFT: ${SNAPSHOT} no longer matches ${SCHEMA_URL}`);
console.error("");
console.error("Refresh with:");
console.error("  node scripts/check-krova-spec-drift.mjs --write");
console.error("");
console.error("If the packaged schema is deliberately ahead of the live API (merged but not yet deployed), wait for the krova-cloud deploy rather than pulling the old schema back.");
process.exit(1);
