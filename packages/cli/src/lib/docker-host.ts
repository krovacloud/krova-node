// Point the local `docker` at a Cube's engine over the Cube's own SSH.
//
// Docker 29.8.2 runs plain `ssh -l <user> -p <port> -o ConnectTimeout=30 -T -- <host>
// docker system dial-stdio` and can pass no `-i`, `-F` or `-o`, so everything else has to come
// from an ssh config entry. The SDK's `dockerHost` builds that entry (and the pinned known_hosts
// lines); this file saves them in files of our own and, only when asked, adds an `Include` line
// for them to ~/.ssh/config. Nothing here rewrites a line of the user's own ssh config.

import { execFile } from "node:child_process";
import { randomBytes } from "node:crypto";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";

import type { Command } from "commander";
import type { DockerHost } from "@krovacloud/sdk/docker";

import { configDir } from "./config.js";
import { KEY_FILE_ENV } from "./cube-shell.js";
import { resolveCube } from "./resolve.js";
import { getRuntime, makeClient, resolveSpace } from "./runtime.js";

/** Where the per-Cube config and known_hosts files live. */
export function dockerDir(): string {
  return join(configDir(), "docker");
}

export interface DockerHostFiles {
  configFile: string;
  knownHostsFile: string;
}

/** Save the entry and the pinned keys for one Cube. A second run replaces both files, so a rebuilt Cube's new keys never sit beside the old ones. */
export function writeDockerHostFiles(host: DockerHost, dir: string): DockerHostFiles {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const configFile = join(dir, `${host.alias}.conf`);
  const knownHostsFile = join(dir, `${host.alias}.known_hosts`);
  for (const [path, text] of [
    [configFile, host.sshConfig],
    [knownHostsFile, host.knownHosts],
  ] as const) {
    writeFileSync(path, text, { mode: 0o600 });
    chmodSync(path, 0o600);
  }
  return { configFile, knownHostsFile };
}

/** The `Include` line that makes ssh read every entry saved in `dir`. */
export function includeLine(dir: string): string {
  if (/["\\%\u0000-\u001f\u007f]/.test(dir)) {
    throw new Error("the config directory has a character that cannot go in an Include line");
  }
  const pattern = `${dir}/*.conf`;
  return /\s/.test(pattern) ? `Include "${pattern}"` : `Include ${pattern}`;
}

/**
 * Put `line` at the top of the ssh config file (an `Include` only applies to everything when it
 * comes before the first `Host` or `Match`). Keeps every existing line, saves the original once as
 * `<file>.krova-backup`, keeps the file's mode, and writes through a symlink instead of replacing
 * it. `present` means the line was already there and nothing changed.
 */
export function addInclude(file: string, line: string): "added" | "present" {
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
  let existing = "";
  let mode = 0o600;
  // A config that is a link (a dotfiles manager) is changed where it really lives.
  let target = file;
  if (existsSync(file)) {
    target = realpathSync(file);
    existing = readFileSync(target, "utf8");
    mode = statSync(target).mode & 0o777;
  }
  if (includeIsAtTop(existing, line)) return "present";
  const backup = `${file}.krova-backup`;
  if (existing !== "" && !existsSync(backup)) writeFileSync(backup, existing, { mode: 0o600, flag: "wx" });
  // Write the whole new file beside the old one and rename it over: a crash or a full disk
  // leaves the old config as it was, never half of a new one.
  const temp = join(dirname(target), `.${basename(target)}.krova-${process.pid}-${randomBytes(4).toString("hex")}.tmp`);
  try {
    writeFileSync(temp, `${line}\n\n${existing}`, { mode, flag: "wx" });
    chmodSync(temp, mode);
    renameSync(temp, target);
  } catch (err) {
    rmSync(temp, { force: true });
    throw err;
  }
  return "added";
}

/**
 * True when `line` is in `text` where ssh applies it to every host: before the first `Host` or
 * `Match` line. The same line inside a `Host` block only applies to that host, so it does not
 * count as present.
 */
export function includeIsAtTop(text: string, line: string): boolean {
  for (const raw of text.split(/\r?\n/)) {
    const l = raw.trim();
    if (l === "" || l.startsWith("#")) continue;
    if (l === line) return true;
    if (/^(host|match)(\s|=|$)/i.test(l)) return false;
  }
  return false;
}

export interface PrepareOptions {
  identity?: string | undefined;
  alias?: string | undefined;
  addInclude?: boolean | undefined;
}

export interface PreparedDockerHost {
  host: DockerHost;
  files: DockerHostFiles;
  include: { line: string; status: "added" | "present" | "not-added" };
}

/** Resolve the Cube, build its Docker host with the SDK, save the files, and add the Include only when `addInclude` is set. */
export async function prepareDockerHost(
  cmd: Command,
  cubeRef: string,
  opts: PrepareOptions
): Promise<PreparedDockerHost> {
  const rt = getRuntime(cmd);
  const client = makeClient(rt.res);
  const space = await resolveSpace(rt);
  const id = await resolveCube(client, space, cubeRef);
  const { dockerHost, defaultDockerAlias } = await import("@krovacloud/sdk/docker");

  const dir = dockerDir();
  const alias = opts.alias ?? defaultDockerAlias(id);
  const identity = (opts.identity ?? "").trim() || (process.env[KEY_FILE_ENV] ?? "").trim();
  if (identity && !existsSync(identity)) throw new Error(`the SSH key ${identity} does not exist`);

  const host = await dockerHost(client, space, id, {
    knownHostsFile: join(dir, `${alias}.known_hosts`),
    alias,
    ...(identity ? { identityFile: resolve(identity) } : {}),
  });
  const files = writeDockerHostFiles(host, dir);
  const line = includeLine(dir);
  const status = opts.addInclude ? addInclude(join(homedir(), ".ssh", "config"), line) : alreadyIncluded(line);
  return { host, files, include: { line, status } };
}

function alreadyIncluded(line: string): "present" | "not-added" {
  try {
    const text = readFileSync(join(homedir(), ".ssh", "config"), "utf8");
    return includeIsAtTop(text, line) ? "present" : "not-added";
  } catch {
    return "not-added";
  }
}

/** Run `docker` with these arguments (no shell) and return its exit code and stderr. */
export function runDocker(args: string[]): Promise<{ code: number; stderr: string }> {
  return new Promise((resolvePromise, reject) => {
    execFile("docker", args, { encoding: "utf8" }, (err, _stdout, stderr) => {
      if (err && (err as NodeJS.ErrnoException).code === "ENOENT") {
        return reject(new Error("`docker` was not found on your PATH"));
      }
      const code = err ? (typeof (err as { code?: unknown }).code === "number" ? ((err as { code: number }).code) : 1) : 0;
      resolvePromise({ code, stderr });
    });
  });
}
