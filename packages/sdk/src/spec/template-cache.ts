import { createHmac, randomUUID } from "node:crypto";
import type { CreateCubeInput, Cube, KrovaClient, Snapshot } from "../client.js";
import { KrovaError } from "../error.js";
import { HostKeyMismatchError } from "../ssh.js";
import { type BootOptions, connectWithRetry, describeError, readCube, type SandboxSshKey, sleep, waitRunning } from "./boot.js";
import { commandScript, expandCommand, PREPARE_SCRIPT, RemoteCommandError, runScript, writeFileScript, writeMarker } from "./remote.js";
import { BUILDER_ID_LABEL, BUILDER_LABEL, RESERVED_BUILDER_LABELS, SPEC_HASH_LABEL } from "./builder-labels.js";
import { looksLikeSecretName } from "./dockerfile.js";
import type { Masker } from "./secrets.js";
import { type Command, type SandboxSpec, type SpecFile, SpecError } from "./types.js";

/**
 * The template build cache of `sandbox up`.
 *
 * A spec's setup (its `setup` command, `setupEnv` and baked files) is run once on a builder Cube,
 * and the builder's disk is kept as a template. The next `up` with the same setup forks that
 * template instead of running setup again. The key is the spec hash (`spec-hash=<h1-...>`).
 *
 * The cache is only ever a shortcut. A lookup, a build or a label that the API refuses, or an API
 * that does not have snapshot labels yet, never stops `up`: it carries on without the cache and
 * says why. A setup command that fails does stop `up`, because it would fail on the sandbox too.
 *
 * Trust. A template is a snapshot of a Cube, and anyone who can manage one Cube can label its
 * snapshot `spec-hash=<h>` and mark it a template. So a template is used only when its source Cube
 * (the builder) carries `sandbox-builder=<h>` and a `sandbox-builder-id` that only the owner of the
 * SSH key can work out for that Cube. Any other template with the label is never forked.
 */

export { BUILDER_ID_LABEL, BUILDER_LABEL, RESERVED_BUILDER_LABELS, SPEC_HASH_LABEL };

/** Templates older than this are not used (the image may have changed under an unchanged hash). */
export const DEFAULT_MAX_TEMPLATE_AGE_MS = 14 * 86_400_000;

const MIN_MS = 60_000;
const MAX_DELETE_AFTER_MINUTES = 43_200;
/** The builder's own deadline is the build timeout plus this, so a crashed run cleans up after itself. */
const BUILDER_GRACE_MS = 15 * MIN_MS;

export interface TemplateCacheOptions {
  /** Build a new template even when a good one exists, then delete the older builders of this hash. */
  fresh?: boolean;
  /** Do not use a template older than this, in ms. Default 14 days. */
  maxAgeMs?: number;
  /** The whole build must finish within this, in ms. Default: the spec's setup timeout plus 15 minutes. */
  buildTimeoutMs?: number;
  /** The pause between tries to delete a builder that has a snapshot in flight (409), in ms. Default 5000. */
  deleteRetryMs?: number;
  /** How long to keep trying to delete a builder, in ms. Default 600000. */
  deleteTimeoutMs?: number;
}

export type TemplateOutcome =
  | { hash: string; outcome: "hit"; snapshotId: string; builderCubeId: string }
  | { hash: string; outcome: "built"; snapshotId: string; builderCubeId: string }
  | { hash: string; outcome: "uncached"; reason: string };

/** The id of a builder: the first 32 hex digits of HMAC-SHA256(key = the SSH private key, message = "krova-sandbox-builder" NUL spaceId NUL hash NUL cubeId). */
export function builderOwnerId(spaceId: string, hash: string, privateKey: string | Uint8Array, cubeId: string): string {
  return createHmac("sha256", Buffer.from(privateKey)).update(`krova-sandbox-builder\0${spaceId}\0${hash}\0${cubeId}`).digest("hex").slice(0, 32);
}

