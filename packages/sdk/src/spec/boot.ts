import type { Cube, KrovaClient } from "../client.js";
import { KrovaError } from "../error.js";
import { resumeFailure, resumePaused } from "../resume.js";
import { type CubeShell, connectCube, HostKeyMismatchError } from "../ssh.js";

/** The key `up` logs in to a Cube with. */
export interface SandboxSshKey {
  /** OpenSSH or PEM private key text. Used for this run only; never sent anywhere but the Cube's sshd. */
  privateKey: string | Uint8Array;
  passphrase?: string;
  /** What goes into the new Cube's authorized_keys. Default: derived from `privateKey`. */
  publicKey?: string;
}

/** The options that decide how long `up` waits for a Cube to boot and accept a login. */
export interface BootOptions {
  ssh: SandboxSshKey;
  /** How often to look at a booting Cube, in ms. Default 2000. */
  pollIntervalMs?: number;
  /** How long to wait for the Cube to be running, in ms. Default 300000. */
  bootTimeoutMs?: number;
  /** How long to try SSH before giving up, in ms. Default 180000. */
  sshTimeoutMs?: number;
  /** The pause between SSH tries, in ms. Default 2000. */
  sshRetryMs?: number;
  signal?: AbortSignal | undefined;
}

export const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

export function describeError(err: unknown): string {
  if (err instanceof KrovaError) return `${err.message}`;
  return err instanceof Error ? err.message : String(err);
}

/** The Cube as the API shows it now, or undefined when it is gone or on its way out. */
export async function readCube(krova: KrovaClient, spaceId: string, cubeId: string): Promise<Cube | undefined> {
  try {
    const c = await krova.cubes.get(spaceId, cubeId);
    return c.state === "deleted" || c.operation === "deleting" ? undefined : c;
  } catch (err) {
    if (err instanceof KrovaError && err.status === 404) return undefined;
    throw err;
  }
}

/** Wait for the Cube to be running: a paused one is resumed (never cold started) and a stopped one is woken. */
export async function waitRunning(krova: KrovaClient, spaceId: string, start: Cube, options: BootOptions): Promise<Cube> {
  const interval = options.pollIntervalMs ?? 2000;
  const deadline = Date.now() + (options.bootTimeoutMs ?? 300_000);
  let cube = start;
  let resumed = false;
  let woken = false;
  for (;;) {
    if (options.signal?.aborted) throw new Error("Interrupted.");
    if (cube.state === "running") return cube;
    if (cube.state === "error" || cube.state === "deleted") {
      const why = cube.lastError ? ` (${cube.lastError.message})` : "";
      throw new Error(`The Cube is in the ${cube.state} state${why}.`);
    }
    const failed = resumed ? resumeFailure(cube.id, cube.state) : undefined;
    if (failed !== undefined) throw new Error(cube.state === "stopped" ? `${failed} Run sandbox up again to boot it fresh.` : failed);
    if (Date.now() > deadline) throw new Error(`The Cube was not running after ${Math.round((options.bootTimeoutMs ?? 300_000) / 1000)}s (last state: ${cube.state}).`);
    // A Cube that is pausing or powering off reads `stopping`: it is started once it has settled.
    if (cube.state === "paused") {
      const id = cube.id;
      await resumePaused(() => krova.cubes.resume(spaceId, id), () => krova.cubes.get(spaceId, id), id);
      resumed = true;
    } else if (cube.state === "stopped" && !woken) {
      await krova.cubes.wake(spaceId, cube.id);
      woken = true;
    }
    await sleep(interval);
    const next = await readCube(krova, spaceId, cube.id);
    if (next === undefined) throw new Error(`The Cube ${cube.id} went away while it was starting (it was deleted, or is being deleted).`);
    cube = next;
  }
}

export async function connectWithRetry(krova: KrovaClient, spaceId: string, cubeId: string, options: BootOptions): Promise<CubeShell> {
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
        ...(options.signal !== undefined ? { signal: options.signal } : {}),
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
