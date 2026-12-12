// Pure helpers for scripts/release.mjs, split out so node:test can cover them
// without running a release (release.mjs has side effects at import time).

export const cmpSemver = (a, b) => {
  const A = a.split(".").map(Number);
  const B = b.split(".").map(Number);
  for (let i = 0; i < 3; i++) {
    const d = (A[i] || 0) - (B[i] || 0);
    if (d) return d;
  }
  return 0;
};

// The version a package is at BEFORE this run releases anything: the higher of
// the version committed in git and the latest on npm. git only holds the
// version from the last time someone edited package.json by hand (the release
// script bumps it in the CI checkout and never commits it), so it lags npm.
// pnpm rewrites `workspace:*` to whatever package.json says at publish time, so
// a dependency that is NOT being released this run must still read as its real
// latest version or its dependents publish pinned to a stale one.
export const baselineVersion = (committed, latest) =>
  cmpSemver(committed, latest) >= 0 ? committed : latest;

// For every non-private package, the baseline version and whether package.json
// has to be rewritten to it. `latestOf(name)` returns the npm latest ("0.0.0"
// for a package never published).
export const planBaselines = (pkgs, latestOf) =>
  pkgs
    .filter((p) => !p.private)
    .map((p) => {
      const committed = p.json.version;
      const latest = latestOf(p.name);
      const version = baselineVersion(committed, latest);
      return { name: p.name, dir: p.dir, committed, latest, version, rewrite: version !== committed };
    });

// The next version for a package that is being released: the committed version
// when it is explicitly higher than npm (a manual major/minor bump wins),
// otherwise the npm latest with its patch incremented.
export const nextVersion = (committed, latest) => {
  if (cmpSemver(committed, latest) > 0) return committed;
  const parts = latest.split(".").map(Number);
  parts[2] = (parts[2] || 0) + 1;
  return parts.join(".");
};

// What a package's internal dependencies will be pinned to when it publishes:
// each dependency's version in `versions` (name -> version), which holds the
// baseline for packages not released this run and the new version for those
// that are.
export const pinsFor = (internalDeps, versions) =>
  internalDeps.map((dep) => ({ dep, version: versions.get(dep) }));

// Which packages release this run, and why. `ordered` is the topological list
// (internal dependencies before their dependents); each entry needs `name`,
// `private` and `deps` (its internal dependency names). `changed(entry)` says
// whether the package's OWN published surface changed since its last release.
//
// A package also releases when any internal dependency releases in the same
// run. pnpm rewrites `workspace:*` to the exact dependency version at publish
// time, so a dependent that is skipped keeps its previous exact pin: the
// published @krovacloud/mcp 0.6.6 stayed pinned to @krovacloud/sdk 0.8.6 after
// the sdk went to 0.8.7, and a consumer that installs both ends up with two SDK
// copies. A dependent whose dependencies were all skipped is left alone, and a
// private package never releases, so it never pulls a dependent in either.
// Because the walk is in topological order, the rule carries through a chain.
//
// Returns one entry per non-private package, in `ordered` order:
// { name, release, reason: "changed" | "dependency" | "unchanged", via }
// where `via` lists the released internal dependencies behind a "dependency".
export const planReleases = (ordered, changed) => {
  const released = new Set();
  const plan = [];
  for (const p of ordered) {
    if (p.private) continue;
    const via = p.deps.filter((d) => released.has(d));
    let reason = "unchanged";
    if (changed(p)) reason = "changed";
    else if (via.length > 0) reason = "dependency";
    const release = reason !== "unchanged";
    if (release) released.add(p.name);
    plan.push({ name: p.name, release, reason, via: reason === "dependency" ? via : [] });
  }
  return plan;
};
