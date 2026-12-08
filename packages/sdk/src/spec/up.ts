import { createHash, createHmac, randomUUID } from "node:crypto";
import ssh2 from "ssh2";
import type { CreateCubeInput, Cube, KrovaClient } from "../client.js";
import { KrovaError } from "../error.js";
import { type CubeShell, shellQuote } from "../ssh.js";
import { type BootOptions, connectWithRetry, describeError, readCube, type SandboxSshKey, sleep, waitRunning } from "./boot.js";
import { canonicalJson, specHash } from "./hash.js";
import { readBakedFile } from "./load.js";
import {
  commandScript,
  expandCommand,
  KROVA_DIR,
  markerExists,
  PREPARE_SCRIPT,
  runScript,
  writeFileScript,
  writeKrovaFileScript,
  writeMarker,
} from "./remote.js";
import { assertMaskable, type Masker, maskSecrets, renderEnvFile } from "./secrets.js";
import { assertNoSecretsInSetup, BuildFatal, prepareTemplate, type TemplateCacheOptions, type TemplateOutcome } from "./template-cache.js";
import type { Command, ReadyCheck, SandboxSpec, SpecFile } from "./types.js";
import { SpecError } from "./types.js";

const { utils } = ssh2;

/** The label every sandbox Cube carries; its value is the sandbox name. */
export const SANDBOX_LABEL = "sandbox";

/** The steps `up` goes through, in order. */
export type UpPhase = "validate" | "find" | "template" | "create-cube" | "boot" | "ssh" | "setup" | "env" | "create" | "services" | "start" | "ready";

export interface UpEvent {
  phase: UpPhase;
  status: "start" | "done" | "skipped";
  /** A short plain sentence. It never holds a secret value. */
  detail?: string;
}

export interface UpOutput {
  phase: UpPhase;
  stream: "stdout" | "stderr";
  /** Masked: a secret value in it is replaced with `***`. */
  text: string;
}

export type { SandboxSshKey };

export interface SandboxUpOptions {
  spaceId: string;
  spec: SandboxSpec;
  /** Values of the secrets the spec names, from {@link resolveSecrets}. A required name without one stops `up` before any API call. */
  secretValues: Readonly<Record<string, string>>;
  ssh: SandboxSshKey;
  /** Keep a Cube that this call created when a phase fails. Default: delete it. */
  keepOnFailure?: boolean;
  /** The bytes of a `from` file. Default: read from disk. */
  readFile?: (file: SpecFile) => Uint8Array;
  onEvent?: (event: UpEvent) => void;
  onOutput?: (output: UpOutput) => void;
  /** How often to look at a booting Cube, in ms. Default 2000. */
  pollIntervalMs?: number;
  /** How long to wait for the Cube to be running, in ms. Default 300000. */
  bootTimeoutMs?: number;
  /** How long to try SSH before giving up, in ms. Default 180000. */
  sshTimeoutMs?: number;
  /** The pause between SSH tries, in ms. Default 2000. */
  sshRetryMs?: number;
  /**
   * An Idempotency-Key for the create. Default: one made from the Space, the sandbox name, the
   * create request and a 10-minute window, so two `up` runs started together for one sandbox
   * send the same key and make one Cube.
   */
  idempotencyKey?: string;
  /** How long to wait for a Cube that another run is binding to its owner, in ms. Default 20000. */
  ownershipWaitMs?: number;
  /**
   * The template build cache. By default a spec with an image and a setup (a `setup` command or a
   * baked file) is built once on a builder Cube whose disk is kept as a template, and the next run
   * with the same setup forks it. `false` turns the cache off. `fresh` builds a new template even
   * when one exists, and `maxAgeMs` (default 14 days) is how old a template may be. A cache that
   * cannot be used never stops `up`: the setup runs on the sandbox Cube and a warning says why.
   */
  templateCache?: false | TemplateCacheOptions;
  /**
   * Stop the run. Once the Cube exists, an abort stops the SSH work and deletes the Cube if this
   * call made it (unless `keepOnFailure`; then it is kept and the error says so). A Cube that
   * this call only found is never deleted. The caller decides what aborts: the CLI aborts on
   * SIGINT and SIGTERM.
   */
  signal?: AbortSignal;
}

export interface SandboxUpResult {
  name: string;
  cubeId: string;
  /** True when this call made the Cube; false when it found one by its label. */
  created: boolean;
  state: string;
  host: string;
  port: number;
  user: string;
  image: string;
  /** The template hash, when the spec has an image (not a template). */
  specHash?: string;
  /**
   * What the template cache did, when this call made a Cube from a spec with a setup: `hit` (forked a
   * template, so setup was skipped), `built` (built one, then forked it) or `uncached` (the cache was
   * not used; `reason` says why, and setup ran on the sandbox Cube). Absent when the spec has no
   * setup, the Cube already existed, or `templateCache` is false.
   */
  template?: TemplateOutcome;
  /** Names of the secrets written to the Cube. */
  secrets: string[];
  /** Optional secrets that had no value. */
  skippedSecrets: string[];
  warnings: string[];
}

