import type { Cube, KrovaClient } from "../client.js";
import { type CubeShell, connectCube, PortWaitTimeoutError } from "../ssh.js";
import { maskSecrets } from "./secrets.js";
import type { SandboxSpec } from "./types.js";
import { checkReady, findSandboxCubes, isOwnedCube, isProtectedCube, SANDBOX_ID_LABEL, SANDBOX_RUN_LABEL, type SandboxSshKey } from "./up.js";

/** How old a Cube with `sandbox-run` and no `sandbox-id` must be before `down` treats it as the leftover of an `up` that never bound it. */
export const UNBOUND_LEFTOVER_MS = 15 * 60 * 1000;

/**
 * A Cube that `up` made and never bound (the read-back or the bind failed, or it was kept after a failure):
 * it has the run label and no id, and is old enough that no `up` is still binding it.
 */
export function isUnboundLeftover(c: Cube, now = Date.now()): boolean {
  if (c.labels?.[SANDBOX_RUN_LABEL] === undefined || c.labels?.[SANDBOX_ID_LABEL] !== undefined) return false;
  const made = Date.parse(c.createdAt);
  return Number.isFinite(made) && now - made > UNBOUND_LEFTOVER_MS;
}

export interface SandboxDownOptions {
  spaceId: string;
  name: string;
  /** Power the Cube off and keep it, instead of deleting it. */
  stop?: boolean;
  /**
   * Act on every Cube that carries the label when there is more than one. Without it, more than
   * one is refused and nothing is changed. A protected Cube is never touched either way.
   */
  allMatching?: boolean;
  /**
   * The SSH key `up` used. A Cube is acted on only when it carries the `sandbox-id` that this key
   * works out for that Cube; any other Cube with the label is left alone, because it was not made
   * by this tool with this key (the label `sandbox=<name>` can be set by hand, and a copied
   * `sandbox-id` names another Cube). Required, unless `labelOnly` is set.
   */
  ssh?: Pick<SandboxSshKey, "privateKey">;
  /**
   * Act on the label alone, with no key to prove the Cube is this tool's. Only for a person who
   * has looked at which Cube it is (the CLI's `--label-only`); never for a caller that takes the
   * name from a model.
   */
  labelOnly?: boolean;
}

export interface SandboxDownResult {
  name: string;
  /** How many live Cubes carried the label. 0 is not an error: `down` is safe to run twice. */
  found: number;
  cubes: { id: string; action: "delete" | "stop" | "already-stopped" }[];
  /** Cubes with the label that were left alone, with the reason. Only with `allMatching`; otherwise `down` throws. */
  skipped: { id: string; reason: "protected" | "not-owned" }[];
}

/** `down` refused. Nothing was changed. */
export class SandboxDownError extends Error {
  readonly reason: "protected" | "not-owned" | "several" | "no-key" | "delete-when-stopped";
  readonly cubeIds: string[];
  constructor(reason: SandboxDownError["reason"], cubeIds: string[], message: string) {
    super(message);
    this.name = "SandboxDownError";
    this.reason = reason;
    this.cubeIds = cubeIds;
  }
}

/**
 * Delete the sandbox found by its label `sandbox=<name>` (or power it off with `stop`). Nothing
 * found is a success with `found: 0`, so it can run twice. A Cube already being deleted is not
 * touched. The delete is queued: the Cube may take a moment to go.
 *
 * The label is only a name, and anyone who may manage Cubes can put it on any Cube, so `down`
 * checks it again on each Cube and then refuses, changing nothing, when: a matching Cube has
 * termination protection (for delete and for `stop` alike); more than one Cube matches (unless
 * `allMatching`, which still never touches a protected one); the only matching Cube does not
 * carry the `sandbox-id` that `ssh` works out for it; or `stop` is asked for a Cube with
 * `deleteWhenStopped`, which would delete it instead of keeping it. Without `ssh` (and without
 * `labelOnly`) it refuses at once. With `ssh`, a Cube that has a `sandbox-run` label and no
 * `sandbox-id` and was made more than 15 minutes ago is also removed: it is what an `up` that
 * failed before it bound the Cube leaves behind.
 */
