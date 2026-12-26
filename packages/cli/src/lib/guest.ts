// The exec and files API (`--api`): the SDK's `krova.guest()`, with no SSH and no SSH key.

import { constants as osConstants } from "node:os";

import type { CubeGuest } from "@krovacloud/sdk";
import { GuestRunTimeoutError } from "@krovacloud/sdk";
import type { Command } from "commander";

import { resolveCube } from "./resolve.js";
import { getRuntime, makeClient, resolveSpace } from "./runtime.js";

/** The longest the API lets a command run. `krova exec` has no limit of its own over SSH. */
const MAX_TIMEOUT_MS = 24 * 60 * 60 * 1000;

export async function openCubeApi(cmd: Command, cubeRef: string): Promise<CubeGuest> {
  const rt = getRuntime(cmd);
  const client = makeClient(rt.res);
  const space = await resolveSpace(rt);
  return client.guest(space, await resolveCube(client, space, cubeRef));
}

/**
 * `krova exec --api`: stream the output and return the exit status. The words are joined with
 * spaces and run by the Cube's shell, as over SSH. Ctrl+C is passed to the command.
 */
export async function execOverApi(
  cmd: Command,
  cubeRef: string,
  words: string[],
  opts: { cwd?: string | undefined; env: string[]; timeoutMs?: number | undefined }
): Promise<number> {
  const env: Record<string, string> = {};
  for (const entry of opts.env) {
    const eq = entry.indexOf("=");
    if (eq < 1 || !/^[A-Za-z_][A-Za-z0-9_]*$/.test(entry.slice(0, eq))) {
      throw new Error(`--env needs NAME=value, got ${JSON.stringify(entry)}`);
    }
    env[entry.slice(0, eq)] = entry.slice(eq + 1);
  }
  if (opts.timeoutMs !== undefined && opts.timeoutMs > MAX_TIMEOUT_MS) {
    throw new Error("--command-timeout is at most 24h with --api.");
  }
  const guest = await openCubeApi(cmd, cubeRef);
  let id: string | undefined;
  const forward = (signal: "SIGINT" | "SIGTERM") => {
    // A second Ctrl+C is not caught, so it ends this process; the command may then keep running.
    if (id !== undefined) guest.processes.signal(id, signal === "SIGINT" ? "INT" : "TERM").catch(() => {});
    else process.exit(128 + osConstants.signals[signal]);
  };
  process.once("SIGINT", forward);
  process.once("SIGTERM", forward);
  try {
    const result = await guest.run(words.join(" "), {
      ...(opts.cwd === undefined ? {} : { cwd: opts.cwd }),
      env,
      timeoutMs: opts.timeoutMs ?? MAX_TIMEOUT_MS,
      keepOutputBytes: 0,
      onStart: (started) => {
        id = started;
      },
      onBytes: (stream, chunk) => void process[stream].write(chunk),
    });
    if (result.exitCode !== null) return result.exitCode;
    return 128 + (osConstants.signals[result.signal as NodeJS.Signals] ?? 0);
  } catch (err) {
    // As over SSH (and timeout(1)): a command stopped by --command-timeout exits 124.
    if (err instanceof GuestRunTimeoutError) return 124;
    throw err;
  } finally {
    process.removeListener("SIGINT", forward);
    process.removeListener("SIGTERM", forward);
  }
}
