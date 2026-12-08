// The transport `krova sync` hands to the SDK's sync engine: the system `ssh` with the
// CLI's pinned host keys for commands, and `rsync` (or, when rsync is not there or fails,
// `tar` over the same ssh) for the bytes. The rules about which files move live in the
// engine (`@krovacloud/sdk/ssh`, sync.ts), so this file only moves what it is told to.

import { type ChildProcess, spawn } from "node:child_process";
import { createReadStream, lstatSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { isIP } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Readable } from "node:stream";

import { isUnderPullPath, type SyncExecResult, type SyncTransport, writeLocalFile } from "@krovacloud/sdk/ssh";

import { buildSSHArgs, type SshInfo } from "./ssh.js";

export interface SshTransportTarget {
  info: SshInfo;
  /** Path of the pinned known_hosts file, or "" when the server sent no host keys. */
  knownHosts: string;
  identity?: string | undefined;
}

/** Programs to run, so a test can point at missing ones. */
export interface SyncTools {
  ssh?: string;
  rsync?: string;
  tar?: string;
}

/** Quote one word for a POSIX shell. */
export function shQuote(arg: string): string {
  if (arg.includes("\0")) throw new TypeError("A shell argument cannot contain a NUL byte.");
  return `'${arg.replaceAll("'", `'\\''`)}'`;
}

/** `ssh` options without the destination: what rsync's `-e` gets. Plain words stay bare, the rest are single-quoted. */
export function rshCommand(bin: string, target: SshTransportTarget): string {
  const full = buildSSHArgs(target.info, {
    ...(target.knownHosts ? { knownHosts: target.knownHosts } : {}),
    ...(target.identity ? { identity: target.identity } : {}),
  });
  const options = full.slice(0, full.indexOf("--"));
  const word = (w: string) => {
    if (/^[A-Za-z0-9_@%+=:,./-]+$/.test(w)) return w;
    if (w.includes("'")) throw new Error("an ssh option cannot contain a single quote");
    return `'${w}'`;
  };
  return [bin, ...options].map(word).join(" ");
}

/** `user@host`, with an IPv6 address in brackets, for rsync's `host:path`. */
export function rsyncHost(info: SshInfo): string {
  const user = info.user.trim();
  const host = isIP(info.host) === 6 ? `[${info.host}]` : info.host;
  return `${user ? `${user}@` : ""}${host}`;
}

interface Finished {
  code: number | null;
  stdout: Buffer;
  stderr: string;
}

/** The most one sync child may print on stdout or stderr before it is stopped: a Cube is not trusted to hold back. */
const MAX_CHILD_OUTPUT_BYTES = 64 * 1024 * 1024;

class MissingProgramError extends Error {
  constructor(readonly program: string) {
    super(`\`${program}\` was not found on your PATH`);
  }
}

interface CollectOptions {
  /** Stop the child and fail after this many bytes on stdout or stderr. Default: no limit. */
  maxBytes?: number;
  /** Leave stdout to whoever it is piped to, and watch only stderr. */
  pipedStdout?: boolean;
}

function collect(child: ChildProcess, program: string, options: CollectOptions = {}): Promise<Finished> {
  const max = options.maxBytes ?? Number.POSITIVE_INFINITY;
  return new Promise((resolve, reject) => {
    const out: Buffer[] = [];
    const err: Buffer[] = [];
    let outBytes = 0;
    let errBytes = 0;
    let settled = false;
    const tooMuch = () => {
      if (settled) return;
      settled = true;
      child.kill();
      reject(new Error(`${program} wrote more than ${max} bytes of output; it was stopped.`));
    };
    child.stdout?.on("data", (c: Buffer) => {
      if (options.pipedStdout) return;
      outBytes += c.length;
      if (outBytes > max) return tooMuch();
      out.push(c);
    });
    child.stderr?.on("data", (c: Buffer) => {
      errBytes += c.length;
      if (errBytes > max) return tooMuch();
      err.push(c);
    });
    child.stdin?.on("error", () => {});
    child.once("error", (e: NodeJS.ErrnoException) => {
      if (settled) return;
      settled = true;
      reject(e.code === "ENOENT" ? new MissingProgramError(program) : e);
    });
    child.once("close", (code) => {
      if (settled) return;
      settled = true;
      resolve({ code, stdout: Buffer.concat(out), stderr: Buffer.concat(err).toString("utf8") });
    });
  });
}