/** `up` failed. The Cube is deleted unless `keepOnFailure` was set or the Cube was not made by this call. */
export class SandboxUpError extends Error {
  readonly phase: UpPhase;
  readonly cubeId: string | undefined;
  /** True when a Cube made by this call was deleted because of the failure. */
  readonly deleted: boolean;

  constructor(init: { phase: UpPhase; message: string; cubeId?: string | undefined; deleted: boolean; kept?: boolean; cause?: unknown }) {
    const tail =
      init.cubeId === undefined
        ? ""
        : init.deleted
          ? ` The new Cube ${init.cubeId} was deleted.`
          : init.kept
            ? ` The Cube ${init.cubeId} was kept; delete it with sandbox down when you are done.`
            : ` The Cube ${init.cubeId} was not made by this call and was left as it is.`;
    super(`sandbox up failed in the ${init.phase} step: ${init.message}${tail}`, init.cause === undefined ? undefined : { cause: init.cause });
    this.name = "SandboxUpError";
    this.phase = init.phase;
    this.cubeId = init.cubeId;
    this.deleted = init.deleted;
  }
}

/** `ssh-ed25519 AAAA...`: the line a Cube's authorized_keys takes, from a private key. */
export function publicKeyFromPrivate(privateKey: string | Uint8Array, passphrase?: string): string {
  const parsed = utils.parseKey(Buffer.from(privateKey), passphrase);
  const key = Array.isArray(parsed) ? parsed[0] : parsed;
  if (key === undefined || key instanceof Error) {
    throw new TypeError(
      "The SSH private key could not be read. Give an OpenSSH or PEM private key, and its passphrase if it has one.",
    );
  }
  return `${key.type} ${key.getPublicSSH().toString("base64")}`;
}

/** The second label of a sandbox Cube: an id only the owner of the SSH key can work out. */
export const SANDBOX_ID_LABEL = "sandbox-id";

/**
 * The label a Cube carries only between its creation and the moment `up` binds it to its owner:
 * a random value that belongs to one run. A run that finds its own value on the Cube the API
 * answered knows that this call made that Cube (and not an earlier call whose answer the API
 * repeated). It is replaced by `sandbox-id` at once, so the Cube keeps 32 labels at most.
 */
export const SANDBOX_RUN_LABEL = "sandbox-run";

/**
 * The value of the `sandbox-id` label of one Cube: the first 32 hex digits of
 * HMAC-SHA256(key = the SSH private key as text or bytes, message =
 * "krova-sandbox-id" NUL spaceId NUL name NUL cubeId). The label `sandbox=<name>` can be set by
 * hand by anyone who may manage Cubes, and a label can be copied from one Cube to another; this
 * value cannot be worked out without the key, and it names the Cube it is on, so a copy on a
 * different Cube does not match. It does not reveal the key.
 */
export function sandboxOwnerId(spaceId: string, name: string, privateKey: string | Uint8Array, cubeId: string): string {
  return createHmac("sha256", ownerKeyBytes(privateKey))
    .update(`krova-sandbox-id\0${spaceId}\0${name}\0${cubeId}`)
    .digest("hex")
    .slice(0, 32);
}

/**
 * The bytes that key the HMAC. A key file that is PEM text (it starts with `-----BEGIN` after
 * leading white space) is made independent of how it was saved: line endings CRLF and CR become
 * LF, white space at the end of each line is removed, and white space (and blank lines) before
 * the first and after the last line are removed. The result is UTF-8. Anything else is used as
 * its bytes, unchanged. The key is NOT decoded or re-encoded: a key re-encrypted with
 * `ssh-keygen -p` has other bytes and so another id, and `down` then leaves its Cube alone.
 */
export function ownerKeyBytes(privateKey: string | Uint8Array): Buffer {
  const raw = Buffer.from(privateKey);
  const text = raw.toString("utf8");
  if (!/^\s*-----BEGIN /.test(text)) return raw;
  const lines = text.replace(/\r\n?/g, "\n").split("\n").map((l) => l.replace(/[ \t\f\v]+$/, ""));
  while (lines.length > 0 && lines[0] === "") lines.shift();
  while (lines.length > 0 && lines[lines.length - 1] === "") lines.pop();
  if (lines.length > 0) lines[0] = (lines[0] as string).replace(/^[ \t\f\v]+/, "");
  return Buffer.from(lines.join("\n"), "utf8");
}

