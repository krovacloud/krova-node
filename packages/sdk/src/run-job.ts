/**
 * `runJob`: run one command, such as a test suite, on a throwaway Cube and get the result.
 *
 * It creates a sandbox (it deletes itself after `deleteAfterMinutes`, 2 hours by
 * default, even if this process dies), waits for it to run, copies the local folder over
 * with `files.sync`, runs the command in that folder with its output streamed, copies the
 * `pull` paths back, and deletes the Cube, also on a failure and on an abort. The command's
 * own exit code is the result. Over the Cube's own SSH, like the rest of `@krovacloud/sdk/ssh`.
 *
 * With no key given, a fresh ed25519 key pair is made for the job, its public half goes into
 * the Cube and the private half never leaves this process. With `cubeId`, the job runs on a
 * Cube that already exists (you must give the `privateKey` that logs in to it) and the Cube is
 * never deleted.
 */
import ssh2 from "ssh2";
import type { Cube, CreateCubeInput, CubeSshInfo } from "./client.js";
import { resumeFailure, resumePaused } from "./resume.js";
import { connectCube, type CubeShell, HostKeyMismatchError } from "./ssh.js";
import { generateEd25519KeyPair } from "./ssh-keys.js";
import {
  assertPullPath,
  assertRemoteRoot,
  compileExcludes,
  type SyncResult,
} from "./sync.js";
import { randomUUID } from "node:crypto";
import { stat } from "node:fs/promises";

const { utils } = ssh2;

/** The slice of `KrovaClient` that `runJob` uses. */
export interface RunJobClient {
  cubes: {
    create(spaceId: string, body: CreateCubeInput, opts?: { idempotencyKey?: string }): Promise<Cube>;
    get(spaceId: string, cubeId: string): Promise<Cube>;
    delete(spaceId: string, cubeId: string): Promise<unknown>;
    ssh(spaceId: string, cubeId: string): Promise<CubeSshInfo>;
    /** Used when the Cube given as `cubeId` is paused. Without it such a job fails at once. */
    resume?(spaceId: string, cubeId: string): Promise<unknown>;
  };
}

export interface RunJobSpec {
  spaceId: string;
  /** Run on this existing Cube instead of creating one. It is never deleted. Needs `privateKey`. */
  cubeId?: string;
  /** Name of the Cube to create. Default `job-` and six random characters. */
  name?: string;
  /** Image slug for the new Cube. One of `image` and `snapshotId` is needed unless `cubeId` is given. */
  image?: string;
  /** Create the new Cube from this snapshot or template instead of an image. */
  snapshotId?: string;
  /** Default 1. */
  vcpu?: number;
  /** RAM in GB. Default 1. */
  ramGb?: number;
  /** Disk in GB. Default 10 (the snapshot's own disk when `snapshotId` is given). */
  diskGb?: number;
  region?: string;
  /** Safety net: Krova deletes the new Cube this many minutes from now (5 to 43200). Default 120. */
  deleteAfterMinutes?: number;
  /** Local folder to copy to the Cube. Default `.`. */
  localDir?: string;
  /** Folder on the Cube, relative to the login directory or absolute. The command runs in it. Default `krova-job`. */
  remotePath?: string;
  /** Glob patterns to leave out of the copy; see `files.sync`. */
  exclude?: string[];
  /** Private key that logs in to the Cube. Without it a one-job key is generated (not allowed with `cubeId`). */
  privateKey?: string | Uint8Array;
  passphrase?: string;
  /** Public key for the new Cube's `authorized_keys`. Default: derived from `privateKey`, or the generated one. */
  sshPublicKey?: string;
  /** How often to look at the Cube while waiting, in milliseconds. Default 2000. */
  pollIntervalMs?: number;
}

export interface RunJobOptions {
  /** Files or folders on the Cube (relative to `remotePath`) to copy back into `localDir` after the command, pass or fail. */
  pull?: string[];
  /** Leave a Cube that `runJob` created alone instead of deleting it. The safety-net deadline still applies. */
  keep?: boolean;
  /** Environment variables for the command. */
  env?: Record<string, string>;
  /** Stop the command after this many milliseconds. */
  timeoutMs?: number;
  /** Give up waiting for the Cube to run and accept SSH after this long. Default 300000. */
  waitTimeoutMs?: number;
  /** Abort: stops the job, deletes the Cube and rejects with a {@link RunJobError} whose `aborted` is true. */
  signal?: AbortSignal;
  onStdout?: (chunk: string) => void;
  onStderr?: (chunk: string) => void;
  /** Progress, one short line at a time: `creating Cube`, `waiting for ...`, `syncing ...`, `running ...`, `pulling ...`, `deleting Cube`. */
  onStatus?: (message: string) => void;
}

