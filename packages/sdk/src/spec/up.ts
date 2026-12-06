import { createHash, createHmac, randomUUID } from "node:crypto";
import ssh2 from "ssh2";
import type { CreateCubeInput, Cube, KrovaClient } from "../client.js";
import { KrovaError } from "../error.js";
import { type CubeShell, connectCube, HostKeyMismatchError, shellQuote } from "../ssh.js";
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
import type { Command, ReadyCheck, SandboxSpec, SpecFile } from "./types.js";
import { SpecError } from "./types.js";

const { utils } = ssh2;

/** The label every sandbox Cube carries; its value is the sandbox name. */
export const SANDBOX_LABEL = "sandbox";

/** The steps `up` goes through, in order. */
export type UpPhase = "validate" | "find" | "create-cube" | "boot" | "ssh" | "setup" | "env" | "create" | "services" | "start" | "ready";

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

export interface SandboxSshKey {
  /** OpenSSH or PEM private key text. Used for this run only; never sent anywhere but the Cube's sshd. */
  privateKey: string | Uint8Array;
  passphrase?: string;
  /** What goes into the new Cube's authorized_keys. Default: derived from `privateKey`. */
  publicKey?: string;
}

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

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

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
 * The value of the `sandbox-id` label for a sandbox: 32 hex digits of an HMAC, keyed with the
 * SSH private key, over the Space and the name. The label `sandbox=<name>` can be set by hand by
 * anyone who may manage Cubes; this one cannot be worked out without the key, so a Cube that
 * carries it was made by a run that held that key. It is the same on every run with the same key,
 * so a second run finds its own Cube again and two runs started together send one create request.
 * It does not reveal the key.
 */
export function sandboxOwnerId(spaceId: string, name: string, privateKey: string | Uint8Array): string {
  return createHmac("sha256", Buffer.from(privateKey))
    .update(`krova-sandbox-id\0${spaceId}\0${name}`)
    .digest("hex")
    .slice(0, 32);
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

export function createBody(spec: SandboxSpec, sshPublicKey: string, ownerId?: string): CreateCubeInput {
  const resources =
    spec.template === undefined ? spec.resources : { vcpu: spec.resources.vcpu, ramGb: spec.resources.ramGb };
  const body: CreateCubeInput = {
    name: spec.name,
    resources,
    sshPublicKey,
    labels: { ...spec.labels, [SANDBOX_LABEL]: spec.name, ...(ownerId !== undefined ? { [SANDBOX_ID_LABEL]: ownerId } : {}) },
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

function describeError(err: unknown): string {
  if (err instanceof KrovaError) return `${err.message}`;
  return err instanceof Error ? err.message : String(err);
}

/** A Cube whose creation is older than this, when a create answers, was made by someone else's call. */
const REPLAY_AGE_MS = 5000;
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

/** True when the Cube can still be read and is not on its way out. */
async function isLiveCube(krova: KrovaClient, spaceId: string, cubeId: string): Promise<boolean> {
  try {
    const c = await krova.cubes.get(spaceId, cubeId);
    return c.state !== "deleted" && c.operation !== "deleting";
  } catch (err) {
    if (err instanceof KrovaError && err.status === 404) return false;
    throw err;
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
  const mask = maskSecrets(Object.values(secretValues));
  const ownerId = sandboxOwnerId(spaceId, spec.name, options.ssh.privateKey);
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
        message: `${found.length} Cubes carry the label sandbox=${spec.name} (${found.map((c) => c.id).join(", ")}). Delete the extra ones with sandbox down, then run up again.`,
      },
    ]);
  }
  const existing = found[0];
  emit({ phase: "find", status: "done", detail: existing ? `found ${existing.id}` : "none found" });

  const warnings: string[] = [];
  let cube: Cube;
  let created = false;
  if (existing) {
    if (existing.state === "error") {
      const why = existing.lastError ? ` (${existing.lastError.message})` : "";
      throw new SandboxUpError({ phase: "find", message: `The Cube ${existing.id} is in the error state${why}. Delete it with sandbox down, then run up again.`, cubeId: existing.id, deleted: false });
    }
    // Only a Cube this tool made, with this key, is taken over: a hand-set label proves nothing.
    if (isProtectedCube(existing)) {
      throw new SandboxUpError({
        phase: "find",
        message: `The Cube ${existing.id} carries the label sandbox=${spec.name} but has termination protection on, so it is not a sandbox this tool will use. Nothing was changed. Choose another name, or remove the label.`,
        cubeId: existing.id,
        deleted: false,
      });
    }
    if (existing.labels?.[SANDBOX_ID_LABEL] !== ownerId) {
      throw new SandboxUpError({
        phase: "find",
        message: `The Cube ${existing.id} carries the label sandbox=${spec.name} but not the ${SANDBOX_ID_LABEL} label that sandbox up gives the Cubes it makes with this SSH key, so it was not made by this tool with this key and no secret was sent to it. Nothing was changed. Choose another name, or use the key that made it.`,
        cubeId: existing.id,
        deleted: false,
      });
    }
    cube = existing;
    if (spec.image !== undefined && cube.image !== spec.image) {
      warnings.push(`The Cube uses the image ${cube.image}, but the spec says ${spec.image}. The Cube was not changed; run sandbox down and up to apply it.`);
    }
    if (cube.resources.vcpu !== spec.resources.vcpu || cube.resources.ramGb !== spec.resources.ramGb) {
      warnings.push(
        `The Cube has ${cube.resources.vcpu} vCPU and ${cube.resources.ramGb} GB RAM, but the spec says ${spec.resources.vcpu} and ${spec.resources.ramGb}. The Cube was not changed.`,
      );
    }
  } else {
    emit({ phase: "create-cube", status: "start" });
    const body = createBody(spec, sshPublicKey, ownerId);
    const key = options.idempotencyKey ?? stableIdempotencyKey(spaceId, spec.name, body);
    const startedAt = Date.now();
    cube = await krova.cubes.create(spaceId, body, { idempotencyKey: key });
    let replayed = false;
    if (options.idempotencyKey === undefined) {
      // The API answers the same key with the same Cube for 24 hours. After a `down` that Cube is
      // gone: look once, and ask again with a fresh key when this one is not a live Cube.
      if (!(await isLiveCube(krova, spaceId, cube.id))) {
        cube = await krova.cubes.create(spaceId, body, { idempotencyKey: `${key}-${randomUUID()}` });
      } else {
        // A Cube made well before this call began is another run's: this call did not make it, so it must never delete it.
        replayed = Date.parse(cube.createdAt) < startedAt - REPLAY_AGE_MS;
      }
    }
    created = !replayed;
    emit({ phase: "create-cube", status: "done", detail: replayed ? `${cube.id} (made by a run started at the same time)` : cube.id });
  }

  let phase: UpPhase = "boot";
  try {
    checkSignal();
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
          emit({ phase: "setup", status: "skipped", detail: "already done on this Cube" });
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
    throw new SandboxUpError({ phase, message, cubeId: cube.id, deleted, kept: created && !deleted });
  }
}