function runProgram(program: string, args: string[], stdin?: string | Buffer, maxBytes?: number): Promise<Finished> {
  const child = spawn(program, args, { stdio: ["pipe", "pipe", "pipe"] });
  const done = collect(child, program, maxBytes === undefined ? {} : { maxBytes });
  child.stdin?.end(stdin);
  return done;
}

function fail(what: string, r: Finished): never {
  throw new Error(`${what}: ${r.stderr.trim() || `exit code ${r.code}`}`);
}

/**
 * What rsync left in a fresh staging folder during a pull. The Cube is the sender and is not
 * trusted: it can add a symlink, a device, a file nobody asked for, or a `.git`. Only regular
 * files that are in `files` (the list the engine took from the Cube) AND equal to or under a
 * path the caller `requested` are accepted, so a lying Cube cannot widen the list; anything
 * else is an error and nothing from this pull is kept. Returns each file with its permission bits.
 */
export function readStagedPull(
  staging: string,
  files: readonly string[],
  requested: readonly string[],
): { rel: string; mode: number }[] {
  const allowed = new Set(files);
  const found: { rel: string; mode: number }[] = [];
  const visit = (rel: string): void => {
    for (const entry of readdirSync(join(staging, rel))) {
      const next = rel === "" ? entry : `${rel}/${entry}`;
      const info = lstatSync(join(staging, next));
      if (info.isDirectory()) {
        visit(next);
      } else if (!info.isFile()) {
        throw new Error(`The Cube sent ${JSON.stringify(next)}, which is not a regular file. Nothing was copied.`);
      } else if (!allowed.has(next) || !isUnderPullPath(next, requested)) {
        throw new Error(`The Cube sent ${JSON.stringify(next)}, which was not asked for. Nothing was copied.`);
      } else {
        found.push({ rel: next, mode: info.mode & 0o777 });
      }
    }
  };
  visit("");
  return found.sort((a, b) => (a.rel < b.rel ? -1 : a.rel > b.rel ? 1 : 0));
}