export interface RunJobResult {
  cubeId: string;
  /** True when this call created the Cube. */
  created: boolean;
  /** True when this call deleted the Cube. */
  deleted: boolean;
  /** True when a created Cube was left running because of `keep`. */
  kept: boolean;
  /** When Krova deletes a kept Cube by itself (ISO 8601), if it has a deadline. */
  deleteAt: string | null | undefined;
  /** Set when deleting the Cube failed: the Cube still exists and still bills until its deadline. */
  deleteError?: string;
  /** The command's exit status; `null` when a signal ended it, or when `connectionLost` is true. */
  exitCode: number | null;
  signal?: string;
  /**
   * True when the connection to the Cube dropped while the command ran: the job was cut off, the
   * output is only what arrived before the drop, nothing was copied back, and the command may
   * still be running on the Cube. A Cube this call created is still deleted (`deleted`); one that
   * existed before is left alone. Absent otherwise.
   */
  connectionLost?: true;
  stdout: string;
  stderr: string;
  /** What the copy to the Cube did. */
  sync: SyncResult;
  /** What the copy back did, when `pull` was given and worked. */
  pulled?: SyncResult;
  /** Set when the copy back failed. It never changes `exitCode`. */
  pullError?: string;
}

/** A job that failed or was aborted after (or while) its Cube was made. `cause` is the underlying error. */
export class RunJobError extends Error {
  readonly cubeId: string | undefined;
  /** True when the Cube was deleted on the way out. */
  readonly deleted: boolean;
  readonly deleteError: string | undefined;
  readonly aborted: boolean;
  constructor(
    message: string,
    init: { cause: unknown; cubeId?: string; deleted: boolean; deleteError?: string; aborted: boolean },
  ) {
    super(message, { cause: init.cause });
    this.name = "RunJobError";
    this.cubeId = init.cubeId;
    this.deleted = init.deleted;
    this.deleteError = init.deleteError;
    this.aborted = init.aborted;
  }
}

const DEFAULT_WAIT_MS = 300_000;
const DEFAULT_POLL_MS = 2000;
const DEFAULT_DELETE_AFTER = 120;
const DEFAULT_REMOTE = "krova-job";

function positiveInt(name: string, value: number | undefined, fallback: number): number {
  const v = value ?? fallback;
  if (!Number.isInteger(v) || v < 1) throw new TypeError(`${name} must be a whole number, 1 or more.`);
  return v;
}