/** True when this Cube is a builder that this key made for this hash. */
export function isOwnedBuilder(c: Cube, spaceId: string, hash: string, privateKey: string | Uint8Array): boolean {
  return (
    c.labels?.[BUILDER_LABEL] === hash &&
    c.labels?.[SPEC_HASH_LABEL] === hash &&
    c.labels?.[BUILDER_ID_LABEL] === builderOwnerId(spaceId, hash, privateKey, c.id)
  );
}

/** The hash of a Cube that carries the builder label and an id this key works out for it, or undefined. */
export function ownedBuilderHash(c: Cube, spaceId: string, privateKey: string | Uint8Array): string | undefined {
  const hash = c.labels?.[BUILDER_LABEL];
  return hash !== undefined && isOwnedBuilder(c, spaceId, hash, privateKey) ? hash : undefined;
}

/** Whether a snapshot or Cube answer carries labels at all: an API without snapshot labels sends none. */
const hasLabels = (t: Snapshot): boolean => typeof (t as { labels?: unknown }).labels === "object" && (t as { labels?: unknown }).labels !== null;

/** A step failed in a way that must stop `up` (the setup is wrong, the host is not trusted, or the user stopped it). */
class BuildFatal extends Error {}

/** The API cannot do what the cache needs. `up` goes on without the cache. */
class CacheUnavailable extends Error {}

export interface TemplateContext extends BootOptions {
  krova: KrovaClient;
  spaceId: string;
  spec: SandboxSpec;
  hash: string;
  sshPublicKey: string;
  cache: TemplateCacheOptions;
  readFile: (file: SpecFile) => Uint8Array;
  mask: Masker;
  /** Notes for the person running `up`; the first one that matters is the reason the cache was not used. */
  warnings: string[];
  onEvent?: (phase: "template", status: "start" | "done" | "skipped", detail?: string) => void;
  onOutput?: (text: string, stream: "stdout" | "stderr") => void;
}

/** Delete a Cube, trying again while the API says a snapshot of it is in flight (409). A Cube that is already gone counts as deleted. */
export async function deleteCubeWithRetry(
  krova: KrovaClient,
  spaceId: string,
  cubeId: string,
  options: { retryMs?: number; timeoutMs?: number } = {},
): Promise<void> {
  const deadline = Date.now() + (options.timeoutMs ?? 600_000);
  const retry = options.retryMs ?? 5000;
  for (;;) {
    try {
      await krova.cubes.delete(spaceId, cubeId);
      return;
    } catch (err) {
      if (err instanceof KrovaError && err.status === 404) return;
      if (!(err instanceof KrovaError && err.status === 409 && err.code !== "termination_protected") || Date.now() + retry > deadline) throw err;
      await sleep(retry);
    }
  }
}

function templateTime(t: Snapshot): number {
  const t0 = Date.parse(t.completedAt ?? t.createdAt);
  return Number.isNaN(t0) ? 0 : t0;
}

/** The newest template for the hash that is complete, young enough and whose builder this key made. */
async function findTemplate(ctx: TemplateContext): Promise<{ template: Snapshot; builder: Cube } | undefined> {
  const { krova, spaceId, hash } = ctx;
  const maxAge = ctx.cache.maxAgeMs ?? DEFAULT_MAX_TEMPLATE_AGE_MS;
  const list = await krova.templates.list(spaceId, { labels: { [SPEC_HASH_LABEL]: hash } });
  // An API without snapshot labels ignores the filter and sends every template, with no `labels` on any.
  if (list.some((t) => !hasLabels(t))) throw new CacheUnavailable("this Krova API does not have snapshot labels yet, so templates cannot be found by their setup hash");
  const candidates = list
    .filter((t) => t.labels?.[SPEC_HASH_LABEL] === hash && t.status === "complete" && t.isTemplate !== false && Date.now() - templateTime(t) <= maxAge)
    .sort((a, b) => templateTime(b) - templateTime(a));
  let unowned = 0;
  for (const template of candidates) {
    const builder = await readCube(krova, spaceId, template.sourceCubeId);
    if (builder !== undefined && isOwnedBuilder(builder, spaceId, hash, ctx.ssh.privateKey)) return { template, builder };
    unowned += 1;
  }
  if (unowned > 0) {
    ctx.warnings.push(`${unowned === 1 ? "A template" : `${unowned} templates`} with this setup hash exist${unowned === 1 ? "s" : ""} but ${unowned === 1 ? "was" : "were"} not built with this SSH key, so ${unowned === 1 ? "it was" : "they were"} not used.`);
  }
  if (list.length === 0) {
    // An empty answer cannot tell "no template" from "the filter was ignored": look at the unfiltered list.
    const all = await krova.templates.list(spaceId);
    if (all.some((t) => !hasLabels(t))) throw new CacheUnavailable("this Krova API does not have snapshot labels yet, so templates cannot be found by their setup hash");
  }
  return undefined;
}