async function waitRunning(krova: KrovaClient, spaceId: string, start: Cube, options: SandboxUpOptions): Promise<Cube> {
  const interval = options.pollIntervalMs ?? 2000;
  const deadline = Date.now() + (options.bootTimeoutMs ?? 300_000);
  let cube = start;
  for (;;) {
    if (options.signal?.aborted) throw new Error("Interrupted.");
    if (cube.state === "running") return cube;
    if (cube.state === "error" || cube.state === "deleted") {
      const why = cube.lastError ? ` (${cube.lastError.message})` : "";
      throw new Error(`The Cube is in the ${cube.state} state${why}.`);
    }
    if (Date.now() > deadline) throw new Error(`The Cube was not running after ${Math.round((options.bootTimeoutMs ?? 300_000) / 1000)}s (last state: ${cube.state}).`);
    await sleep(interval);
    cube = await krova.cubes.get(spaceId, cube.id);
  }
}

async function connectWithRetry(krova: KrovaClient, spaceId: string, cubeId: string, options: SandboxUpOptions): Promise<CubeShell> {
  const timeout = options.sshTimeoutMs ?? 180_000;
  const retry = options.sshRetryMs ?? 2000;
  const deadline = Date.now() + timeout;
  let last: unknown;
  let wait = retry;
  for (;;) {
    if (options.signal?.aborted) throw new Error("Interrupted.");
    try {
      return await connectCube(krova, spaceId, cubeId, {
        privateKey: options.ssh.privateKey,
        ...(options.ssh.passphrase !== undefined ? { passphrase: options.ssh.passphrase } : {}),
        readyTimeoutMs: 10_000,
      });
    } catch (err) {
      // A host key that is not the pinned one is never retried: the server presented a key, and it
      // carries its fingerprint. The API has no keys for a Cube it has only just started (it
      // captures them a little after the Cube runs), and that case has no fingerprint: wait for it.
      if (err instanceof HostKeyMismatchError && err.fingerprint !== undefined) throw err;
      if (err instanceof KrovaError && err.status < 500 && err.status !== 429) throw err;
      last = err;
    }
    if (Date.now() >= deadline) {
      const noKeys = last instanceof HostKeyMismatchError;
      throw new Error(
        noKeys
          ? `The API had no SSH host keys for this Cube after ${Math.round(timeout / 1000)}s, so it was not trusted and no secret was sent. The keys are captured shortly after a Cube starts; run sandbox up again.`
          : `Could not log in over SSH within ${Math.round(timeout / 1000)}s: ${describeError(last)}. If the message says authentication failed, the private key is not the one this Cube was created with.`,
      );
    }
    // The last pause ends at the deadline, so the full wait is used before giving up.
    await sleep(Math.min(wait, Math.max(1, deadline - Date.now())));
    // Back off, up to 10 times the base pause (20 s by default).
    wait = Math.min(Math.round(wait * 1.5), retry * 10);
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