export function sshSyncTransport(target: SshTransportTarget, tools: SyncTools = {}): SyncTransport {
  const sshBin = tools.ssh ?? "ssh";
  const rsyncBin = tools.rsync ?? "rsync";
  const tarBin = tools.tar ?? "tar";

  const sshArgs = (remoteCmd: string) =>
    buildSSHArgs(target.info, {
      preArgs: ["-T"],
      ...(target.identity ? { identity: target.identity } : {}),
      ...(target.knownHosts ? { knownHosts: target.knownHosts } : {}),
      remoteCmd: [remoteCmd],
    });
  const inFolder = (cwd: string | undefined, command: string) =>
    cwd === undefined ? command : `cd -- ${shQuote(cwd)} && {\n${command}\n}`;

  // One name per line for `tar -T -`. Each name gets `./` in front, so a file called `--version`
  // or `-C` is a name for tar and never an option (a `-T` list line that starts with `-` is read as one).
  const names = (files: readonly string[]): string => {
    if (files.some((f) => f.includes("\n"))) {
      throw new Error("a file name with a newline cannot be copied without rsync");
    }
    return `${files.map((f) => `./${f}`).join("\n")}\n`;
  };

  /** Copy one file back with `cat` over ssh into a temporary file, and rename it into place only when the command succeeded. */
  async function pullOne(remoteRoot: string, localRoot: string, rel: string): Promise<void> {
    const child = spawn(sshBin, sshArgs(inFolder(remoteRoot, `cat -- ${shQuote(`./${rel}`)}`)), {
      stdio: ["ignore", "pipe", "pipe"],
    });
    const errors: Buffer[] = [];
    child.stderr?.on("data", (c: Buffer) => errors.push(c));
    const ended = new Promise<{ code: number | null; error?: NodeJS.ErrnoException }>((resolve) => {
      child.once("error", (error: NodeJS.ErrnoException) => resolve({ code: null, error }));
      child.once("close", (code) => resolve({ code }));
    });
    await writeLocalFile(localRoot, rel, child.stdout as Readable, {
      beforeCommit: async () => {
        const r = await ended;
        if (r.error) throw r.error.code === "ENOENT" ? new MissingProgramError(sshBin) : r.error;
        if (r.code !== 0) {
          throw new Error(`could not copy ${rel} back: ${Buffer.concat(errors).toString("utf8").trim() || `exit code ${r.code}`}`);
        }
      },
    }).catch((err) => {
      child.kill();
      throw err;
    });
  }

  /** Spawn tar with its stdout feeding ssh's stdin (push) or ssh's stdout feeding tar's stdin (pull). */
  async function tarPipe(
    producer: { program: string; args: string[]; stdin: string; env?: NodeJS.ProcessEnv },
    consumer: { program: string; args: string[] },
  ): Promise<void> {
    const a = spawn(producer.program, producer.args, {
      stdio: ["pipe", "pipe", "pipe"],
      ...(producer.env ? { env: producer.env } : {}),
    });
    const b = spawn(consumer.program, consumer.args, { stdio: ["pipe", "pipe", "pipe"] });
    const doneA = collect(a, producer.program, { pipedStdout: true });
    const doneB = collect(b, consumer.program, { maxBytes: MAX_CHILD_OUTPUT_BYTES });
    a.stdout?.pipe(b.stdin as NodeJS.WritableStream);
    a.stdin?.end(producer.stdin);
    // A failed ssh or tar ends one side early; closing the other keeps the pair from hanging.
    const [ra, rb] = await Promise.all([doneA, doneB]);
    if (ra.code !== 0) fail(`${producer.program} failed`, ra);
    if (rb.code !== 0) fail(`${consumer.program} failed`, rb);
  }

  return {
    async exec(command, options = {}): Promise<SyncExecResult> {
      const r = await runProgram(sshBin, sshArgs(inFolder(options.cwd, command)), options.stdin, MAX_CHILD_OUTPUT_BYTES);
      return { stdout: r.stdout.toString("utf8"), stderr: r.stderr, exitCode: r.code };
    },

    async push(remoteRoot, localRoot, files) {
      const list = `${files.join("\0")}\0`;
      try {
        const r = await runProgram(
          rsyncBin,
          [
            "-az",
            "--protect-args",
            "--from0",
            "--files-from=-",
            "-e",
            rshCommand(sshBin, target),
            `${localRoot}/`,
            `${rsyncHost(target.info)}:${remoteRoot}/`,
          ],
          list,
        );
        if (r.code === 0) return;
      } catch (err) {
        if (!(err instanceof MissingProgramError)) throw err;
      }
      // No rsync here or on the Cube, or an rsync that is too old for these options: tar over ssh does the same job.
      await tarPipe(
        {
          program: tarBin,
          args: ["-c", "-f", "-", "-C", localRoot, "-T", "-"],
          stdin: names(files),
          // macOS bsdtar adds a `._<name>` AppleDouble entry for every file with an extended
          // attribute, and the Cube would unpack those as files. This variable stops it (tar(1)
          // documents `--no-mac-metadata` for extract mode only). Other tars ignore it.
          env: { ...process.env, COPYFILE_DISABLE: "1" },
        },
        { program: sshBin, args: sshArgs(inFolder(remoteRoot, "tar -x -o -f -")) },
      );
    },

    /**
     * The Cube sends the bytes, and a Cube is not trusted. rsync writes into a fresh staging
     * folder, never into `localRoot`, and told not to take links, permissions, owners or devices
     * (the options also go to the sender). Then `readStagedPull` accepts only the regular files
     * that were asked for, and each is written into `localRoot` through the SDK's safe writer
     * (no link followed, temporary file and rename). Without rsync, or when it fails, each file
     * is read with `cat` over ssh: no archive is ever unpacked here, so there is no link or
     * hard link or absolute name to be careful about.
     */
    async pull(remoteRoot, localRoot, files, requested) {
      const staging = mkdtempSync(join(tmpdir(), "krova-pull-"));
      try {
        try {
          const r = await runProgram(
            rsyncBin,
            [
              "-az",
              "--no-links",
              "--no-perms",
              "--no-owner",
              "--no-group",
              "--no-devices",
              "--no-specials",
              "--protect-args",
              "--from0",
              "--files-from=-",
              "-e",
              rshCommand(sshBin, target),
              `${rsyncHost(target.info)}:${remoteRoot}/`,
              `${staging}/`,
            ],
            `${files.join("\0")}\0`,
          );
          if (r.code === 0) {
            for (const { rel, mode } of readStagedPull(staging, files, requested)) {
              await writeLocalFile(localRoot, rel, createReadStream(join(staging, rel)), { mode });
            }
            return;
          }
        } catch (err) {
          if (!(err instanceof MissingProgramError)) throw err;
        }
        for (const rel of files) await pullOne(remoteRoot, localRoot, rel);
      } finally {
        rmSync(staging, { recursive: true, force: true });
      }
    },
  };
}