/** A reason to skip the cache before any Cube is made: the plan has no manual snapshots. Best effort; anything unclear returns undefined. */
async function planReason(krova: KrovaClient): Promise<string | undefined> {
  try {
    const space = await krova.getSpace();
    const slug = space.plan?.slug ?? space.tier;
    const pricing = await krova.catalog.pricing();
    const plan = pricing.plans.find((p) => p.slug === slug);
    if (plan?.limits.maxManualSnapshotsPerCube === 0) return `the ${plan.name} plan has no manual snapshots, which a template needs (a paid plan has them)`;
  } catch {
    // The checks above are a shortcut. If they fail, try the build and let its own refusal speak.
  }
  return undefined;
}

function builderBody(ctx: TemplateContext, ttlMinutes: number): CreateCubeInput {
  const { spec, hash } = ctx;
  return {
    name: `sbx-builder-${hash.slice(3, 15)}`,
    image: spec.image as string,
    resources: spec.resources,
    sshPublicKey: ctx.sshPublicKey,
    labels: { [BUILDER_LABEL]: hash, [SPEC_HASH_LABEL]: hash },
    // The Cube deletes itself unless the build finishes. No backup on that delete, and no automatic snapshots meanwhile.
    deleteAfter: ttlMinutes,
    backupOnDelete: false,
    autoSnapshots: false,
    ...(spec.region !== undefined ? { region: spec.region } : {}),
  };
}

/** Run the setup on the builder: baked files, then the setup command with `setupEnv` only, then a marker and `sync`. */
async function runSetup(ctx: TemplateContext, builder: Cube, deadline: number): Promise<void> {
  const { spec, hash } = ctx;
  const shell = await connectWithRetry(ctx.krova, ctx.spaceId, builder.id, ctx);
  const onAbort = () => void shell.close().catch(() => {});
  ctx.signal?.addEventListener("abort", onAbort, { once: true });
  try {
    const quick = 60_000;
    const run = (script: string, extra: { timeoutMs: number; stdin?: string | Uint8Array; env?: Record<string, string>; name?: string }) =>
      runScript(shell, script, {
        mask: ctx.mask,
        timeoutMs: Math.max(1000, Math.min(extra.timeoutMs, deadline - Date.now())),
        ...(extra.stdin !== undefined ? { stdin: extra.stdin } : {}),
        ...(extra.env !== undefined ? { env: extra.env } : {}),
        ...(extra.name ? { commandName: extra.name } : {}),
        ...(ctx.onOutput ? { onOutput: (stream, text) => ctx.onOutput?.(text, stream) } : {}),
      });
    await run(PREPARE_SCRIPT, { timeoutMs: quick });
    for (const f of spec.files.filter((x) => x.phase === "setup")) {
      const bytes = f.content !== undefined ? Buffer.from(f.content, "utf8") : ctx.readFile(f);
      await run(writeFileScript(f.path, f.mode), { timeoutMs: quick, stdin: bytes });
    }
    if (spec.setup !== undefined) {
      const items = expandCommand(spec.setup);
      const results = await Promise.allSettled(
        items.map((item) => run(commandScript(item.command, spec.workdir, false), { timeoutMs: spec.timeoutsMs.setup, env: spec.setupEnv, name: item.name })),
      );
      const failed = results.find((r): r is PromiseRejectedResult => r.status === "rejected");
      if (failed) throw failed.reason;
    }
    // The marker makes a Cube forked from this disk skip setup, and a changed hash show a stale one.
    await run(writeMarker("setup.done", hash), { timeoutMs: quick });
    await run("sync", { timeoutMs: quick });
  } finally {
    ctx.signal?.removeEventListener("abort", onAbort);
    await Promise.race([shell.close().catch(() => {}), sleep(5000)]);
  }
}

