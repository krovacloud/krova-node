import type { Cube, KrovaClient } from "../client.js";
import { type CubeShell, connectCube, PortWaitTimeoutError } from "../ssh.js";
import { maskSecrets } from "./secrets.js";
import type { SandboxSpec } from "./types.js";
import { checkReady, findSandboxCubes, type SandboxSshKey } from "./up.js";

export interface SandboxDownOptions {
  spaceId: string;
  name: string;
  /** Power the Cube off and keep it, instead of deleting it. */
  stop?: boolean;
}

export interface SandboxDownResult {
  name: string;
  /** How many live Cubes carried the label. 0 is not an error: `down` is safe to run twice. */
  found: number;
  cubes: { id: string; action: "delete" | "stop" }[];
}

/**
 * Delete the sandbox found by its label `sandbox=<name>` (or power it off with `stop`). Nothing
 * found is a success with `found: 0`, so it can run twice. A Cube already being deleted is not
 * touched. The delete is queued: the Cube may take a moment to go.
 */
export async function sandboxDown(krova: KrovaClient, options: SandboxDownOptions): Promise<SandboxDownResult> {
  const found = await findSandboxCubes(krova, options.spaceId, options.name);
  const cubes: SandboxDownResult["cubes"] = [];
  for (const cube of found) {
    if (options.stop) {
      if (cube.state === "running") await krova.cubes.powerOff(options.spaceId, cube.id);
      cubes.push({ id: cube.id, action: "stop" });
    } else {
      await krova.cubes.delete(options.spaceId, cube.id);
      cubes.push({ id: cube.id, action: "delete" });
    }
  }
  return { name: options.name, found: found.length, cubes };
}

export interface SandboxStatusOptions {
  spaceId: string;
  name: string;
  /** With a key and the spec, status logs in and checks `ports` and `ready`. Without them it only reads the API. */
  ssh?: SandboxSshKey;
  spec?: SandboxSpec;
  /** Secret values, only so that command output in the notes can be masked. */
  secretValues?: Readonly<Record<string, string>>;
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
  const cube = cubes[0];
  if (cubes.length > 1) result.notes.push(`${cubes.length} Cubes carry the label sandbox=${options.name}; the checks look at the first.`);
  if (!cube) return result;
  if (!options.ssh || !options.spec) {
    result.notes.push("ready and ports were not checked: they need the SSH key and the spec.");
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
    if (options.spec.ready) {
      const r = await checkReady(shell, options.spec, options.spec.ready, mask, 20_000);
      result.ready = r.ok;
      if (!r.ok) result.notes.push(`ready: ${r.detail}`);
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