export async function sandboxDown(krova: KrovaClient, options: SandboxDownOptions): Promise<SandboxDownResult> {
  if (options.ssh === undefined && options.labelOnly !== true) {
    throw new SandboxDownError(
      "no-key",
      [],
      `sandbox down needs the SSH key that sandbox up used, to prove that a Cube labeled sandbox=${options.name} is the one up made (the label can be set by hand on any Cube). Nothing was changed. Give the key, or, if you have checked which Cube it is, act on the label alone.`,
    );
  }
  const found = await findSandboxCubes(krova, options.spaceId, options.name);
  const skipped: SandboxDownResult["skipped"] = [];
  const todo: Cube[] = [];
  for (const cube of found) {
    if (isProtectedCube(cube)) skipped.push({ id: cube.id, reason: "protected" });
    else if (options.ssh !== undefined && !isOwnedCube(cube, options.spaceId, options.name, options.ssh.privateKey) && !isUnboundLeftover(cube)) skipped.push({ id: cube.id, reason: "not-owned" });
    else todo.push(cube);
  }
  if (found.length > 1 && !options.allMatching) {
    throw new SandboxDownError(
      "several",
      found.map((c) => c.id),
      `${found.length} Cubes carry the label sandbox=${options.name} (${found.map((c) => c.id).join(", ")}, so one of them was probably labeled by hand). Nothing was changed. Check them, delete the extra ones yourself, or pass allMatching to act on all that are not protected.`,
    );
  }
  if (!options.allMatching) {
    const only = skipped[0];
    if (only?.reason === "protected") {
      throw new SandboxDownError("protected", [only.id], `The Cube ${only.id} carries the label sandbox=${options.name} but has termination protection on, so sandbox down will not ${options.stop ? "power it off" : "delete it"}. Nothing was changed. If it is yours, turn protection off first.`);
    }
    if (only?.reason === "not-owned") {
      throw new SandboxDownError("not-owned", [only.id], `The Cube ${only.id} carries the label sandbox=${options.name} but not the ${SANDBOX_ID_LABEL} label that sandbox up gives the Cubes it makes with this SSH key, so it was left alone. Nothing was changed.`);
    }
  }
  const cubes: SandboxDownResult["cubes"] = [];
  // A Cube with deleteWhenStopped deletes itself, and its disk, when it is powered off: --stop
  // would delete it instead of keeping it. Refuse before anything is changed.
  if (options.stop) {
    const doomed = todo.filter((c) => c.deleteWhenStopped);
    if (doomed.length > 0) {
      const ids = doomed.map((c) => c.id).join(", ");
      throw new SandboxDownError(
        "delete-when-stopped",
        doomed.map((c) => c.id),
        `The Cube ${ids} ${doomed.length === 1 ? "is" : "are"} set to delete ${doomed.length === 1 ? "itself" : "themselves"} when stopped, so sandbox down --stop would delete ${doomed.length === 1 ? "it" : "them"} and the disk, not keep ${doomed.length === 1 ? "it" : "them"}. Nothing was changed. Run sandbox down without --stop to delete it on purpose, or turn deleteWhenStopped off first.`,
      );
    }
  }
  for (const cube of todo) {
    if (options.stop) {
      if (cube.state === "running") {
        await krova.cubes.powerOff(options.spaceId, cube.id);
        cubes.push({ id: cube.id, action: "stop" });
      } else {
        cubes.push({ id: cube.id, action: "already-stopped" });
      }
    } else {
      await krova.cubes.delete(options.spaceId, cube.id);
      cubes.push({ id: cube.id, action: "delete" });
    }
  }
  return { name: options.name, found: found.length, cubes, skipped };
}

export interface SandboxStatusOptions {
  spaceId: string;
  name: string;
  /** With a key and the spec, status logs in and checks `ports` and `ready`. Without them it only reads the API. */
  ssh?: SandboxSshKey;
  spec?: SandboxSpec;
  /** Secret values, only so that command output in the notes can be masked. */
  secretValues?: Readonly<Record<string, string>>;
  /**
   * Run a `ready` check that is a command or a URL on the Cube. Default true. A caller that takes
   * the spec from a model (the MCP server) sets it to false: status then checks only `ports` and a
   * `ready` of kind port, which are fixed scripts, and runs no command the spec wrote.
   */
  runReadyCommands?: boolean;
}

export interface SandboxStatusCube {
  id: string;
  state: string;
  operation: string | null;
  image: string;
  resources: { vcpu: number; ramGb: number; diskGb: number };
  deleteAt: string | null;
  lastError: { code: string; message: string } | null;
  createdAt: string;
}