function message(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function publicKeyFrom(privateKey: string | Uint8Array, passphrase: string | undefined): string {
  const parsed = utils.parseKey(Buffer.from(privateKey), passphrase);
  if (parsed instanceof Error) throw new TypeError(`privateKey could not be read: ${parsed.message}`);
  const key = Array.isArray(parsed) ? (parsed[0] as (typeof parsed)[0]) : parsed;
  return `${key.type} ${key.getPublicSSH().toString("base64")}`;
}

/** Run `command` on a Cube. See the file header for the whole flow. */
export async function runJob(
  krova: RunJobClient,
  spec: RunJobSpec,
  command: string | readonly string[],
  options: RunJobOptions = {},
): Promise<RunJobResult> {
  // -- Check everything that can be checked before a Cube exists, because a Cube bills. --
  const emptyCommand = typeof command === "string" ? command.trim() === "" : command.length === 0;
  if (emptyCommand) throw new TypeError("The command is empty.");
  const { spaceId } = spec;
  if (spec.cubeId === undefined && spec.image === undefined && spec.snapshotId === undefined) {
    throw new TypeError("Give image or snapshotId for the new Cube, or cubeId to use one that exists.");
  }
  if (spec.image !== undefined && spec.snapshotId !== undefined) {
    throw new TypeError("Give image or snapshotId, not both.");
  }
  if (spec.cubeId !== undefined && spec.privateKey === undefined) {
    throw new TypeError("Running on an existing Cube needs privateKey, the key that logs in to it.");
  }
  if (spec.sshPublicKey !== undefined && spec.privateKey === undefined) {
    throw new TypeError("sshPublicKey needs the matching privateKey: the job cannot log in without it.");
  }
  const vcpu = positiveInt("vcpu", spec.vcpu, 1);
  const ramGb = positiveInt("ramGb", spec.ramGb, 1);
  const diskGb = spec.diskGb === undefined && spec.snapshotId !== undefined ? undefined : positiveInt("diskGb", spec.diskGb, 10);
  const deleteAfter = spec.deleteAfterMinutes ?? DEFAULT_DELETE_AFTER;
  if (!Number.isInteger(deleteAfter) || deleteAfter < 5 || deleteAfter > 43_200) {
    throw new TypeError("deleteAfterMinutes must be a whole number from 5 to 43200.");
  }
  const localDir = spec.localDir ?? ".";
  const remotePath = assertRemoteRoot(spec.remotePath ?? DEFAULT_REMOTE);
  const pull = (options.pull ?? []).map(assertPullPath);
  const exclude = spec.exclude ?? [];
  compileExcludes(exclude);
  const info = await stat(localDir).catch(() => undefined);
  if (!info?.isDirectory()) throw new TypeError(`The local folder ${JSON.stringify(localDir)} does not exist.`);
  // Both end up in the wait loops' deadline and sleep: a NaN or negative value would make them spin forever.
  const waitMs = positiveInt("waitTimeoutMs", options.waitTimeoutMs, DEFAULT_WAIT_MS);
  const poll = positiveInt("pollIntervalMs", spec.pollIntervalMs, DEFAULT_POLL_MS);
  const { signal } = options;
  if (signal?.aborted) {
    throw new RunJobError("The job was aborted before it started.", { cause: signal.reason, deleted: false, aborted: true });
  }

  let privateKey = spec.privateKey;
  let sshPublicKey = spec.sshPublicKey;
  if (privateKey === undefined) {
    const pair = generateEd25519KeyPair();
    privateKey = pair.private;
    sshPublicKey = pair.public.trim();
  } else {
    sshPublicKey ??= publicKeyFrom(privateKey, spec.passphrase);
  }

  const status = (m: string) => options.onStatus?.(m);

  // -- Abort handling: every wait is raced against the signal. --
  const aborted = new Promise<never>((_, reject) => {
    signal?.addEventListener(
      "abort",
      () => reject(new RunJobError("The job was aborted.", { cause: signal.reason, deleted: false, aborted: true })),
      { once: true },
    );
  });
  aborted.catch(() => {});
  const guard = <T>(p: Promise<T>): Promise<T> => (signal ? Promise.race([p, aborted]) : p);

  let cubeId = spec.cubeId;
  let created = false;
  let deleteAt: string | null | undefined;
  let shell: CubeShell | undefined;
  let result: Omit<RunJobResult, "cubeId" | "created" | "deleted" | "kept" | "deleteAt" | "deleteError"> | undefined;
  let failure: unknown;

  try {
    if (cubeId === undefined) {
      status("creating Cube");
      const body: CreateCubeInput = {
        name: spec.name ?? `job-${Math.random().toString(36).slice(2, 8)}`,
        ...(spec.snapshotId !== undefined ? { snapshotId: spec.snapshotId } : { image: spec.image as string }),
        sshPublicKey: sshPublicKey as string,
        resources: { vcpu, ramGb, ...(diskGb !== undefined ? { diskGb } : {}) },
        sandbox: true,
        deleteAfter,
        ...(spec.region !== undefined ? { region: spec.region } : {}),
      };
      // A key of its own, so a repeat of this create after a 503 returns the first Cube and cannot make a second one.
      const creating = krova.cubes.create(spaceId, body, { idempotencyKey: `run-job-${randomUUID()}` });
      try {
        const cube = await guard(creating);
        cubeId = cube.id;
        deleteAt = cube.deleteAt;
        created = true;
      } catch (err) {
        // The request may still land after an abort; do not leave that Cube behind.
        if (err instanceof RunJobError) {
          creating.then((cube) => krova.cubes.delete(spaceId, cube.id)).catch(() => {});
        }
        throw err;
      }
    }
    const id = cubeId;

    // Wait for "running", then for sshd to take a connection.
    const deadline = Date.now() + waitMs;
    const timedOut = (what: string, last: string, cause?: unknown) =>
      new Error(`Timed out after ${waitMs} ms waiting for ${what} (${last}).`, cause !== undefined ? { cause } : undefined);
    let state = "unknown";
    let resumed = false;
    for (;;) {
      const cube = await guard(krova.cubes.get(spaceId, id));
      state = cube.state;
      status(`waiting for Cube ${id} (${state})`);
      if (state === "running") break;
      if (state === "error" || state === "deleted") {
        throw new Error(`Cube ${id} is in the "${state}" state, so it will not become running.`);
      }
      const failed = resumed ? resumeFailure(id, state) : undefined;
      if (failed !== undefined) throw new Error(failed);
      if (state === "paused") {
        const resume = krova.cubes.resume?.bind(krova.cubes);
        if (resume === undefined) throw new Error(`Cube ${id} is paused: resume it first.`);
        status(`resuming Cube ${id}`);
        await guard(resumePaused(() => resume(spaceId, id), () => krova.cubes.get(spaceId, id), id));
        resumed = true;
      }
      if (Date.now() >= deadline) throw timedOut(`Cube ${id} to be running`, `last state ${state}`);
      await guard(sleep(poll));
    }
    for (;;) {
      try {
        shell = await guard(
          connectCube(krova, spaceId, id, {
            privateKey: privateKey as string | Uint8Array,
            ...(spec.passphrase !== undefined ? { passphrase: spec.passphrase } : {}),
            readyTimeoutMs: 10_000,
            // An abort must drop a connection that is still being made, or it stays open.
            ...(signal !== undefined ? { signal } : {}),
          }),
        );
        break;
      } catch (err) {
        // A real host key mismatch is a security failure, not "not ready yet". An empty key list is.
        const mismatch = err instanceof HostKeyMismatchError && err.fingerprint !== undefined;
        if (err instanceof RunJobError || mismatch) throw err;
        if (Date.now() >= deadline) throw timedOut("SSH on the Cube", message(err), err);
        await guard(sleep(poll));
      }
    }
    status(`connected to Cube ${id}`);

    status(`syncing ${localDir} to ${remotePath}`);
    const sync = await guard(shell.files.sync(localDir, remotePath, { exclude }));

    status(`running: ${typeof command === "string" ? command : command.join(" ")}`);
    const running = shell.run(command, {
      cwd: remotePath,
      ...(options.env !== undefined ? { env: options.env } : {}),
      ...(options.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : {}),
      ...(options.onStdout !== undefined ? { onStdout: options.onStdout } : {}),
      ...(options.onStderr !== undefined ? { onStderr: options.onStderr } : {}),
    });
    running.catch(() => {}); // an abort leaves this running until the connection closes below
    const run = await guard(running);

    result = { exitCode: run.exitCode, stdout: run.stdout, stderr: run.stderr, sync };
    if (run.signal !== undefined) result.signal = run.signal;
    if (run.connectionLost) {
      // The connection dropped under the command: it was cut off, and nothing can be copied back.
      result.connectionLost = true;
      status(`lost the connection to Cube ${id} while the command was running`);
    }

    if (pull.length > 0 && !run.connectionLost) {
      status(`pulling ${pull.join(", ")}`);
      try {
        result.pulled = await guard(shell.files.sync(localDir, remotePath, { pull }));
      } catch (err) {
        if (err instanceof RunJobError) throw err;
        result.pullError = message(err);
      }
    }
  } catch (err) {
    failure = err;
  }

  // -- Clean up, whatever happened. --
  if (shell) await shell.close().catch(() => {});
  let deleted = false;
  let deleteError: string | undefined;
  const kept = created && options.keep === true;
  if (created && !kept && cubeId !== undefined) {
    status("deleting Cube");
    try {
      await krova.cubes.delete(spaceId, cubeId);
      deleted = true;
    } catch (err) {
      deleteError = message(err);
    }
  }

  if (failure !== undefined || result === undefined) {
    const abortedByCaller = failure instanceof RunJobError && failure.aborted;
    if (created || abortedByCaller || cubeId !== undefined) {
      throw new RunJobError(failure instanceof RunJobError ? failure.message : message(failure), {
        cause: failure instanceof RunJobError ? failure.cause : failure,
        ...(cubeId !== undefined ? { cubeId } : {}),
        deleted,
        ...(deleteError !== undefined ? { deleteError } : {}),
        aborted: abortedByCaller,
      });
    }
    throw failure; // nothing was created: the plain error (an API error from create, for one)
  }

  const final: RunJobResult = {
    ...result,
    cubeId: cubeId as string,
    created,
    deleted,
    kept,
    deleteAt: created ? deleteAt : undefined,
  };
  if (deleteError !== undefined) final.deleteError = deleteError;
  return final;
}
