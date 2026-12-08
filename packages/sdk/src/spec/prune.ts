import type { Cube, KrovaClient } from "../client.js";
import { describeError, type SandboxSshKey } from "./boot.js";
import { BUILDER_LABEL, SPEC_HASH_LABEL } from "./builder-labels.js";
import { deleteCubeWithRetry, ownedBuilderHash } from "./template-cache.js";

export interface SandboxPruneOptions {
  spaceId: string;
  /** The SSH key that `up` used. Only builders that this key made are touched. */
  ssh: Pick<SandboxSshKey, "privateKey">;
  /** How many of the newest finished builders to keep for each setup hash. Default 1. */
  keep?: number;
  /** Also delete finished builders older than this, in ms, whatever `keep` says. */
  maxAgeMs?: number;
  /** Say what would be deleted and delete nothing. */
  dryRun?: boolean;
  /** The pause between tries to delete a builder with a snapshot in flight (409), in ms. Default 5000. */
  deleteRetryMs?: number;
  /** How long to keep trying to delete one builder, in ms. Default 600000. */
  deleteTimeoutMs?: number;
}

export interface SandboxPruneResult {
  dryRun: boolean;
  /** Builders deleted (or, with `dryRun`, that would be). Deleting a builder deletes its template: a template cannot outlive its Cube. */
  deleted: { id: string; hash: string; reason: "no-template" | "over-keep" | "expired"; createdAt: string }[];
  kept: { id: string; hash: string; createdAt: string }[];
  skipped: { id: string; reason: "not-owned" | "in-progress" | "delete-failed"; detail?: string }[];
}

/**
 * Delete the template builders that are no longer wanted. A template lives in the disk of its
 * builder Cube, which rents its disk until it is deleted, so pruning a template means deleting its
 * builder. Only builders that this SSH key made are touched (a Cube with the label
 * `sandbox-builder` set by someone else is reported as `not-owned` and left alone), and a builder
 * that is still being built (it has a deadline) is left to finish. For each setup hash the newest
 * `keep` finished builders stay; a finished builder whose template is gone, or that is older than
 * `maxAgeMs`, goes.
 */
export async function sandboxPrune(krova: KrovaClient, options: SandboxPruneOptions): Promise<SandboxPruneResult> {
  const keep = options.keep ?? 1;
  if (!Number.isInteger(keep) || keep < 0) throw new TypeError("keep must be a whole number of builders, 0 or more.");
  const result: SandboxPruneResult = { dryRun: options.dryRun === true, deleted: [], kept: [], skipped: [] };
  const all = await krova.cubes.listAll(options.spaceId);
  const builders = all.filter((c) => c.labels?.[BUILDER_LABEL] !== undefined && c.state !== "deleted" && c.operation !== "deleting");
  const finished = new Map<string, Cube[]>();
  const plan: { cube: Cube; hash: string; reason: "no-template" | "over-keep" | "expired" }[] = [];
  for (const c of builders) {
    const hash = ownedBuilderHash(c, options.spaceId, options.ssh.privateKey);
    if (hash === undefined) {
      result.skipped.push({ id: c.id, reason: "not-owned" });
      continue;
    }
    if (c.deleteAt !== null) {
      result.skipped.push({ id: c.id, reason: "in-progress" });
      continue;
    }
    const snapshots = await krova.snapshots.list(options.spaceId, c.id);
    const hasTemplate = snapshots.some((s) => s.status === "complete" && s.isTemplate && s.labels?.[SPEC_HASH_LABEL] === hash);
    if (!hasTemplate) plan.push({ cube: c, hash, reason: "no-template" });
    else finished.set(hash, [...(finished.get(hash) ?? []), c]);
  }
  for (const [hash, cubes] of finished) {
    cubes.sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt));
    cubes.forEach((cube, index) => {
      const expired = options.maxAgeMs !== undefined && Date.now() - Date.parse(cube.createdAt) > options.maxAgeMs;
      if (expired) plan.push({ cube, hash, reason: "expired" });
      else if (index >= keep) plan.push({ cube, hash, reason: "over-keep" });
      else result.kept.push({ id: cube.id, hash, createdAt: cube.createdAt });
    });
  }
  for (const item of plan) {
    const entry = { id: item.cube.id, hash: item.hash, reason: item.reason, createdAt: item.cube.createdAt };
    if (options.dryRun) {
      result.deleted.push(entry);
      continue;
    }
    try {
      await deleteCubeWithRetry(krova, options.spaceId, item.cube.id, {
        ...(options.deleteRetryMs !== undefined ? { retryMs: options.deleteRetryMs } : {}),
        ...(options.deleteTimeoutMs !== undefined ? { timeoutMs: options.deleteTimeoutMs } : {}),
      });
      result.deleted.push(entry);
    } catch (err) {
      result.skipped.push({ id: item.cube.id, reason: "delete-failed", detail: describeError(err) });
    }
  }
  return result;
}
