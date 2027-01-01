// ⛔ `openapi-typescript` must see TypeScript 5, and this hook is the only thing keeping `pnpm --filter @krovacloud/sdk gen` alive.
//
// It declares `"peerDependencies": { "typescript": "^5.x" }` and calls `ts.factory.createKeywordTypeNode` at module load. This repo is on typescript@7, whose JS API does not expose `ts.factory`, so the generator dies on import with `TypeError: Cannot read properties of undefined (reading 'createKeywordTypeNode')`.
//
// pnpm only WARNS on an unmet peer range, so the mismatch is invisible until someone runs the generator. `scripts/check-openapi-drift.mjs` fails CI on drift between the snapshot and the live spec, and the generator is how the committed `src/generated/types.ts` is refreshed from the snapshot.
//
// History: pnpm 11 honoured `overrides: { "openapi-typescript>typescript": "5.9.3" }` by turning the peer into a real dependency. pnpm 12 only rewrites the peer range and still links the importer's typescript@7, so the override stopped working and the generator failed again. This hook does the same job explicitly: it drops the peer and gives openapi-typescript its own typescript@5.9.3.
//
// 7.13.0 is the LATEST openapi-typescript (checked 2026-10-25) and still peers on ^5.x. Delete this file the day it supports typescript 7, and not before: `pnpm --filter @krovacloud/sdk gen` is the check.
module.exports = {
  hooks: {
    readPackage(pkg) {
      if (pkg.name === "openapi-typescript" && pkg.peerDependencies && pkg.peerDependencies.typescript) {
        delete pkg.peerDependencies.typescript;
        pkg.dependencies = { ...pkg.dependencies, typescript: "5.9.3" };
      }
      return pkg;
    },
  },
};