async function waitStopped(ctx: TemplateContext, cubeId: string, deadline: number): Promise<void> {
  const interval = ctx.pollIntervalMs ?? 2000;
  for (;;) {
    if (ctx.signal?.aborted) throw new BuildFatal("Interrupted.");
    const c = await readCube(ctx.krova, ctx.spaceId, cubeId);
    if (c === undefined) throw new Error("The builder Cube went away before it was powered off.");
    if (c.state === "stopped") return;
    if (c.state === "error") throw new Error(`The builder Cube is in the error state${c.lastError ? ` (${c.lastError.message})` : ""}.`);
    if (Date.now() > deadline) throw new Error(`The builder Cube was not stopped within the build timeout (last state: ${c.state}).`);
    await sleep(interval);
  }
}

async function waitSnapshot(ctx: TemplateContext, cubeId: string, snapshotId: string, deadline: number): Promise<Snapshot> {
  const interval = ctx.pollIntervalMs ?? 2000;
  for (;;) {
    if (ctx.signal?.aborted) throw new BuildFatal("Interrupted.");
    const s = (await ctx.krova.snapshots.list(ctx.spaceId, cubeId)).find((x) => x.id === snapshotId);
    if (s?.status === "complete") return s;
    if (s === undefined || s.status === "failed") throw new Error(`The snapshot of the builder ${s === undefined ? "disappeared" : "failed"}.`);
    if (Date.now() > deadline) throw new Error(`The snapshot was not complete within the build timeout (last status: ${s.status}).`);
    await sleep(interval);
  }
}

/** Build a template on a new builder Cube. On any failure the builder is deleted. */
async function buildTemplate(ctx: TemplateContext): Promise<{ template: Snapshot; builder: Cube }> {
  const { krova, spaceId, hash } = ctx;
  const buildTimeout = ctx.cache.buildTimeoutMs ?? ctx.spec.timeoutsMs.setup + BUILDER_GRACE_MS;
  const deadline = Date.now() + buildTimeout;
  const ttlMinutes = Math.min(MAX_DELETE_AFTER_MINUTES, Math.max(5, Math.ceil((buildTimeout + BUILDER_GRACE_MS) / MIN_MS)));
  let builderId: string | undefined;
  try {
    const made = await krova.cubes.create(spaceId, builderBody(ctx, ttlMinutes), { idempotencyKey: `sandbox-builder-${randomUUID()}` });
    builderId = made.id;
    // Bind the builder to this key and to this one Cube, before anything is built on it.
    let builder = await krova.cubes.setLabels(spaceId, made.id, {
      [BUILDER_LABEL]: hash,
      [SPEC_HASH_LABEL]: hash,
      [BUILDER_ID_LABEL]: builderOwnerId(spaceId, hash, ctx.ssh.privateKey, made.id),
    });
    builder = await waitRunning(krova, spaceId, builder, ctx);
    await runSetup(ctx, builder, deadline);
    await krova.cubes.powerOff(spaceId, made.id);
    await waitStopped(ctx, made.id, deadline);
    const snap = await krova.snapshots.create(spaceId, made.id, { name: `template-${hash}` }, { idempotencyKey: `sandbox-template-${randomUUID()}` });
    if (!hasLabels(snap)) throw new CacheUnavailable("this Krova API does not have snapshot labels yet, so the template could not be found again");
    await waitSnapshot(ctx, made.id, snap.id, deadline);
    // The template mark and its label in one call. Only after that is the builder kept for good: a crash
    // before this point leaves a builder that deletes itself, template and all, which is a clean miss.
    const marked = await krova.snapshots.setTemplate(spaceId, made.id, snap.id, { isTemplate: true, labels: { [SPEC_HASH_LABEL]: hash } });
    if (marked.isTemplate !== true || marked.labels?.[SPEC_HASH_LABEL] !== hash) {
      throw new CacheUnavailable("the API did not save the template label (it may not support snapshot labels yet)");
    }
    const kept = await krova.cubes.setDeleteAfter(spaceId, made.id, null);
    if (kept.deleteAt !== null && kept.deleteAt !== undefined) throw new Error("The API did not clear the builder's deadline, so the template would be deleted with it.");
    return { template: marked, builder: kept };
  } catch (err) {
    const fatal = ctx.signal?.aborted === true || err instanceof BuildFatal || err instanceof RemoteCommandError || err instanceof SpecError || (err instanceof HostKeyMismatchError && err.fingerprint !== undefined);
    if (builderId !== undefined) await removeBuilder(ctx, builderId);
    if (fatal) {
      const why = ctx.signal?.aborted ? "Interrupted before the template was built." : describeError(err);
      throw new BuildFatal(ctx.signal?.aborted ? why : err instanceof RemoteCommandError ? `the setup failed on the template builder: ${why}` : why);
    }
    throw err;
  }
}