export interface SandboxStatusResult {
  name: string;
  found: boolean;
  cubes: SandboxStatusCube[];
  /** `skipped` when there was no key, no running Cube or no spec; `failed` when SSH did not work. */
  checks: "skipped" | "done" | "failed";
  /** `null` when the spec has no ready check or the checks did not run. */
  ready: boolean | null;
  ports?: { port: number; listening: boolean }[];
  ssh?: { host: string; port: number; user: string };
  notes: string[];
}

const summarize = (c: Cube): SandboxStatusCube => ({
  id: c.id,
  state: c.state,
  operation: c.operation,
  image: c.image,
  resources: c.resources,
  deleteAt: c.deleteAt,
  lastError: c.lastError,
  createdAt: c.createdAt,
});

/**
 * The state of a sandbox: what the API says about its Cube, and with an SSH key and the spec,
 * whether its `ready` check passes and whether each of its `ports` is listening.
 */
export async function sandboxStatus(krova: KrovaClient, options: SandboxStatusOptions): Promise<SandboxStatusResult> {
  const cubes = await findSandboxCubes(krova, options.spaceId, options.name);
  const result: SandboxStatusResult = {
    name: options.name,
    found: cubes.length > 0,
    cubes: cubes.map(summarize),
    checks: "skipped",
    ready: null,
    notes: [],
  };
  if (cubes.length > 1) result.notes.push(`${cubes.length} Cubes carry the label sandbox=${options.name}; the checks look only at one that this SSH key made.`);
  if (cubes.length === 0) return result;
  if (!options.ssh || !options.spec) {
    result.notes.push("ready and ports were not checked: they need the SSH key and the spec.");
    return result;
  }
  // The checks log in and may run the spec's commands: only on a Cube that this key made (the label alone can be set by hand on any Cube).
  const privateKey = options.ssh.privateKey;
  const cube = cubes.find((c) => isOwnedCube(c, options.spaceId, options.name, privateKey));
  if (!cube) {
    result.notes.push(`ready and ports were not checked: no Cube with the label sandbox=${options.name} carries the ${SANDBOX_ID_LABEL} that this SSH key works out for it, so nothing was logged in to.`);
    return result;
  }
  if (cube.state !== "running") {
    result.notes.push(`ready and ports were not checked: the Cube is ${cube.state}.`);
    return result;
  }
  const mask = maskSecrets(Object.values(options.secretValues ?? {}));
  let shell: CubeShell | undefined;
  try {
    shell = await connectCube(krova, options.spaceId, cube.id, {
      privateKey: options.ssh.privateKey,
      ...(options.ssh.passphrase !== undefined ? { passphrase: options.ssh.passphrase } : {}),
      readyTimeoutMs: 10_000,
    });
    result.ssh = { host: shell.host, port: shell.port, user: shell.user };
    if (options.spec.ready && options.runReadyCommands === false && options.spec.ready.kind !== "port") {
      result.notes.push("ready was not checked: this caller does not run the command or URL of a ready check.");
    } else if (options.spec.ready) {
      const r = await checkReady(shell, options.spec, options.spec.ready, mask, 20_000);
      result.ready = r.ok;
      // A command can print a secret, and status may not have the values to mask it with
      // (unlike up). Its output is not repeated here; the pass/fail is.
      if (!r.ok) result.notes.push(options.spec.ready.kind === "command" ? "ready: the ready command did not pass. Its output is not shown: it may hold a secret that status cannot mask. Run sandbox up to see it masked." : `ready: ${r.detail}`);
    }
    if (options.spec.ports.length > 0) {
      result.ports = [];
      for (const p of options.spec.ports) {
        let listening = true;
        try {
          await shell.processes.waitForPort(p.port, { timeoutMs: 1000 });
        } catch (err) {
          if (!(err instanceof PortWaitTimeoutError)) throw err;
          listening = false;
        }
        result.ports.push({ port: p.port, listening });
      }
    }
    result.checks = "done";
  } catch (err) {
    result.checks = "failed";
    result.notes.push(`The checks could not run: ${mask(err instanceof Error ? err.message : String(err))}`);
  } finally {
    if (shell) await shell.close().catch(() => {});
  }
  return result;
}
