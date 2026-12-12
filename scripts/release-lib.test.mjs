import assert from "node:assert/strict";
import { test } from "node:test";
import { baselineVersion, cmpSemver, nextVersion, pinsFor, planBaselines, planReleases } from "./release-lib.mjs";

test("cmpSemver compares numerically, not as strings", () => {
  assert.ok(cmpSemver("0.10.0", "0.9.0") > 0);
  assert.ok(cmpSemver("0.5.0", "0.5.2") < 0);
  assert.equal(cmpSemver("1.2.3", "1.2.3"), 0);
});

test("baselineVersion takes the higher of committed and npm latest", () => {
  // The bug: committed 0.5.0 in git, 0.5.2 on npm. The dependent must pin 0.5.2.
  assert.equal(baselineVersion("0.5.0", "0.5.2"), "0.5.2");
  // A manual bump ahead of npm wins.
  assert.equal(baselineVersion("1.0.0", "0.5.2"), "1.0.0");
  assert.equal(baselineVersion("0.1.0", "0.1.0"), "0.1.0");
  // Never published: the committed version stands.
  assert.equal(baselineVersion("0.1.0", "0.0.0"), "0.1.0");
});

test("planBaselines skips private packages and flags the ones that lag npm", () => {
  const pkgs = [
    { name: "@krovacloud/sdk", dir: "packages/sdk", private: false, json: { version: "0.5.0" } },
    { name: "@krovacloud/ai-sdk", dir: "packages/ai-sdk", private: false, json: { version: "0.1.0" } },
    { name: "internal", dir: "packages/internal", private: true, json: { version: "0.0.1" } },
  ];
  const latest = { "@krovacloud/sdk": "0.5.2", "@krovacloud/ai-sdk": "0.1.0", internal: "9.9.9" };
  const plan = planBaselines(pkgs, (name) => latest[name]);
  assert.deepEqual(
    plan.map((b) => [b.name, b.version, b.rewrite]),
    [
      ["@krovacloud/sdk", "0.5.2", true],
      ["@krovacloud/ai-sdk", "0.1.0", false],
    ]
  );
});

test("nextVersion patch-increments npm latest unless committed is explicitly higher", () => {
  assert.equal(nextVersion("0.1.0", "0.1.0"), "0.1.1");
  assert.equal(nextVersion("0.5.2", "0.5.2"), "0.5.3");
  // Never published: the committed version is the first release.
  assert.equal(nextVersion("0.1.0", "0.0.0"), "0.1.0");
  assert.equal(nextVersion("0.6.0", "0.5.2"), "0.6.0");
});

test("a dependent pins an unreleased dependency to its npm latest, a released one to its new version", () => {
  const versions = new Map([["@krovacloud/sdk", baselineVersion("0.5.0", "0.5.2")]]);
  assert.deepEqual(pinsFor(["@krovacloud/sdk"], versions), [{ dep: "@krovacloud/sdk", version: "0.5.2" }]);
  versions.set("@krovacloud/sdk", nextVersion("0.5.2", "0.5.2"));
  assert.deepEqual(pinsFor(["@krovacloud/sdk"], versions), [{ dep: "@krovacloud/sdk", version: "0.5.3" }]);
});

// The real graph: sdk and webhook are leaves, cli needs both, mcp and ai-sdk
// need the sdk, n8n-nodes-krova has no internal dependency. Topological order.
const graph = [
  { name: "@krovacloud/sdk", private: false, deps: [] },
  { name: "@krovacloud/ai-sdk", private: false, deps: ["@krovacloud/sdk"] },
  { name: "@krovacloud/webhook", private: false, deps: [] },
  { name: "@krovacloud/cli", private: false, deps: ["@krovacloud/sdk", "@krovacloud/webhook"] },
  { name: "@krovacloud/mcp", private: false, deps: ["@krovacloud/sdk"] },
  { name: "n8n-nodes-krova", private: false, deps: [] },
];
const changedOnly = (...names) => (p) => names.includes(p.name);
const summary = (plan) => plan.map((d) => [d.name, d.reason]);

