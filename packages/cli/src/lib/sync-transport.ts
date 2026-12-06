// The transport `krova sync` hands to the SDK's sync engine: the system `ssh` with the
// CLI's pinned host keys for commands, and `rsync` (or, when rsync is not there or fails,
// `tar` over the same ssh) for the bytes. The rules about which files move live in the
// engine (`@krovacloud/sdk/ssh`, sync.ts), so this file only moves what it is told to.

import { type ChildProcess, spawn } from "node:child_process";
import { isIP } from "node:net";

import type { SyncExecResult, SyncTransport } from "@krovacloud/sdk/ssh";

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

class MissingProgramError extends Error {
  constructor(readonly program: string) {
    super(`\`${program}\` was not found on your PATH`);
  }
}

function collect(child: ChildProcess, program: string): Promise<Finished> {
  return new Promise((resolve, reject) => {
    const out: Buffer[] = [];
    const err: Buffer[] = [];
    child.stdout?.on("data", (c: Buffer) => out.push(c));
    child.stderr?.on("data", (c: Buffer) => err.push(c));
    child.stdin?.on("error", () => {});
    child.once("error", (e: NodeJS.ErrnoException) => {
      reject(e.code === "ENOENT" ? new MissingProgramError(program) : e);
    });
    child.once("close", (code) =>
      resolve({ code, stdout: Buffer.concat(out), stderr: Buffer.concat(err).toString("utf8") }),
    );
  });
}

function runProgram(program: string, args: string[], stdin?: string | Buffer): Promise<Finished> {
  const child = spawn(program, args, { stdio: ["pipe", "pipe", "pipe"] });
  const done = collect(child, program);
  child.stdin?.end(stdin);
  return done;
}

function fail(what: string, r: Finished): never {
  throw new Error(`${what}: ${r.stderr.trim() || `exit code ${r.code}`}`);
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

  const names = (files: readonly string[]): string => {
    if (files.some((f) => f.includes("\n"))) {
      throw new Error("a file name with a newline cannot be copied without rsync");
    }
    return `${files.join("\n")}\n`;
  };

  /** Spawn tar with its stdout feeding ssh's stdin (push) or ssh's stdout feeding tar's stdin (pull). */
  async function tarPipe(
    producer: { program: string; args: string[]; stdin: string },
    consumer: { program: string; args: string[] },
  ): Promise<void> {
    const a = spawn(producer.program, producer.args, { stdio: ["pipe", "pipe", "pipe"] });
    const b = spawn(consumer.program, consumer.args, { stdio: ["pipe", "pipe", "pipe"] });
    const doneA = collect(a, producer.program);
    const doneB = collect(b, consumer.program);
    a.stdout?.pipe(b.stdin as NodeJS.WritableStream);
    a.stdin?.end(producer.stdin);
    // A failed ssh or tar ends one side early; closing the other keeps the pair from hanging.
    const [ra, rb] = await Promise.all([doneA, doneB]);
    if (ra.code !== 0) fail(`${producer.program} failed`, ra);
    if (rb.code !== 0) fail(`${consumer.program} failed`, rb);
  }

  return {
    async exec(command, options = {}): Promise<SyncExecResult> {
      const r = await runProgram(sshBin, sshArgs(inFolder(options.cwd, command)), options.stdin);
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
        { program: tarBin, args: ["-c", "-f", "-", "-C", localRoot, "-T", "-"], stdin: names(files) },
        { program: sshBin, args: sshArgs(inFolder(remoteRoot, "tar -x -o -f -")) },
      );
    },

    async pull(remoteRoot, localRoot, files) {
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
            `${rsyncHost(target.info)}:${remoteRoot}/`,
            `${localRoot}/`,
          ],
          list,
        );
        if (r.code === 0) return;
      } catch (err) {
        if (!(err instanceof MissingProgramError)) throw err;
      }
      await tarPipe(
        { program: sshBin, args: sshArgs(inFolder(remoteRoot, "tar -c -f - -T -")), stdin: names(files) },
        { program: tarBin, args: ["-x", "-o", "-f", "-", "-C", localRoot] },
      );
    },
  };
}