/** True when this Cube carries the `sandbox-id` that this key works out for it. */
export function isOwnedCube(c: Cube, spaceId: string, name: string, privateKey: string | Uint8Array): boolean {
  return c.labels?.[SANDBOX_ID_LABEL] === sandboxOwnerId(spaceId, name, privateKey, c.id);
}

/**
 * The Cubes that carry the label `sandbox=<name>`, leaving out one that is being deleted. The
 * label is checked again here on every Cube the API returned, so a filter that matches loosely
 * (or a reply that is not what was asked for) cannot add a Cube that does not carry it.
 */
export async function findSandboxCubes(krova: KrovaClient, spaceId: string, name: string): Promise<Cube[]> {
  const cubes = await krova.cubes.listAll(spaceId, { labels: { [SANDBOX_LABEL]: name } });
  return cubes.filter((c) => c.labels?.[SANDBOX_LABEL] === name && c.state !== "deleted" && c.operation !== "deleting");
}

/** True when the Cube is protected from deletion. This tool never deletes or powers off such a Cube. */
export const isProtectedCube = (c: Cube): boolean => c.terminationProtection === true;

/** The labels `up` writes when it binds a Cube: the labels the Cube has now, without `sandbox-run`, plus `sandbox=<name>` and `sandbox-id=<id>`. */
export function boundLabels(current: Readonly<Record<string, string>>, name: string, ownerId: string): Record<string, string> {
  const labels = { ...current };
  delete labels[SANDBOX_RUN_LABEL];
  labels[SANDBOX_LABEL] = name;
  labels[SANDBOX_ID_LABEL] = ownerId;
  return labels;
}

/** The create request. With `runId`, the Cube also carries `sandbox-run=<runId>` until `up` binds it. */
export function createBody(spec: SandboxSpec, sshPublicKey: string, runId?: string): CreateCubeInput {
  const resources =
    spec.template === undefined ? spec.resources : { vcpu: spec.resources.vcpu, ramGb: spec.resources.ramGb };
  const body: CreateCubeInput = {
    name: spec.name,
    resources,
    sshPublicKey,
    labels: { ...spec.labels, [SANDBOX_LABEL]: spec.name, ...(runId !== undefined ? { [SANDBOX_RUN_LABEL]: runId } : {}) },
  };
  if (spec.template !== undefined) body.snapshotId = spec.template;
  else if (spec.image !== undefined) body.image = spec.image;
  if (spec.region !== undefined) body.region = spec.region;
  if (spec.ttlMinutes !== null) {
    body.sandbox = true;
    body.deleteAfter = spec.ttlMinutes;
  }
  if (spec.idle) {
    body.idleTimeoutMinutes = spec.idle.afterMinutes;
    body.idleAction = spec.idle.action;
  }
  return body;
}

const IDEMPOTENCY_WINDOW_MS = 10 * 60 * 1000;

/**
 * The Idempotency-Key of a create: the same for the same Space, name and request within a
 * 10-minute window, and different for a different request (the API answers one key with one
 * request body only). Two `up` runs started together for one sandbox send the same key.
 */
function stableIdempotencyKey(spaceId: string, name: string, body: CreateCubeInput): string {
  const digest = createHash("sha256").update(`${spaceId}\0${name}\0${canonicalJson(body)}`).digest("hex").slice(0, 32);
  return `sandbox-${digest}-${Math.floor(Date.now() / IDEMPOTENCY_WINDOW_MS)}`;
}

/** The 422 the API answers a create with when its Idempotency-Key was first used for a different body (krova-cloud `lib/api/idempotency.ts`). */
function isKeyReused(err: unknown): boolean {
  if (!(err instanceof KrovaError) || err.status !== 422) return false;
  const body = err.body as { code?: unknown } | undefined;
  return err.code === "idempotency_key_reused" || body?.code === "idempotency_key_reused" || /idempotency/i.test(err.message);
}

/**
 * Return the Cube once it carries the `sandbox-id` that this key works out for it, or refuse. A
 * Cube that has the run label and no id is another run's, between its create and its bind: wait
 * for it (up to `ownershipWaitMs`). Anything else, a label put on by hand or copied from another
 * Cube, is refused before any login or secret.
 */
