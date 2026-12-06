// Open an SSH connection to a Cube with the SDK's SSH module (`@krovacloud/sdk/ssh`), the same
// functions the MCP server calls. Used by `krova files`. The system `ssh` is not involved, so
// the key has to be a file: `-i` or KROVA_SSH_KEY_FILE.

import { readFileSync, statSync } from "node:fs";

import type { Command } from "commander";
import type { CubeShell } from "@krovacloud/sdk/ssh";

import { resolveCube } from "./resolve.js";
import { getRuntime, makeClient, resolveSpace } from "./runtime.js";

export const KEY_FILE_ENV = "KROVA_SSH_KEY_FILE";
export const KEY_PASSPHRASE_ENV = "KROVA_SSH_KEY_PASSPHRASE";

/** Read the private key named by `identity` or KROVA_SSH_KEY_FILE. Refuses a key other users can read, as ssh does. */
export function loadIdentity(
  identity: string | undefined,
  env: NodeJS.ProcessEnv = process.env
): { privateKey: Buffer; passphrase?: string } {
  const file = (identity ?? "").trim() || (env[KEY_FILE_ENV] ?? "").trim();
  if (!file) {
    throw new Error(
      `no SSH key: pass --identity <file>, or set ${KEY_FILE_ENV}, to a private key whose public key is in the Cube's authorized_keys`
    );
  }
  let stats: ReturnType<typeof statSync>;
  try {
    stats = statSync(file);
  } catch (err) {
    throw new Error(`cannot read the SSH key ${file}: ${(err as NodeJS.ErrnoException).code ?? "failed"}`);
  }
  if (!stats.isFile() || stats.size === 0 || stats.size > 64 * 1024) {
    throw new Error(`${file} is not a private key file`);
  }
  if (process.platform !== "win32" && (stats.mode & 0o077) !== 0) {
    throw new Error(`the SSH key ${file} can be read by other users; run chmod 600 on it`);
  }
  const privateKey = readFileSync(file);
  const passphrase = env[KEY_PASSPHRASE_ENV] || undefined;
  return passphrase === undefined ? { privateKey } : { privateKey, passphrase };
}

/**
 * Resolve the Cube (name or ID) in the current Space and open a connection to it. The address
 * and the pinned host keys come from the API for that Cube, so a Cube this API key cannot
 * reach is never dialed. The caller closes the shell.
 */
export async function openCubeShell(
  cmd: Command,
  cubeRef: string,
  identity: string | undefined
): Promise<CubeShell> {
  // Read the key first: a missing key should not cost an API round trip.
  const key = loadIdentity(identity);
  const rt = getRuntime(cmd);
  const client = makeClient(rt.res);
  const space = await resolveSpace(rt);
  const id = await resolveCube(client, space, cubeRef);
  // Loaded on use: the SSH library is not needed by any other command.
  const { connectCube } = await import("@krovacloud/sdk/ssh");
  return connectCube(client, space, id, {
    privateKey: key.privateKey,
    ...(key.passphrase === undefined ? {} : { passphrase: key.passphrase }),
  });
}