/** Delete a builder after a failure. If it cannot be deleted, say so: it is kept (and rents its disk) until it is. */
async function removeBuilder(ctx: TemplateContext, builderId: string): Promise<void> {
  try {
    await deleteCubeWithRetry(ctx.krova, ctx.spaceId, builderId, { ...(ctx.cache.deleteRetryMs !== undefined ? { retryMs: ctx.cache.deleteRetryMs } : {}), ...(ctx.cache.deleteTimeoutMs !== undefined ? { timeoutMs: ctx.cache.deleteTimeoutMs } : {}) });
  } catch (err) {
    ctx.warnings.push(
      `The template builder Cube ${builderId} could not be deleted (${describeError(err)}). It deletes itself when its deadline passes if it still has one; otherwise delete it with sandbox prune or by id.`,
    );
  }
}

/** Every Cube of this key that is a finished builder of the hash: it has a template, so it has no deadline. */
async function finishedBuilders(ctx: TemplateContext): Promise<Cube[]> {
  const cubes = await ctx.krova.cubes.listAll(ctx.spaceId, { labels: { [BUILDER_LABEL]: ctx.hash } });
  return cubes.filter(
    (c) => c.state !== "deleted" && c.operation !== "deleting" && c.deleteAt === null && isOwnedBuilder(c, ctx.spaceId, ctx.hash, ctx.ssh.privateKey),
  );
}

/**
 * After a new template is in place, delete this hash's older finished builders (their disks rent
 * until they go, and the template goes with its builder): the ones past the max age, or with
 * `fresh`, every one made before the new builder. A builder that is still being built has a
 * deadline and is never touched. A failure here is a note, not an error.
 */
async function removeOlderBuilders(ctx: TemplateContext, keep: Cube): Promise<void> {
  try {
    const maxAge = ctx.cache.maxAgeMs ?? DEFAULT_MAX_TEMPLATE_AGE_MS;
    const mine = Date.parse(keep.createdAt);
    for (const old of await finishedBuilders(ctx)) {
      if (old.id === keep.id) continue;
      const created = Date.parse(old.createdAt);
      const expired = Date.now() - created > maxAge;
      const olderThanMine = !Number.isNaN(mine) && created < mine;
      if (expired || (ctx.cache.fresh === true && olderThanMine)) await removeBuilder(ctx, old.id);
    }
  } catch (err) {
    ctx.warnings.push(`Older template builders were not cleaned up (${describeError(err)}). Run sandbox prune.`);
  }
}

/**
 * Find or build the template for a spec's setup. Returns what to do next: fork `snapshotId`, or
 * carry on without the cache (`uncached`, with the reason, also pushed to `warnings`). It throws only
 * for a setup that failed, an untrusted host, or an interrupt.
 */