async function confirmOwned(krova: KrovaClient, spaceId: string, start: Cube, name: string, options: SandboxUpOptions): Promise<Cube> {
  const deadline = Date.now() + (options.ownershipWaitMs ?? 20_000);
  const poll = Math.min(options.pollIntervalMs ?? 2000, 1000);
  let current = start;
  for (;;) {
    if (isOwnedCube(current, spaceId, name, options.ssh.privateKey)) return current;
    const inCreation = current.labels?.[SANDBOX_ID_LABEL] === undefined && current.labels?.[SANDBOX_RUN_LABEL] !== undefined;
    if (!inCreation || Date.now() >= deadline || options.signal?.aborted) {
      throw new SandboxUpError({
        phase: "find",
        message: `The Cube ${current.id} carries the label sandbox=${name} but not the ${SANDBOX_ID_LABEL} that sandbox up works out from this SSH key for this Cube, so it was not made by this tool with this key (a label can be set by hand or copied from another Cube). No secret was sent to it and nothing was changed. Choose another name, or use the key that made it. (If it is what an earlier sandbox up left unfinished, it has a sandbox-run label and no sandbox-id, and sandbox down removes it once it is 15 minutes old.)`,
        cubeId: current.id,
        deleted: false,
      });
    }
    await sleep(poll);
    const next = await readCube(krova, spaceId, current.id);
    if (next === undefined) {
      throw new SandboxUpError({ phase: "find", message: `The Cube ${current.id} went away while waiting for it to be bound to its owner. Run up again.`, cubeId: current.id, deleted: false });
    }
    current = next;
  }
}

/**
 * Bring a sandbox up from a spec, or find it again.
 *
 * It looks for a Cube labeled `sandbox=<name>`. With none it creates one (no `userData`, an
 * Idempotency-Key, the secrets nowhere in the request), waits for it to run, logs in over SSH
 * with host keys pinned by the API, and then runs the phases:
 *
 * 1. setup, the first time only, with `setupEnv` and no env or secrets (they are not on the Cube yet).
 * 2. env and secrets are written to `~/.krova/env` and `~/.krova/secrets.env`, mode 0600, from stdin.
 * 3. create (files, commands, services), the first time only.
 * 4. start, every time.
 * 5. ready, retried until it passes or `timeouts.ready` ends.
 *
 * A second call finds the same Cube and makes no new one. A failure after this call made the
 * Cube deletes it, unless `keepOnFailure`. A required secret with no value, a key that cannot be
 * read, or a spec this version cannot run stops it before any API call.
 */