test("planReleases releases a dependent whose dependency released, even when its own directory is unchanged", () => {
  // The 2026-12-12 incident: sdk changed, mcp did not, and mcp stayed pinned to the old sdk.
  const plan = planReleases(graph, changedOnly("@krovacloud/sdk"));
  assert.deepEqual(summary(plan), [
    ["@krovacloud/sdk", "changed"],
    ["@krovacloud/ai-sdk", "dependency"],
    ["@krovacloud/webhook", "unchanged"],
    ["@krovacloud/cli", "dependency"],
    ["@krovacloud/mcp", "dependency"],
    ["n8n-nodes-krova", "unchanged"],
  ]);
  assert.deepEqual(plan.find((d) => d.name === "@krovacloud/mcp").via, ["@krovacloud/sdk"]);
});

test("planReleases does not release a package that has no released internal dependency", () => {
  assert.deepEqual(planReleases(graph, changedOnly()).filter((d) => d.release), []);
  // webhook alone pulls in only its dependent, the cli. mcp, ai-sdk and sdk stay out.
  const plan = planReleases(graph, changedOnly("@krovacloud/webhook"));
  assert.deepEqual(
    plan.filter((d) => d.release).map((d) => d.name),
    ["@krovacloud/webhook", "@krovacloud/cli"]
  );
  assert.deepEqual(plan.find((d) => d.name === "@krovacloud/cli").via, ["@krovacloud/webhook"]);
});

test("planReleases keeps reason 'changed' for a package that both changed and has a released dependency", () => {
  const plan = planReleases(graph, changedOnly("@krovacloud/sdk", "@krovacloud/mcp"));
  const mcp = plan.find((d) => d.name === "@krovacloud/mcp");
  assert.equal(mcp.reason, "changed");
  assert.deepEqual(mcp.via, []);
});

test("planReleases carries the rule through a chain of dependents", () => {
  const chain = [
    { name: "a", private: false, deps: [] },
    { name: "b", private: false, deps: ["a"] },
    { name: "c", private: false, deps: ["b"] },
    { name: "d", private: false, deps: [] },
  ];
  assert.deepEqual(summary(planReleases(chain, changedOnly("a"))), [
    ["a", "changed"],
    ["b", "dependency"],
    ["c", "dependency"],
    ["d", "unchanged"],
  ]);
});

test("planReleases ignores private packages, and a private package never pulls a dependent in", () => {
  const withPrivate = [
    { name: "lib", private: true, deps: [] },
    { name: "pub", private: false, deps: ["lib"] },
  ];
  // `changed` says yes for the private one; it still must not release or force `pub`.
  assert.deepEqual(summary(planReleases(withPrivate, changedOnly("lib"))), [["pub", "unchanged"]]);
});

test("planReleases asks changed() once per non-private package, in order", () => {
  const asked = [];
  planReleases(graph, (p) => {
    asked.push(p.name);
    return false;
  });
  assert.deepEqual(asked, graph.map((p) => p.name));
});

test("a dependent released only to refresh its pin gets the dependency's new version from pinsFor", () => {
  // Mirrors the release loop: sdk at npm 0.8.7 releases as 0.8.8, then mcp (unchanged itself) pins it.
  const versions = new Map([["@krovacloud/sdk", baselineVersion("0.8.0", "0.8.7")]]);
  versions.set("@krovacloud/sdk", nextVersion("0.8.0", "0.8.7"));
  const plan = planReleases(graph, changedOnly("@krovacloud/sdk"));
  assert.equal(plan.find((d) => d.name === "@krovacloud/mcp").release, true);
  assert.deepEqual(pinsFor(["@krovacloud/sdk"], versions), [{ dep: "@krovacloud/sdk", version: "0.8.8" }]);
  // And the dependent's own version is an ordinary patch bump.
  assert.equal(nextVersion("0.6.0", "0.6.6"), "0.6.7");
});
