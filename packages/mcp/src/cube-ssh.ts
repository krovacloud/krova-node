import {
  closeSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { KrovaClient } from "@krovacloud/sdk";
import { type CubeShell, connectCube } from "@krovacloud/sdk/ssh";

/**
 * SSH settings for the tools that run commands and move files on a Cube. They come from the
 * server's environment (see `config.ts`), never from a tool call: a model can choose which Cube
 * it talks to (one the API key can reach), but not which key it logs in with, which host it
 * dials, or where on this machine anything is read or written.
 */
export interface SshSettings {
  /** Path of the private key file, from `KROVA_SSH_KEY_FILE`. */
  keyFile?: string | undefined;
  /** For an encrypted key, from `KROVA_SSH_KEY_PASSPHRASE`. */
  passphrase?: string | undefined;
  /** Bytes of stdout and of stderr a `cube_exec` result may carry. Default {@link DEFAULT_MAX_OUTPUT_BYTES}. */
  maxOutputBytes?: number | undefined;
  /** Bytes of stdout and of stderr written to the log files before the command is stopped. Default {@link DEFAULT_MAX_LOG_BYTES}. */
  maxLogBytes?: number | undefined;
  /** Where the full-output logs go. Default {@link defaultLogRoot}. */
  logDir?: string | undefined;
  /** How many `cube_exec` calls may run at once in this server. Default {@link DEFAULT_MAX_CONCURRENT_EXEC}. */
  maxConcurrentExec?: number | undefined;
  /** How many entries `cube_list_files` reads from a directory before it stops. Default {@link DEFAULT_MAX_LIST_READ}. */
  maxListRead?: number | undefined;
  /** Milliseconds between TERM and KILL. Default 3000. A test hook. */
  killGraceMs?: number | undefined;
  /** Milliseconds after the stop before the call gives up waiting for the command to end. Default 6000. A test hook. */
  giveUpMs?: number | undefined;
}

export const DEFAULT_MAX_OUTPUT_BYTES = 32 * 1024;
export const DEFAULT_MAX_LOG_BYTES = 16 * 1024 * 1024;
export const DEFAULT_MAX_CONCURRENT_EXEC = 4;
export const DEFAULT_MAX_LIST_READ = 10_000;
/** Exec log folders kept; a new run deletes the older ones, and any older than a day. */
const MAX_KEPT_LOGS = 20;
const LOG_MAX_AGE_MS = 24 * 60 * 60 * 1000;
const MAX_KEY_FILE_BYTES = 64 * 1024;
const KILL_GRACE_MS = 3000;
const GIVE_UP_MS = 6000;
const CLOSE_WAIT_MS = 5000;

/**
 * Where full command output goes by default. One folder per user id, so on a shared `/tmp` one
 * user's folder is never another's (and a name another user made up first cannot be ours).
 */
export function defaultLogRoot(): string {
  return join(tmpdir(), `krova-mcp-${process.getuid?.() ?? "user"}`);
}

let runningSsh = 0;

/**
 * Run `fn` only when fewer than the limit of SSH calls are running in this server, so a model
 * that fires many at once (exec, file tools, sync) cannot open that many connections and
 * processes. A call over the limit is refused at once, not queued.
 */
export async function withSshSlot<T>(settings: SshSettings | undefined, fn: () => Promise<T>): Promise<T> {
  const max = settings?.maxConcurrentExec ?? DEFAULT_MAX_CONCURRENT_EXEC;
  if (runningSsh >= max) {
    throw new Error(
      `Too many SSH calls are running on this server already (${max} at a time). Wait for one to finish, then try again.`,
    );
  }
  runningSsh++;
  try {
    return await fn();
  } finally {
    runningSsh--;
  }
}

/** Remove exec log folders older than a day, then the oldest ones beyond `keep`. Only `exec-*` folders that are ours. */
function pruneExecLogs(root: string, keep: number): void {
  let names: string[];
  try {
    names = readdirSync(root).filter((n) => n.startsWith("exec-"));
  } catch {
    return;
  }
  const now = Date.now();
  const found: { path: string; mtime: number }[] = [];
  for (const name of names) {
    const path = join(root, name);
    try {
      const st = lstatSync(path);
      if (!st.isDirectory() || (process.platform !== "win32" && st.uid !== process.getuid?.())) continue;
      found.push({ path, mtime: st.mtimeMs });
    } catch {
      // gone already
    }
  }
  found.sort((a, b) => b.mtime - a.mtime);
  found.forEach((f, i) => {
    if (i >= keep || now - f.mtime > LOG_MAX_AGE_MS) rmSync(f.path, { recursive: true, force: true });
  });
}

/**
 * Read the private key. Fails before any network call when it is not set up, and refuses a
 * file other users can read, as OpenSSH does. Error text never holds the key or its path.
 */
export function loadSshKey(settings: SshSettings | undefined): {
  privateKey: Buffer;
  passphrase?: string;
} {
  const file = settings?.keyFile;
  if (!file) {
    throw new Error(
      "SSH is not set up for this MCP server. Set KROVA_SSH_KEY_FILE in the server's environment to a private key file whose public key is in the Cube's authorized_keys, then restart the server. The key is never sent through a tool call.",
    );
  }
  let stats: ReturnType<typeof statSync>;
  try {
    stats = statSync(file);
  } catch {
    throw new Error("The key file named by KROVA_SSH_KEY_FILE cannot be read.");
  }
  if (!stats.isFile() || stats.size === 0 || stats.size > MAX_KEY_FILE_BYTES) {
    throw new Error("KROVA_SSH_KEY_FILE must name a private key file.");
  }
  if (process.platform !== "win32" && (stats.mode & 0o077) !== 0) {
    throw new Error(
      "The key file named by KROVA_SSH_KEY_FILE can be read by other users. Run chmod 600 on it.",
    );
  }
  let privateKey: Buffer;
  try {
    privateKey = readFileSync(file);
  } catch {
    throw new Error("The key file named by KROVA_SSH_KEY_FILE cannot be read.");
  }
  return settings?.passphrase === undefined
    ? { privateKey }
    : { privateKey, passphrase: settings.passphrase };
}

/**
 * Open an SSH connection to one Cube, run `fn`, and close the connection on every path.
 * The address and the pinned host keys come from `client.cubes.ssh()`, so only a Cube the
 * API key can reach is ever dialed, and a host that presents any other key is refused.
 */
export async function withCubeShell<T>(
  client: KrovaClient,
  spaceId: string,
  cubeId: string,
  settings: SshSettings | undefined,
  fn: (shell: CubeShell) => Promise<T>,
): Promise<T> {
  // Every SSH tool goes through here, so the limit covers exec, the file tools and sync alike.
  return withSshSlot(settings, async () => {
    const key = loadSshKey(settings);
    const shell = await connectCube(client, spaceId, cubeId, {
      privateKey: key.privateKey,
      ...(key.passphrase === undefined ? {} : { passphrase: key.passphrase }),
    });
    try {
      return await fn(shell);
    } finally {
      // A server that never answers the close must not hang the tool.
      await Promise.race([
        shell.close().catch(() => {}),
        new Promise<void>((resolve) => setTimeout(resolve, CLOSE_WAIT_MS).unref()),
      ]);
    }
  });
}

// ---------------------------------------------------------------------------
// Capped capture
// ---------------------------------------------------------------------------

/**
 * Keeps the first and last `cap / 2` bytes of a stream and counts the rest, so memory stays
 * at `cap` however much a command prints. The start of a build log and its error at the end
 * both survive.
 */
export class CappedCapture {
  readonly #half: number;
  readonly #head: Buffer[] = [];
  #headLen = 0;
  #tail: Buffer[] = [];
  #tailLen = 0;
  total = 0;

  constructor(cap: number) {
    this.#half = Math.max(1, Math.floor(cap / 2));
  }

  push(chunk: Buffer): void {
    this.total += chunk.length;
    let rest = chunk;
    if (this.#headLen < this.#half) {
      const take = Math.min(this.#half - this.#headLen, rest.length);
      this.#head.push(rest.subarray(0, take));
      this.#headLen += take;
      rest = rest.subarray(take);
    }
    if (rest.length === 0) return;
    this.#tail.push(rest);
    this.#tailLen += rest.length;
    while (this.#tail.length > 1 && this.#tailLen - (this.#tail[0]?.length ?? 0) >= this.#half) {
      this.#tailLen -= this.#tail.shift()?.length ?? 0;
    }
    if (this.#tailLen > this.#half) {
      const drop = this.#tailLen - this.#half;
      this.#tail[0] = (this.#tail[0] as Buffer).subarray(drop);
      this.#tailLen = this.#half;
    }
  }

  /** The kept text and how many bytes were left out between its two halves. */
  result(): { text: string; omittedBytes: number } {
    const omittedBytes = this.total - this.#headLen - this.#tailLen;
    const head = Buffer.concat(this.#head).toString("utf8");
    const tail = Buffer.concat(this.#tail).toString("utf8");
    if (omittedBytes === 0) return { text: head + tail, omittedBytes };
    return {
      text: `${head}\n[... ${omittedBytes} bytes omitted; the full output is in the log files ...]\n${tail}`,
      omittedBytes,
    };
  }
}

// ---------------------------------------------------------------------------
// Running a command
// ---------------------------------------------------------------------------

/**
 * The log directory must be ours and closed to other users. On a shared /tmp another user
 * could create it first, and then rename what is inside or swap it for a link to read the
 * output of a command. Checked on POSIX only, where owners and modes mean something.
 */
function assertPrivateDir(dir: string): void {
  if (process.platform === "win32") return;
  const stats = lstatSync(dir);
  if (!stats.isDirectory() || stats.uid !== process.getuid?.() || (stats.mode & 0o022) !== 0) {
    throw new Error(
      "The log directory for command output is not private to this user (it must be a real directory that you own and that others cannot write to). Remove it or move it.",
    );
  }
}

export interface ExecInput {
  command?: string | undefined;
  argv?: string[] | undefined;
  cwd?: string | undefined;
  env?: Record<string, string> | undefined;
  timeoutSeconds: number;
}

export interface ExecResult {
  /** `null` when the command was killed or its status was lost. */
  exitCode: number | null;
  signal?: string;
  /** The command ran past `timeoutSeconds` and was sent TERM, then KILL. */
  timedOut: boolean;
  /** The command wrote more than the log limit and was stopped. */
  outputLimitExceeded: boolean;
  stdout: string;
  stderr: string;
  /** True when stdout or stderr is shorter than what the command wrote. */
  truncated: boolean;
  /** Present when `truncated`: a private directory holding `stdout.log` and `stderr.log`, written in full. */
  logDir?: string;
}

interface Sink {
  capture: CappedCapture;
  fd: number;
  written: number;
}

/**
 * Run one command on the Cube without a terminal and collect a bounded result. The command is
 * started with the SDK's `spawn`, so `cwd` and `env` are quoted by the SDK (`argv` is quoted
 * argument by argument; `command` is a shell line by design) and nothing is buffered beyond
 * the cap. Stdin is closed at once.
 *
 * Both streams are also written to log files that only this user can read. They are deleted
 * when nothing was cut, and kept when something was. A command that writes past the log limit
 * is sent TERM, then KILL.
 */
export async function execOnCube(
  shell: CubeShell,
  input: ExecInput,
  settings: SshSettings | undefined,
): Promise<ExecResult> {
  const maxOutput = settings?.maxOutputBytes ?? DEFAULT_MAX_OUTPUT_BYTES;
  const maxLog = settings?.maxLogBytes ?? DEFAULT_MAX_LOG_BYTES;
  const killGraceMs = settings?.killGraceMs ?? KILL_GRACE_MS;
  const giveUpMs = settings?.giveUpMs ?? GIVE_UP_MS;
  const root = settings?.logDir ?? defaultLogRoot();
  mkdirSync(root, { recursive: true, mode: 0o700 });
  assertPrivateDir(root);
  pruneExecLogs(root, MAX_KEPT_LOGS - 1); // room for the one made next
  const logDir = mkdtempSync(join(root, "exec-")); // created 0700

  const sinks: Record<"stdout" | "stderr", Sink> = {
    stdout: { capture: new CappedCapture(maxOutput), fd: openSync(join(logDir, "stdout.log"), "w", 0o600), written: 0 },
    stderr: { capture: new CappedCapture(maxOutput), fd: openSync(join(logDir, "stderr.log"), "w", 0o600), written: 0 },
  };
  // Set before the log files are closed: a server that ignores TERM and KILL can keep sending
  // data after the call has returned, and a late chunk must not be written to a closed file.
  let closed = false;
  let timedOut = false;
  let outputLimitExceeded = false;
  let keepLogs = false;
  let timer: NodeJS.Timeout | undefined;
  let escalate: NodeJS.Timeout | undefined;
  let giveUpTimer: NodeJS.Timeout | undefined;
  let giveUp: () => void = () => {};
  const gaveUp = new Promise<"gave-up">((resolve) => {
    giveUp = () => resolve("gave-up");
  });

  try {
    const options = {
      ...(input.cwd === undefined ? {} : { cwd: input.cwd }),
      ...(input.env === undefined ? {} : { env: input.env }),
    };
    const spawned = await shell.spawn((input.command ?? input.argv) as string | string[], options);
    spawned.closeStdin();

    const stop = () => {
      // A server that ignores signal requests ignores this; the connection close that follows ends the channel.
      const send = (signal: string) => {
        try {
          spawned.kill(signal);
        } catch {
          // already ended, or the SSH library cannot signal now
        }
      };
      send("TERM");
      escalate = setTimeout(() => send("KILL"), killGraceMs);
      giveUpTimer = setTimeout(giveUp, giveUpMs);
    };

    const consume = (name: "stdout" | "stderr", stream: NodeJS.ReadableStream) =>
      new Promise<void>((resolve) => {
        const sink = sinks[name];
        stream.on("data", (chunk: Buffer) => {
          if (closed) return;
          sink.capture.push(chunk);
          const room = maxLog - sink.written;
          if (room > 0) {
            const part = chunk.length <= room ? chunk : chunk.subarray(0, room);
            writeSync(sink.fd, part);
            sink.written += part.length;
          }
          if (sink.capture.total > maxLog && !outputLimitExceeded) {
            outputLimitExceeded = true;
            stop();
          }
        });
        stream.once("end", () => resolve());
        stream.once("error", () => resolve());
        stream.once("close", () => resolve());
      });

    timer = setTimeout(() => {
      timedOut = true;
      stop();
    }, input.timeoutSeconds * 1000);

    const ended = Promise.all([
      spawned.wait(),
      consume("stdout", spawned.stdout),
      consume("stderr", spawned.stderr),
    ]);
    const outcome = await Promise.race([ended, gaveUp]);
    const status = outcome === "gave-up" ? undefined : outcome[0];

    const out = sinks.stdout.capture.result();
    const err = sinks.stderr.capture.result();
    const truncated = out.omittedBytes > 0 || err.omittedBytes > 0 || outputLimitExceeded;
    const result: ExecResult = {
      exitCode: status?.exitCode ?? null,
      timedOut,
      outputLimitExceeded,
      stdout: out.text,
      stderr: err.text,
      truncated,
    };
    if (status?.signal !== undefined) result.signal = status.signal;
    if (truncated) {
      result.logDir = logDir;
      keepLogs = true;
    }
    return result;
  } finally {
    clearTimeout(timer);
    clearTimeout(escalate);
    clearTimeout(giveUpTimer);
    closed = true;
    closeSync(sinks.stdout.fd);
    closeSync(sinks.stderr.fd);
    // The logs stay only when the result tells the caller where they are.
    if (!keepLogs) rmSync(logDir, { recursive: true, force: true });
  }
}