export async function sandboxUp(krova: KrovaClient, options: SandboxUpOptions): Promise<SandboxUpResult> {
  const { spec, spaceId } = options;
  const emit = (event: UpEvent) => options.onEvent?.(event);

  // ---- Before any API call ----
  emit({ phase: "validate", status: "start" });
  // Own properties only: a secret named toString must not be found on Object.prototype.
  const has = (name: string): boolean => Object.hasOwn(options.secretValues, name);
  const missing = spec.secrets.filter((s) => s.required && !has(s.name)).map((s) => s.name);
  if (missing.length > 0) {
    throw new SpecError([{ path: "/secrets", message: `Required secrets have no value: ${missing.join(", ")}. Nothing was created.` }]);
  }
  if (spec.sync !== undefined) {
    throw new SpecError([
      { path: "/sync", message: "sync is in the spec format but this version of the tool cannot run it yet. Remove it, or copy the folder with krova sync. Nothing was created." },
    ]);
  }
  const sshPublicKey = options.ssh.publicKey ?? publicKeyFromPrivate(options.ssh.privateKey, options.ssh.passphrase);
  const readFile = options.readFile ?? readBakedFile;
  const hash = spec.image === undefined ? undefined : specHash(spec, readFile);
  const secretValues = Object.create(null) as Record<string, string>;
  for (const s of spec.secrets) {
    if (has(s.name)) secretValues[s.name] = options.secretValues[s.name] as string;
  }
  assertMaskable(secretValues);
  // A spec with an image and a setup gets a template. Its setup is baked into a disk that anyone who can fork it can read.
  const cacheOptions: TemplateCacheOptions | undefined = options.templateCache === false ? undefined : (options.templateCache ?? {});
  const cacheApplies = cacheOptions !== undefined && hash !== undefined && (spec.setup !== undefined || spec.files.some((f) => f.phase === "setup"));
  if (cacheApplies) assertNoSecretsInSetup(spec, secretValues, readFile);
  const mask = maskSecrets(Object.values(secretValues));
  const signal = options.signal;
  const interrupted = (): never => {
    throw new Error("Interrupted.");
  };
  const checkSignal = () => {
    if (signal?.aborted) interrupted();
  };
  checkSignal();
  emit({ phase: "validate", status: "done" });

  // ---- Find or create ----
  emit({ phase: "find", status: "start" });
  const found = await findSandboxCubes(krova, spaceId, spec.name);
  if (found.length > 1) {
    throw new SpecError([
      {
        path: "/name",
        message: `${found.length} Cubes carry the label sandbox=${spec.name} (${found.map((c) => c.id).join(", ")}). Delete the extra ones by hand, or run sandbox down --all-matching to delete all of them, then run up again.`,
      },
    ]);
  }
  const existing = found[0];
  emit({ phase: "find", status: "done", detail: existing ? `found ${existing.id}` : "none found" });

  const warnings: string[] = [];
  // Both are set by `makeCube` (a closure), which the compiler does not follow.
  let cube!: Cube;
  let created = false as boolean;
  /** Take over a Cube this call did not make, after proving that it is this key's own. */
  const adopt = async (candidate: Cube): Promise<Cube> => {
    if (candidate.state === "error") {
      const why = candidate.lastError ? ` (${candidate.lastError.message})` : "";
      throw new SandboxUpError({ phase: "find", message: `The Cube ${candidate.id} is in the error state${why}. Delete it with sandbox down, then run up again.`, cubeId: candidate.id, deleted: false });
    }
    // A hand-set label proves nothing, and a label can be copied: only an id that this key works out for this Cube counts.
    if (isProtectedCube(candidate)) {
      throw new SandboxUpError({
        phase: "find",
        message: `The Cube ${candidate.id} carries the label sandbox=${spec.name} but has termination protection on, so it is not a sandbox this tool will use. Nothing was changed. Choose another name, or remove the label.`,
        cubeId: candidate.id,
        deleted: false,
      });
    }
    const owned = await confirmOwned(krova, spaceId, candidate, spec.name, options);
    if (spec.image !== undefined && owned.image !== spec.image) {
      warnings.push(`The Cube uses the image ${owned.image}, but the spec says ${spec.image}. The Cube was not changed; run sandbox down and up to apply it.`);
    }
    if (owned.resources.vcpu !== spec.resources.vcpu || owned.resources.ramGb !== spec.resources.ramGb) {
      warnings.push(
        `The Cube has ${owned.resources.vcpu} vCPU and ${owned.resources.ramGb} GB RAM, but the spec says ${spec.resources.vcpu} and ${spec.resources.ramGb}. The Cube was not changed.`,
      );
    }
    return owned;
  };
  let replayDetail: string | undefined;
  let template: TemplateOutcome | undefined;
  /** Make the Cube from `forSpec` (an image, or a template) and tell this run's own Cube from another run's. */
  const makeCube = async (forSpec: SandboxSpec, keyTail: string): Promise<void> => {
    // A value of this run only. The Cube that comes back is this call's own exactly when it carries it.
    const runId = randomUUID();
    const base = createBody(forSpec, sshPublicKey);
    const body = createBody(forSpec, sshPublicKey, runId);
    const key = options.idempotencyKey !== undefined ? `${options.idempotencyKey}${keyTail}` : stableIdempotencyKey(spaceId, spec.name, base);
    let made: Cube | undefined;
    let seen: Cube | undefined;
    try {
      made = await krova.cubes.create(spaceId, body, { idempotencyKey: key });
    } catch (err) {
      // The API binds a key to the body of its first request, and every run's body holds its own sandbox-run label, so a second run
      // in the same window gets 422 idempotency_key_reused. A key the caller gave is theirs to handle.
      if (options.idempotencyKey !== undefined || !isKeyReused(err)) throw err;
      const others = await findSandboxCubes(krova, spaceId, spec.name);
      if (others.length > 1) {
        throw new SpecError([
          {
            path: "/name",
            message: `${others.length} Cubes carry the label sandbox=${spec.name} (${others.map((c) => c.id).join(", ")}). Delete the extra ones by hand, or run sandbox down --all-matching to delete all of them, then run up again.`,
          },
        ]);
      }
      // A live Cube with the label is another run's: it is adopted below only if it proves to be this key's (or is still being bound).
      // With none, the first run's Cube is gone and the key stays bound to its body for 24 hours: ask again under a new key.
      seen = others[0];
      if (seen === undefined) made = await krova.cubes.create(spaceId, body, { idempotencyKey: `${key}-${randomUUID()}` });
    }
    /** Read a Cube this call just made. If that fails, the Cube would stay as `sandbox` + `sandbox-run` with no id for no one to claim: delete it (it is ours: the create answer carries this run's uuid). */
    const readBack = async (m: Cube): Promise<Cube | undefined> => {
      try {
        return await readCube(krova, spaceId, m.id);
      } catch (err) {
        const ours = m.labels?.[SANDBOX_RUN_LABEL] === runId;
        let deleted = false;
        if (ours) {
          try {
            await krova.cubes.delete(spaceId, m.id);
            deleted = true;
          } catch {
            // reported below
          }
        }
        throw new SandboxUpError({
          phase: "create-cube",
          message: `The Cube ${m.id} was made but could not be read back (${describeError(err)}).${
            deleted ? "" : " It could not be deleted either; sandbox down removes it (with the same SSH key) once it is 15 minutes old, or delete it by hand."
          }`,
          cubeId: m.id,
          deleted,
          kept: !deleted,
        });
      }
    };
    if (seen === undefined && made !== undefined) {
      seen = await readBack(made);
      if (seen === undefined && options.idempotencyKey === undefined) {
        // The API answers one key with one Cube for 24 hours. After a `down` that Cube is gone: ask again with a fresh key.
        made = await krova.cubes.create(spaceId, body, { idempotencyKey: `${key}-${randomUUID()}` });
        seen = await readBack(made);
      }
      if (seen === undefined) throw new Error(`The Cube ${made.id} that the API answered the create with cannot be read.`);
    }
    if (seen === undefined) throw new Error("The create was answered without a Cube.");
    if (seen.labels?.[SANDBOX_RUN_LABEL] === runId) {
      cube = seen;
      created = true;
    } else {
      // Another run's Cube (the same key, started at the same time). Never ours to delete; it must prove it is this key's.
      replayDetail = `${seen.id} (made by another run started at the same time)`;
      cube = await adopt(seen);
    }
  };
  if (existing) {
    cube = await adopt(existing);
  } else {
    if (cacheApplies && cacheOptions !== undefined && hash !== undefined) {
      // Find a template for this setup, or build one. It never makes the sandbox Cube: it only says what to make it from.
      try {
        template = await prepareTemplate({
          krova,
          spaceId,
          spec,
          hash,
          sshPublicKey,
          cache: cacheOptions,
          readFile,
          mask,
          warnings,
          ssh: options.ssh,
          signal,
          ...(options.pollIntervalMs !== undefined ? { pollIntervalMs: options.pollIntervalMs } : {}),
          ...(options.bootTimeoutMs !== undefined ? { bootTimeoutMs: options.bootTimeoutMs } : {}),
          ...(options.sshTimeoutMs !== undefined ? { sshTimeoutMs: options.sshTimeoutMs } : {}),
          ...(options.sshRetryMs !== undefined ? { sshRetryMs: options.sshRetryMs } : {}),
          onEvent: (p, status, detail) => emit({ phase: p, status, ...(detail !== undefined ? { detail } : {}) }),
          ...(options.onOutput ? { onOutput: (text, stream) => options.onOutput?.({ phase: "setup", stream, text }) } : {}),
        });
      } catch (err) {
        if (!(err instanceof BuildFatal)) throw err;
        throw new SandboxUpError({ phase: "template", message: mask(err.message), deleted: false });
      }
    }
    emit({ phase: "create-cube", status: "start" });
    if (template !== undefined && template.outcome !== "uncached") {
      try {
        await makeCube({ ...spec, template: template.snapshotId }, "");
      } catch (err) {
        // The template could not be used (deleted since the lookup, a plan or permission refusal). Nothing was made, so make the Cube from the image.
        if (!(err instanceof KrovaError) || signal?.aborted) throw err;
        warnings.push(`The template ${template.snapshotId} could not be used (${describeError(err)}). The Cube was made from the image and setup runs on it.`);
        template = { hash: template.hash, outcome: "uncached", reason: describeError(err) };
        await makeCube(spec, "-uncached");
      }
    } else {
      await makeCube(spec, "");
    }
    emit({ phase: "create-cube", status: "done", detail: replayDetail ?? cube.id });
  }

  let phase: UpPhase = "boot";
  try {
    checkSignal();
    if (created) {
      // Bind the Cube to its owner: the id names this Cube, so a copy of it on another Cube does not match.
      phase = "create-cube";
      // The API has no compare-and-set on labels and a PATCH replaces them all, so read the labels as they are now and keep any that another tool added since the create: the window is narrowed, not closed.
      const current = await krova.cubes.get(spaceId, cube.id);
      await krova.cubes.setLabels(spaceId, cube.id, boundLabels(current.labels ?? {}, spec.name, sandboxOwnerId(spaceId, spec.name, options.ssh.privateKey, cube.id)));
      phase = "boot";
    }
    // ---- Boot ----
    emit({ phase: "boot", status: "start" });
    if (cube.state === "stopped") {
      await krova.cubes.wake(spaceId, cube.id);
      cube = { ...cube, state: "booting" };
    }
    cube = await waitRunning(krova, spaceId, cube, options);
    emit({ phase: "boot", status: "done" });

    // ---- SSH ----
    phase = "ssh";
    emit({ phase: "ssh", status: "start" });
    const shell = await connectWithRetry(krova, spaceId, cube.id, options);
    emit({ phase: "ssh", status: "done", detail: `${shell.user}@${shell.host}:${shell.port}` });
    // An abort closes the connection, which ends whatever command is running.
    const onAbort = () => void shell.close().catch(() => {});
    signal?.addEventListener("abort", onAbort, { once: true });
    try {
      checkSignal();
      const run = (p: UpPhase, script: string, extra: { timeoutMs: number; stdin?: string | Uint8Array; env?: Record<string, string>; name?: string }) =>
        runScript(shell, script, {
          mask,
          timeoutMs: extra.timeoutMs,
          ...(extra.stdin !== undefined ? { stdin: extra.stdin } : {}),
          ...(extra.env !== undefined ? { env: extra.env } : {}),
          ...(extra.name !== undefined ? { commandName: extra.name } : {}),
          ...(options.onOutput ? { onOutput: (stream, text) => options.onOutput?.({ phase: p, stream, text }) } : {}),
        });
      const quick = 60_000;

      await run("env", PREPARE_SCRIPT, { timeoutMs: quick });

      // The commands of a phase, each in its own channel (a map runs in parallel).
      const runCommand = async (p: UpPhase, command: Command, timeoutMs: number, loadEnv: boolean, env?: Record<string, string>) => {
        const items = expandCommand(command);
        const results = await Promise.allSettled(
          items.map((item) =>
            run(p, commandScript(item.command, spec.workdir, loadEnv), {
              timeoutMs,
              ...(env !== undefined ? { env } : {}),
              ...(item.name ? { name: item.name } : {}),
            }),
          ),
        );
        const failed = results.find((r): r is PromiseRejectedResult => r.status === "rejected");
        if (failed) throw failed.reason;
      };
      const writeFiles = async (p: UpPhase, files: SpecFile[]) => {
        for (const f of files) {
          const bytes = f.content !== undefined ? Buffer.from(f.content, "utf8") : readFile(f);
          await run(p, writeFileScript(f.path, f.mode), { timeoutMs: quick, stdin: bytes });
        }
      };

      // 1. setup: only on a Cube that does not have it yet, and before env and secrets exist.
      phase = "setup";
      const bakedFiles = spec.files.filter((f) => f.phase === "setup");
      if (spec.template !== undefined) {
        emit({ phase: "setup", status: "skipped", detail: "the Cube comes from a template, which already has its setup" });
      } else if (spec.setup === undefined && bakedFiles.length === 0) {
        emit({ phase: "setup", status: "skipped", detail: "the spec has no setup" });
      } else {
        const marker = await shell.run(["/bin/sh", "-c", `cat "$HOME/${KROVA_DIR}/setup.done" 2>/dev/null || true`]);
        const done = marker.stdout.trim();
        if (done !== "") {
          if (hash !== undefined && done !== hash) {
            warnings.push("The setup in the spec has changed since this Cube was set up. It was not run again; run sandbox down and up to rebuild.");
          }
          const forked = template !== undefined && template.outcome !== "uncached";
          emit({ phase: "setup", status: "skipped", detail: forked ? "the Cube was forked from the template cache, which has the setup" : "already done on this Cube" });
        } else {
          emit({ phase: "setup", status: "start", detail: "no template cache yet: setup runs on this Cube" });
          await writeFiles("setup", bakedFiles);
          if (spec.setup !== undefined) await runCommand("setup", spec.setup, spec.timeoutsMs.setup, false, spec.setupEnv);
          await run("setup", writeMarker("setup.done", hash ?? "none"), { timeoutMs: quick });
          emit({ phase: "setup", status: "done" });
        }
      }

      // 2. env and secrets, from stdin, every time.
      phase = "env";
      emit({ phase: "env", status: "start" });
      await run("env", writeKrovaFileScript("env"), { timeoutMs: quick, stdin: renderEnvFile(spec.env) });
      await run("env", writeKrovaFileScript("secrets.env"), { timeoutMs: quick, stdin: renderEnvFile(secretValues) });
      emit({ phase: "env", status: "done", detail: `${Object.keys(spec.env).length} env, ${Object.keys(secretValues).length} secrets (names only)` });

      // 3. create: files, commands and services, once per Cube.
      phase = "create";
      const createDone = (await shell.run(["/bin/sh", "-c", markerExists("create.done")])).exitCode === 0;
      if (createDone) {
        emit({ phase: "create", status: "skipped", detail: "already done on this Cube" });
      } else {
        emit({ phase: "create", status: "start" });
        await writeFiles("create", spec.files.filter((f) => f.phase === "create"));
        if (spec.create !== undefined) await runCommand("create", spec.create, spec.timeoutsMs.create, true);
        if (spec.services !== undefined) {
          phase = "services";
          emit({ phase: "services", status: "start" });
          const compose = spec.services.compose.map((f) => `-f ${shellQuote(f)}`).join(" ");
          const names = spec.services.run.map((n) => shellQuote(n)).join(" ");
          await runCommand("services", `docker compose ${compose} up -d ${names}`.trim(), spec.timeoutsMs.create, true);
          emit({ phase: "services", status: "done" });
          phase = "create";
        }
        await run("create", writeMarker("create.done", "1"), { timeoutMs: quick });
        emit({ phase: "create", status: "done" });
      }

      // 4. start, every time.
      phase = "start";
      if (spec.start === undefined) emit({ phase: "start", status: "skipped", detail: "the spec has no start" });
      else {
        emit({ phase: "start", status: "start" });
        await runCommand("start", spec.start, spec.timeoutsMs.start, true);
        emit({ phase: "start", status: "done" });
      }

      // 5. ready.
      phase = "ready";
      if (spec.ready === undefined) emit({ phase: "ready", status: "skipped", detail: "the spec has no ready check" });
      else {
        emit({ phase: "ready", status: "start" });
        await waitReady(shell, spec, spec.ready, mask, options);
        emit({ phase: "ready", status: "done" });
      }

      return {
        name: spec.name,
        cubeId: cube.id,
        created,
        state: "running",
        host: shell.host,
        port: shell.port,
        user: shell.user,
        image: cube.image,
        ...(hash !== undefined ? { specHash: hash } : {}),
        ...(template !== undefined ? { template } : {}),
        secrets: Object.keys(secretValues),
        skippedSecrets: spec.secrets.filter((s) => !(s.name in secretValues)).map((s) => s.name),
        warnings,
      };
    } finally {
      signal?.removeEventListener("abort", onAbort);
      await Promise.race([shell.close().catch(() => {}), sleep(5000)]);
    }
  } catch (err) {
    const message = signal?.aborted ? "Interrupted before the sandbox was ready." : mask(describeError(err));
    let deleted = false;
    if (created && !options.keepOnFailure) {
      try {
        await krova.cubes.delete(spaceId, cube.id);
        deleted = true;
      } catch (delErr) {
        // A 404 means it is already gone (for example, it was deleted while it was booting): nothing is left to delete or to bill.
        if (delErr instanceof KrovaError && delErr.status === 404) {
          deleted = true;
        } else {
          const bills = spec.ttlMinutes === null ? "it bills until you delete it" : "it bills until you delete it or its deadline passes";
          throw new SandboxUpError({
            phase,
            message: `${message} The new Cube ${cube.id} could not be deleted either (${mask(describeError(delErr))}); ${bills}.`,
            cubeId: cube.id,
            deleted: false,
            kept: true,
          });
        }
      }
    }
    throw new SandboxUpError({ phase, message, cubeId: cube.id, deleted, kept: created && !deleted });
  }
}