export async function prepareTemplate(ctx: TemplateContext): Promise<TemplateOutcome> {
  const { krova, spaceId, hash } = ctx;
  const emit = ctx.onEvent ?? (() => {});
  emit("template", "start", `setup hash ${hash}`);
  const uncached = (reason: string): TemplateOutcome => {
    ctx.warnings.push(`The template cache was not used: ${reason}. Setup runs on the sandbox Cube instead.`);
    emit("template", "skipped", reason);
    return { hash, outcome: "uncached", reason };
  };
  const unavailable = (err: unknown): TemplateOutcome => {
    if (ctx.signal?.aborted) throw new BuildFatal("Interrupted.");
    return uncached(err instanceof CacheUnavailable ? err.message : describeError(err));
  };

  if (ctx.cache.fresh !== true) {
    try {
      const found = await findTemplate(ctx);
      if (found) {
        emit("template", "done", `forking the template ${found.template.id}, so setup is skipped`);
        return { hash, outcome: "hit", snapshotId: found.template.id, builderCubeId: found.builder.id };
      }
    } catch (err) {
      return unavailable(err);
    }
  }
  const reason = await planReason(krova);
  if (reason !== undefined) return uncached(reason);
  try {
    emit("template", "start", ctx.cache.fresh ? "building a new template (fresh)" : "no usable template: building one");
    const built = await buildTemplate(ctx);
    await removeOlderBuilders(ctx, built.builder);
    emit("template", "done", `built the template ${built.template.id}`);
    return { hash, outcome: "built", snapshotId: built.template.id, builderCubeId: built.builder.id };
  } catch (err) {
    if (err instanceof BuildFatal) throw err;
    return unavailable(err);
  }
}

export { BuildFatal };

/** The text of every string in a command spec. */
function commandStrings(command: Command): string[] {
  if (typeof command === "string") return [command];
  if (Array.isArray(command)) return command;
  return Object.values(command).flatMap((c) => (typeof c === "string" ? [c] : c));
}

/**
 * Refuse a spec whose setup holds a secret. A template keeps everything setup wrote, and anyone who
 * can fork it can read the disk, so a secret in a setup command, a `setupEnv` value or a baked
 * file would be handed to them. A `setupEnv` name that looks like a secret is refused too. Secrets
 * belong in `secrets`, which reach only the sandbox Cube and never a template. Throws a
 * {@link SpecError}; the message names the place and never the value.
 */
export function assertNoSecretsInSetup(spec: SandboxSpec, secretValues: Readonly<Record<string, string>>, readFile: (file: SpecFile) => Uint8Array): void {
  const issues: { path: string; message: string }[] = [];
  for (const name of Object.keys(spec.setupEnv)) {
    if (looksLikeSecretName(name)) {
      issues.push({ path: `/setupEnv/${name}`, message: "the name looks like a secret. setupEnv is baked into a template that anyone who can fork it can read. Pass it as a secret instead, which reaches the sandbox Cube only." });
    }
  }
  const places: { path: string; text: string }[] = [];
  if (spec.setup !== undefined) commandStrings(spec.setup).forEach((text) => places.push({ path: "/setup", text }));
  for (const [k, v] of Object.entries(spec.setupEnv)) places.push({ path: `/setupEnv/${k}`, text: v });
  spec.files.forEach((f, i) => {
    if (f.phase === "setup") places.push({ path: `/files/${i}`, text: f.content ?? Buffer.from(readFile(f)).toString("latin1") });
  });
  for (const [name, value] of Object.entries(secretValues)) {
    for (const place of places) {
      if (value !== "" && (place.text.includes(value) || place.text.includes(Buffer.from(value, "utf8").toString("latin1")))) {
        issues.push({ path: place.path, message: `holds the value of the secret ${name}. A secret in setup would be baked into the template. Remove it; the secret is written to the sandbox Cube after setup.` });
        break;
      }
    }
  }
  if (issues.length > 0) throw new SpecError(issues);
}