/** One look at a ready check. Returns true when it passes. */
export async function checkReady(shell: CubeShell, spec: SandboxSpec, ready: ReadyCheck, mask: Masker, attemptMs: number): Promise<{ ok: boolean; detail: string }> {
  try {
    if (ready.kind === "port") {
      await shell.processes.waitForPort(ready.port, { timeoutMs: Math.max(attemptMs, 1000) });
      return { ok: true, detail: `port ${ready.port} is listening` };
    }
    if (ready.kind === "url") {
      const script = `code=$(curl -s -o /dev/null -w '%{http_code}' --max-time 10 ${shellQuote(ready.url)}); echo "HTTP $code"; [ "$code" = ${shellQuote(String(ready.status))} ]`;
      await runScript(shell, commandScript(script, spec.workdir, true), { timeoutMs: attemptMs, mask });
      return { ok: true, detail: `${ready.url} answered ${ready.status}` };
    }
    const items = expandCommand(ready.command);
    const results = await Promise.allSettled(
      items.map((item) => runScript(shell, commandScript(item.command, spec.workdir, true), { timeoutMs: attemptMs, mask })),
    );
    const failed = results.find((r): r is PromiseRejectedResult => r.status === "rejected");
    if (failed) throw failed.reason;
    return { ok: true, detail: "the ready command passed" };
  } catch (err) {
    return { ok: false, detail: mask(describeError(err)) };
  }
}

async function waitReady(shell: CubeShell, spec: SandboxSpec, ready: ReadyCheck, mask: Masker, options: SandboxUpOptions): Promise<void> {
  const total = spec.timeoutsMs.ready;
  // validateSpec refuses a duration with no milliseconds value, but a spec can be built by hand
  // (or come from another port): a NaN deadline would make this loop run forever.
  if (!Number.isFinite(total) || total <= 0) throw new Error("The ready timeout is not a usable duration, so the ready check was not waited for. Fix timeouts.ready in the spec.");
  const deadline = Date.now() + total;
  const interval = Math.min(options.pollIntervalMs ?? 2000, 2000);
  let last = "";
  for (;;) {
    if (options.signal?.aborted) throw new Error("Interrupted.");
    const left = deadline - Date.now();
    const result = await checkReady(shell, spec, ready, mask, Math.max(1000, Math.min(left, 30_000)));
    if (result.ok) return;
    last = result.detail;
    if (Date.now() + interval >= deadline) break;
    await sleep(interval);
  }
  throw new Error(`The ready check did not pass within ${Math.round(total / 1000)}s. Last result: ${last}`);
}
