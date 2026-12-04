/**
 * `@krovacloud/sdk/ssh` — run commands and move files on a Cube over its own SSH.
 *
 * Node only. Krova has no exec or files API: the commands and the bytes go
 * straight from your process to the Cube's sshd, authenticated with a private
 * key you supply. The Krova API is used for one thing, the Cube's address and
 * its pinned host keys (`cubes.ssh()`), so the connection is verified strictly:
 * a host key that does not match is refused, and there is no way to switch the
 * check off.
 *
 * @example
 * ```ts
 * import { KrovaClient } from "@krovacloud/sdk";
 * import { connectCube } from "@krovacloud/sdk/ssh";
 *
 * const krova = new KrovaClient({ apiKey: process.env.KROVA_API_KEY! });
 * const shell = await connectCube(krova, spaceId, cubeId, { privateKey });
 * try {
 *   const { stdout, exitCode } = await shell.run(["ls", "-la", "/srv"]);
 * } finally {
 *   await shell.close();
 * }
 * ```
 */
import { createHash, randomBytes } from "node:crypto";
import { PassThrough, type Readable } from "node:stream";
import { StringDecoder } from "node:string_decoder";
import ssh2, { type ClientChannel, type SFTPWrapper, type Client as SshClient } from "ssh2";
import type { CubeSshInfo } from "./client.js";

// ssh2 is CommonJS; Node's named-export detection only finds some of its exports, so take them off the default.
const { Client } = ssh2;

/** A host public key as the Krova API returns it: `key` is the base64 blob of the OpenSSH `.pub` line. */
export interface HostKey {
  type: string;
  key: string;
}

/** Base class for every error this module throws on its own. */
export class SshError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "SshError";
  }
}

/** The Cube presented a host key that is not one of the pinned keys (or there were no keys to pin). */
export class HostKeyMismatchError extends SshError {
  /** `SHA256:...` fingerprint of the key the server presented, when it presented one. */
  readonly fingerprint: string | undefined;
  constructor(message: string, fingerprint?: string) {
    super(message);
    this.name = "HostKeyMismatchError";
    this.fingerprint = fingerprint;
  }
}

/** `run()` hit its `timeoutMs`; the channel was closed. */
export class RunTimeoutError extends SshError {
  readonly timeoutMs: number;
  constructor(timeoutMs: number) {
    super(`Command timed out after ${timeoutMs} ms.`);
    this.name = "RunTimeoutError";
    this.timeoutMs = timeoutMs;
  }
}

/** No background process has this id on the Cube (it was never started, or it was removed). */
export class ProcessNotFoundError extends SshError {
  readonly id: string;
  constructor(id: string) {
    super(`No background process "${id}" on this Cube.`);
    this.name = "ProcessNotFoundError";
    this.id = id;
  }
}

/** `processes.remove()` refuses a process that is still running; kill it or wait for it first. */
export class ProcessRunningError extends SshError {
  readonly id: string;
  constructor(id: string) {
    super(
      `Background process "${id}" is still running. Kill it or wait for it before removing it.`,
    );
    this.name = "ProcessRunningError";
    this.id = id;
  }
}

/** `processes.wait()` hit its `timeoutMs`. The process keeps running. */
export class WaitTimeoutError extends SshError {
  readonly timeoutMs: number;
  constructor(timeoutMs: number) {
    super(`The process was still running after ${timeoutMs} ms.`);
    this.name = "WaitTimeoutError";
    this.timeoutMs = timeoutMs;
  }
}

/**
 * Nothing listened on the port in time (`reason` is `"timeout"`), or the process ended before
 * anything did (`reason` is `"process-exited"`, with its `exitCode` and the last 4 KB of its
 * `stderr`). Thrown by `processes.waitForPort` and by `processes.start` with `waitForPort`.
 * The process is left as it was: when `start` throws this, `processId` says which one it is.
 */
export class PortWaitTimeoutError extends SshError {
  readonly reason: "timeout" | "process-exited";
  readonly port: number;
  readonly host: string;
  readonly timeoutMs: number;
  /** The process that was waited for; set when the wait came from `start`. */
  readonly processId: string | undefined;
  /** `process-exited` only: its exit status, `null` when none was recorded (killed with `KILL`). */
  readonly exitCode: number | null | undefined;
  /** `process-exited` only: the last 4 KB (4096 bytes) of its stderr. */
  readonly stderr: string | undefined;
  constructor(init: {
    reason: "timeout" | "process-exited";
    port: number;
    host: string;
    timeoutMs: number;
    processId?: string;
    exitCode?: number | null;
    stderr?: string;
  }) {
    const where = `${init.host}:${init.port}`;
    super(
      init.reason === "timeout"
        ? `Nothing listened on ${where} within ${init.timeoutMs} ms.`
        : init.exitCode === null || init.exitCode === undefined
          ? `The process ended without an exit code before ${where} was listening.`
          : `The process exited with code ${init.exitCode} before ${where} was listening.`,
    );
    this.name = "PortWaitTimeoutError";
    this.reason = init.reason;
    this.port = init.port;
    this.host = init.host;
    this.timeoutMs = init.timeoutMs;
    this.processId = init.processId;
    this.exitCode = init.exitCode;
    this.stderr = init.stderr;
  }
}

// ---------------------------------------------------------------------------
// Quoting
// ---------------------------------------------------------------------------

/**
 * POSIX single-quote escape: the result is one shell word that expands to
 * exactly `arg`. Nothing inside is interpreted (`$()`, backticks, `*`, newlines).
 * A NUL byte cannot exist in a command line and is refused.
 */
export function shellQuote(arg: string): string {
  if (arg.includes("\0")) {
    throw new TypeError("Shell arguments cannot contain a NUL byte.");
  }
  return `'${arg.replaceAll("'", `'\\''`)}'`;
}

const ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;

/** Throws a `TypeError` unless `name` is a valid shell variable name. */
export function assertEnvName(name: string): void {
  if (!ENV_NAME.test(name)) {
    throw new TypeError(`Invalid environment variable name: ${JSON.stringify(name)}.`);
  }
}

/**
 * Build the remote command line. A string runs as written; a string array has
 * each element quoted. `cwd` and `env` become `cd ... && export ... && ...`, with a
 * string command wrapped in a group so both apply to all of it.
 */
export function buildCommand(
  command: string | readonly string[],
  opts: { cwd?: string | undefined; env?: Readonly<Record<string, string>> | undefined } = {},
): string {
  const body =
    typeof command === "string" ? command : command.map((part) => shellQuote(part)).join(" ");
  if (body.trim() === "") throw new TypeError("Command is empty.");
  const pre: string[] = [];
  if (opts.cwd !== undefined) {
    if (opts.cwd === "") throw new TypeError("cwd cannot be an empty string.");
    // `--` so a cwd that starts with `-` is a path, never an option to `cd`.
    pre.push(`cd -- ${shellQuote(opts.cwd)}`);
  }
  const entries = Object.entries(opts.env ?? {});
  if (entries.length > 0) {
    const assigns = entries.map(([name, value]) => {
      assertEnvName(name);
      return `${name}=${shellQuote(value)}`;
    });
    pre.push(`export ${assigns.join(" ")}`);
  }
  if (pre.length === 0) return body;
  const wrapped = typeof command === "string" ? `{\n${body}\n}` : body;
  return `${pre.join(" && ")} && ${wrapped}`;
}

// ---------------------------------------------------------------------------
// Host keys
// ---------------------------------------------------------------------------

/**
 * True when `presented` (the raw SSH host-key blob ssh2 hands the verifier)
 * equals the decoded `key` of one of `pinned`, byte for byte. Fails closed: an
 * empty list, an empty blob or an undecodable entry never matches.
 */
export function hostKeyMatches(presented: Uint8Array, pinned: readonly HostKey[]): boolean {
  if (presented.length === 0) return false;
  const blob = Buffer.from(presented);
  for (const entry of pinned) {
    if (typeof entry.key !== "string" || !/^[A-Za-z0-9+/]+={0,2}$/.test(entry.key)) continue;
    const decoded = Buffer.from(entry.key, "base64");
    if (decoded.length > 0 && decoded.equals(blob)) return true;
  }
  return false;
}

/** `SHA256:<base64>` fingerprint of a host-key blob, as `ssh-keygen -l` prints it. */
export function hostKeyFingerprint(presented: Uint8Array): string {
  return `SHA256:${createHash("sha256").update(presented).digest("base64").replace(/=+$/, "")}`;
}

// ---------------------------------------------------------------------------
// Connection
// ---------------------------------------------------------------------------

export interface RunOptions {
  /** Working directory on the Cube; quoted by the SDK. */
  cwd?: string;
  /** Environment variables for the command; names are validated, values quoted. */
  env?: Record<string, string>;
  /** Close the channel and reject with {@link RunTimeoutError} after this many milliseconds. */
  timeoutMs?: number;
  /** Written to the command's stdin, which is then closed. Without it stdin is closed at once. */
  stdin?: string | Uint8Array;
  /**
   * Called with each piece of stdout as it arrives, decoded as UTF-8 (a character split
   * across two pieces is held back until it is whole). `run` still returns all of stdout.
   * If it throws, the channel is closed and `run` rejects with that error.
   */
  onStdout?: (chunk: string) => void;
  /** The same for stderr. */
  onStderr?: (chunk: string) => void;
}

export interface SpawnOptions {
  /** Working directory on the Cube; quoted by the SDK. */
  cwd?: string;
  /** Environment variables for the command; names are validated, values quoted. */
  env?: Record<string, string>;
}

/** How a spawned command ended. */
export interface SpawnResult {
  /** `null` when the command was killed by a signal or the channel closed without a status. */
  exitCode: number | null;
  /** Signal name (for example `SIGTERM`) when the command was killed by one. */
  signal?: string;
}

/**
 * A command started with {@link CubeShell.spawn}. It lives as long as the SSH
 * connection: closing the connection ends the channel, and sshd does not promise
 * to stop the command. For work that must outlive the connection, use
 * {@link CubeShell.processes}.
 *
 * Read `stdout` and `stderr` (or call `resume()` on the one you do not need), as
 * with a Node child process: a stream nobody reads fills up and the command
 * stalls when it writes more.
 */
export interface SpawnedCommand {
  /** The command's stdout, as raw bytes. */
  stdout: Readable;
  /** The command's stderr, as raw bytes. */
  stderr: Readable;
  /** Write to the command's stdin. Resolves when the data is handed to SSH. */
  write(data: string | Uint8Array): Promise<void>;
  /** Send end-of-file on stdin. Idempotent. */
  closeStdin(): void;
  /**
   * Send an SSH `signal` request (default `TERM`; `SIGTERM` also works). OpenSSH
   * sshd 7.9 and later delivers it to the command's process group. Only these names
   * exist in the protocol: ABRT, ALRM, FPE, HUP, ILL, INT, QUIT, SEGV, TERM, USR1,
   * USR2, KILL, PIPE. A server that ignores signal requests ignores this too.
   *
   * Works after `closeStdin()` too, and does nothing once the command has ended.
   * (After `closeStdin()` the request is handed to the SSH library's protocol layer
   * directly, because its own `signal()` ignores a channel that has sent end-of-file;
   * a library version that lacks that layer makes this throw a {@link SshError}
   * rather than do nothing.)
   */
  kill(signal?: string): void;
  /** Resolves when the command has exited. Rejects if the channel fails. */
  wait(): Promise<SpawnResult>;
}

const SSH_SIGNALS = new Set([
  "ABRT",
  "ALRM",
  "FPE",
  "HUP",
  "ILL",
  "INT",
  "QUIT",
  "SEGV",
  "TERM",
  "USR1",
  "USR2",
  "KILL",
  "PIPE",
]);

/** `TERM`, `term` and `SIGTERM` all give `TERM`; anything that is not an SSH signal name throws a `TypeError`. */
function normalizeSignal(signal: string): string {
  const name = signal.toUpperCase().replace(/^SIG/, "");
  if (!SSH_SIGNALS.has(name)) {
    throw new TypeError(
      `Unknown signal ${JSON.stringify(signal)}. SSH can send ${[...SSH_SIGNALS].join(", ")}.`,
    );
  }
  return name;
}

// ssh2's `Channel.signal()` does nothing once the channel's writable side has ended, which
// is what `closeStdin()` does, even though the SSH protocol allows a signal request until
// the channel is closed. So after `closeStdin()` the request goes straight to ssh2's
// protocol layer, the one `signal()` itself calls. That layer is not public API: if a
// future ssh2 does not have it, this throws instead of silently doing nothing.
function sendChannelSignal(stream: ClientChannel, name: string, stdinClosed: boolean): void {
  if (!stdinClosed) {
    stream.signal(name);
    return;
  }
  const inner = stream as unknown as {
    outgoing?: { id?: unknown; state?: unknown };
    _client?: { _protocol?: { signal?: unknown } };
  };
  const state = inner.outgoing?.state;
  if (state === "closing" || state === "closed") return; // the command is over: nothing to signal
  const id = inner.outgoing?.id;
  const protocol = inner._client?._protocol as
    | { signal(id: number, name: string): void }
    | undefined;
  if (state === "eof" && typeof id === "number" && typeof protocol?.signal === "function") {
    protocol.signal(id, name);
    return;
  }
  throw new SshError(
    "Cannot send a signal after closeStdin() with this version of the SSH library. Send the signal before closing stdin.",
  );
}

export interface RunResult {
  stdout: string;
  stderr: string;
  /** `null` when the command was killed by a signal or the channel closed without a status. */
  exitCode: number | null;
  /** Signal name (for example `SIGTERM`) when the command was killed by one. */
  signal?: string;
}

export interface ConnectSshOptions {
  host: string;
  port?: number;
  username: string;
  /** OpenSSH or PEM private key. Used for this connection only; the SDK never stores or logs it. */
  privateKey: string | Uint8Array;
  passphrase?: string;
  /** Host keys the server must present one of. An empty list refuses the connection. */
  hostKeys: readonly HostKey[];
  /** Handshake timeout in milliseconds. Default 20000. */
  readyTimeoutMs?: number;
}

export interface ConnectCubeOptions {
  /** OpenSSH or PEM private key whose public half is in the Cube's `authorized_keys`. */
  privateKey: string | Uint8Array;
  /** For an encrypted `privateKey`. */
  passphrase?: string;
  /** Handshake timeout in milliseconds. Default 20000. */
  readyTimeoutMs?: number;
  /** Pin these keys instead of the ones `cubes.ssh()` returns, for callers that keep their own. */
  hostKeys?: readonly HostKey[];
}

/** The slice of `KrovaClient` that `connectCube` uses. */
export interface CubeSshSource {
  cubes: { ssh(spaceId: string, cubeId: string): Promise<CubeSshInfo> };
}

function redact(message: string, secrets: readonly (string | undefined)[]): string {
  let out = message;
  for (const secret of secrets) {
    if (secret) out = out.split(secret).join("[redacted]");
  }
  return out;
}

function toBuffer(data: string | Uint8Array): Buffer {
  return typeof data === "string" ? Buffer.from(data, "utf8") : Buffer.from(data);
}

type ExecOptions = Pick<RunOptions, "timeoutMs" | "stdin" | "onStdout" | "onStderr">;

interface RawResult {
  stdout: Buffer;
  stderr: Buffer;
  exitCode: number | null;
  signal?: string;
}

/** Runs one built command line and returns its output as raw bytes. @internal */
type ExecFn = (line: string, options: ExecOptions) => Promise<RawResult>;

/** An open SSH connection to one Cube. */
export class CubeShell {
  /** Address the connection went to. */
  readonly host: string;
  readonly port: number;
  readonly user: string;
  readonly files: CubeFiles;
  /** Processes that keep running after this connection closes, with logs you can read from an offset. */
  readonly processes: CubeProcesses;

  readonly #client: SshClient;
  #closed = false;

  /** @internal Use {@link connectCube} or {@link connectSsh}. */
  constructor(client: SshClient, host: string, port: number, user: string) {
    this.#client = client;
    this.host = host;
    this.port = port;
    this.user = user;
    // After the handshake a dropped connection must not crash the process.
    client.on("error", () => {});
    client.on("close", () => {
      this.#closed = true;
    });
    this.files = new CubeFiles(() => this.#sftp());
    this.processes = new CubeProcesses((line, options) => {
      try {
        this.#assertOpen();
      } catch (err) {
        return Promise.reject(err);
      }
      return this.#exec(line, options);
    });
  }

  #assertOpen(): void {
    if (this.#closed) throw new SshError("The SSH connection is closed.");
  }

  #sftpPromise: Promise<SFTPWrapper> | undefined;

  #sftp(): Promise<SFTPWrapper> {
    this.#assertOpen();
    this.#sftpPromise ??= new Promise<SFTPWrapper>((resolve, reject) => {
      this.#client.sftp((err, sftp) => {
        if (err) {
          this.#sftpPromise = undefined;
          reject(new SshError(`Could not open SFTP: ${err.message}`));
          return;
        }
        sftp.on("close", () => {
          this.#sftpPromise = undefined;
        });
        resolve(sftp);
      });
    });
    return this.#sftpPromise;
  }

  /** Run a command. A string runs as written by the remote shell; a string array is quoted argument by argument. */
  run(command: string | readonly string[], options: RunOptions = {}): Promise<RunResult> {
    const { timeoutMs } = options;
    if (timeoutMs !== undefined && !(timeoutMs > 0)) {
      return Promise.reject(new TypeError("timeoutMs must be a positive number."));
    }
    let line: string;
    try {
      this.#assertOpen();
      line = buildCommand(command, { cwd: options.cwd, env: options.env });
    } catch (err) {
      return Promise.reject(err);
    }
    return this.#exec(line, options).then((raw) => {
      const result: RunResult = {
        stdout: raw.stdout.toString("utf8"),
        stderr: raw.stderr.toString("utf8"),
        exitCode: raw.exitCode,
      };
      if (raw.signal !== undefined) result.signal = raw.signal;
      return result;
    });
  }

  /** Run one already-built command line and collect its output as raw bytes. */
  #exec(line: string, options: ExecOptions): Promise<RawResult> {
    const { timeoutMs } = options;
    return new Promise<RawResult>((resolve, reject) => {
      this.#client.exec(line, (err, stream) => {
        if (err) {
          reject(new SshError(`Could not start the command: ${err.message}`));
          return;
        }
        const out: Buffer[] = [];
        const errOut: Buffer[] = [];
        let timedOut = false;
        let callbackFailed = false;
        let timer: NodeJS.Timeout | undefined;
        if (timeoutMs !== undefined) {
          timer = setTimeout(() => {
            timedOut = true;
            // Reject now: a server that ignores the channel close must not leave this pending.
            reject(new RunTimeoutError(timeoutMs as number));
            stream.close();
            stream.destroy();
          }, timeoutMs);
        }
        // One decoder per stream, so a character cut by a chunk boundary is delivered whole.
        const decoders = {
          out: options.onStdout ? new StringDecoder("utf8") : undefined,
          err: options.onStderr ? new StringDecoder("utf8") : undefined,
        };
        const deliver = (
          callback: ((chunk: string) => void) | undefined,
          decoder: StringDecoder | undefined,
          chunk: Buffer | undefined,
        ) => {
          if (!callback || !decoder || callbackFailed || timedOut) return;
          const text = chunk === undefined ? decoder.end() : decoder.write(chunk);
          if (text === "") return;
          try {
            callback(text);
          } catch (e) {
            callbackFailed = true;
            if (timer) clearTimeout(timer);
            reject(e);
            stream.close();
            stream.destroy();
          }
        };
        stream.on("data", (chunk: Buffer) => {
          out.push(chunk);
          deliver(options.onStdout, decoders.out, chunk);
        });
        stream.stderr.on("data", (chunk: Buffer) => {
          errOut.push(chunk);
          deliver(options.onStderr, decoders.err, chunk);
        });
        stream.on("error", (e: Error) => {
          if (timedOut || callbackFailed) return;
          if (timer) clearTimeout(timer);
          reject(new SshError(`The command channel failed: ${e.message}`));
        });
        stream.on("close", (code?: number | null, signal?: string | null) => {
          if (timer) clearTimeout(timer);
          if (timedOut || callbackFailed) return;
          deliver(options.onStdout, decoders.out, undefined);
          deliver(options.onStderr, decoders.err, undefined);
          if (callbackFailed) return;
          const result: RawResult = {
            stdout: Buffer.concat(out),
            stderr: Buffer.concat(errOut),
            exitCode: typeof code === "number" ? code : null,
          };
          if (typeof signal === "string" && signal !== "") result.signal = signal;
          resolve(result);
        });
        if (options.stdin !== undefined) stream.end(toBuffer(options.stdin));
        else stream.end();
      });
    });
  }

  /**
   * Start a command and hand back its streams while it runs. `command` is quoted
   * and `cwd` and `env` are applied exactly as for {@link CubeShell.run}. The
   * promise resolves once the command has started; use `wait()` for its end.
   * The command lives as long as this connection.
   */
  spawn(command: string | readonly string[], options: SpawnOptions = {}): Promise<SpawnedCommand> {
    let line: string;
    try {
      this.#assertOpen();
      line = buildCommand(command, { cwd: options.cwd, env: options.env });
    } catch (err) {
      return Promise.reject(err);
    }
    return new Promise<SpawnedCommand>((resolve, reject) => {
      this.#client.exec(line, (err, stream) => {
        if (err) {
          reject(new SshError(`Could not start the command: ${err.message}`));
          return;
        }
        const stdout = new PassThrough();
        const stderr = new PassThrough();
        stream.pipe(stdout);
        stream.stderr.pipe(stderr);
        let stdinClosed = false;
        const done = new Promise<SpawnResult>((resolveDone, rejectDone) => {
          stream.on("error", (e: Error) => {
            stdout.end();
            stderr.end();
            rejectDone(new SshError(`The command channel failed: ${e.message}`));
          });
          stream.on("close", (code?: number | null, signal?: string | null) => {
            // ⛔ Do not end `stdout` and `stderr` here. The channel closes as soon as stdout ends,
            // while stderr data may still be waiting to be piped; the pipes end each stream once
            // everything is through. Only an error ends them by hand (above).
            const result: SpawnResult = { exitCode: typeof code === "number" ? code : null };
            if (typeof signal === "string" && signal !== "") result.signal = signal;
            resolveDone(result);
          });
        });
        // A caller that only reads the streams never awaits `wait()`; that is not an unhandled rejection.
        done.catch(() => {});
        resolve({
          stdout,
          stderr,
          write: (data) =>
            new Promise<void>((resolveWrite, rejectWrite) => {
              if (stdinClosed) {
                rejectWrite(new SshError("stdin is closed."));
                return;
              }
              stream.write(toBuffer(data), (e?: Error | null) =>
                e
                  ? rejectWrite(new SshError(`Could not write to stdin: ${e.message}`))
                  : resolveWrite(),
              );
            }),
          closeStdin: () => {
            if (stdinClosed) return;
            stdinClosed = true;
            stream.end();
          },
          kill: (signal = "TERM") => {
            sendChannelSignal(stream, normalizeSignal(signal), stdinClosed);
          },
          wait: () => done,
        });
      });
    });
  }

  /** Close the connection. Safe to call twice. */
  close(): Promise<void> {
    if (this.#closed) return Promise.resolve();
    return new Promise<void>((resolve) => {
      this.#client.once("close", () => resolve());
      this.#client.end();
    });
  }
}

/** File transfer over the connection's SFTP subsystem. Remote paths are literal: `~` and `$VAR` are not expanded. */
export class CubeFiles {
  readonly #sftp: () => Promise<SFTPWrapper>;

  /** @internal */
  constructor(sftp: () => Promise<SFTPWrapper>) {
    this.#sftp = sftp;
  }

  /** Create or overwrite `remotePath` with `data` (strings are UTF-8). */
  async write(remotePath: string, data: string | Uint8Array): Promise<void> {
    const sftp = await this.#sftp();
    await new Promise<void>((resolve, reject) => {
      const ws = sftp.createWriteStream(remotePath);
      ws.once("error", reject);
      ws.once("close", () => resolve());
      ws.end(toBuffer(data));
    });
  }

  /** Read the whole of `remotePath` into memory. */
  async read(remotePath: string): Promise<Uint8Array> {
    const sftp = await this.#sftp();
    return new Promise<Uint8Array>((resolve, reject) => {
      const chunks: Buffer[] = [];
      const rs = sftp.createReadStream(remotePath);
      rs.on("data", (chunk: Buffer) => chunks.push(chunk));
      rs.once("error", reject);
      rs.once("close", () => resolve(new Uint8Array(Buffer.concat(chunks))));
    });
  }

  /** Copy a local file to `remotePath`. */
  async upload(localPath: string, remotePath: string): Promise<void> {
    const sftp = await this.#sftp();
    await new Promise<void>((resolve, reject) => {
      sftp.fastPut(localPath, remotePath, (err) => (err ? reject(err) : resolve()));
    });
  }

  /** Copy `remotePath` to a local file. */
  async download(remotePath: string, localPath: string): Promise<void> {
    const sftp = await this.#sftp();
    await new Promise<void>((resolve, reject) => {
      sftp.fastGet(remotePath, localPath, (err) => (err ? reject(err) : resolve()));
    });
  }
}

// ---------------------------------------------------------------------------
// Background processes
// ---------------------------------------------------------------------------

// The format `start()` generates: `p` and 12 hex digits. Nothing else is accepted, so an id can
// never be a path, an option or shell syntax.
const PROCESS_ID = /^p[0-9a-f]{12}$/;

/** Throws a `TypeError` unless `id` is a process id: `p` followed by 12 lowercase hex digits, as `processes.start()` returns. */
export function assertProcessId(id: string): void {
  if (typeof id !== "string" || !PROCESS_ID.test(id)) {
    throw new TypeError(
      `Invalid process id: ${JSON.stringify(id)}. An id is "p" followed by 12 lowercase hex digits, as processes.start() returns.`,
    );
  }
}

function assertProcessName(name: string): void {
  if (typeof name !== "string" || name.length > 200 || /\p{Cc}/u.test(name)) {
    throw new TypeError("A process name is at most 200 characters with no control characters.");
  }
}

// Checks `onExit` before anything is sent. Returns the URL as the platform's URL parser writes it
// (so odd spellings are normalized) and the secret.
function parseExitHook(hook: ProcessExitHook): { url: string; secret: string | undefined } {
  const bad = (why: string): never => {
    throw new TypeError(`Invalid onExit: ${why}`);
  };
  if (typeof hook !== "object" || hook === null) bad("it must be { url, secret? }.");
  const { url, secret } = hook;
  // No space, control character or DEL anywhere, so the URL is one clean argument for curl and friends.
  const unclean = (s: string) => [...s].some((c) => c.charCodeAt(0) <= 0x20 || c === "\x7f");
  if (typeof url !== "string" || url === "" || url.length > 2048 || unclean(url)) {
    bad("url must be a URL of at most 2048 characters with no spaces or control characters.");
  }
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return bad("url is not a valid URL.");
  }
  if (parsed.username !== "" || parsed.password !== "") bad("url must not contain credentials.");
  const local = parsed.hostname === "localhost" || parsed.hostname === "127.0.0.1";
  if (parsed.protocol !== "https:" && !(parsed.protocol === "http:" && local)) {
    bad("url must be https:// (http:// is accepted only for localhost and 127.0.0.1).");
  }
  if (secret !== undefined) {
    if (
      typeof secret !== "string" ||
      secret === "" ||
      secret.length > 1024 ||
      secret.includes("\0")
    ) {
      bad("secret must be a non-empty string of at most 1024 characters with no NUL.");
    }
  }
  return { url: parsed.href, secret };
}

interface PortWait {
  port: number;
  host: string;
  timeoutMs: number;
  /** Local addresses that count, as /proc/net/tcp and tcp6 print them (hex), or `*` for any. */
  addresses: string[];
}

const PORT_POLL_MS = 250;
const DEFAULT_PORT_WAIT_MS = 60_000;
const IPV4 = /^(?:(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)\.){3}(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)$/;

// The address of a listening socket as /proc/net/tcp prints it: the 32-bit word in host (little-endian) order.
function ipv4Hex(host: string): string {
  return host
    .split(".")
    .reverse()
    .map((octet) => Number(octet).toString(16).toUpperCase().padStart(2, "0"))
    .join("");
}

function parsePortWait(port: number, options: WaitForPortOptions): PortWait {
  if (typeof port !== "number" || !Number.isInteger(port) || port < 1 || port > 65535) {
    throw new TypeError(
      `Invalid port ${JSON.stringify(port)}: use a whole number from 1 to 65535.`,
    );
  }
  const host = options.host ?? "127.0.0.1";
  const timeoutMs = options.timeoutMs ?? DEFAULT_PORT_WAIT_MS;
  if (typeof timeoutMs !== "number" || !Number.isFinite(timeoutMs) || timeoutMs <= 0) {
    throw new TypeError("timeoutMs must be a positive number.");
  }
  const wild4 = "00000000";
  const wild6 = "00000000000000000000000000000000";
  let addresses: string[];
  if (host === "0.0.0.0" || host === "::") {
    addresses = ["*"];
  } else if (host === "localhost") {
    const lo = ipv4Hex("127.0.0.1");
    addresses = [
      lo,
      wild4,
      `0000000000000000FFFF0000${lo}`,
      "00000000000000000000000001000000",
      wild6,
    ];
  } else if (host === "::1") {
    addresses = ["00000000000000000000000001000000", wild6];
  } else if (typeof host === "string" && IPV4.test(host)) {
    const hex = ipv4Hex(host);
    addresses = [hex, wild4, `0000000000000000FFFF0000${hex}`, wild6];
  } else {
    throw new TypeError(
      `Invalid host ${JSON.stringify(host)}: use an IPv4 address, "localhost", "::1", "0.0.0.0" or "::".`,
    );
  }
  return { port, host, timeoutMs, addresses };
}

// `kill -s NAME` on the Cube: any signal the Cube's kill knows, by name. Never a number, never an option.
function remoteSignalName(signal: string): string {
  const name = typeof signal === "string" ? signal.toUpperCase().replace(/^SIG/, "") : "";
  if (!/^[A-Z][A-Z0-9]{1,9}$/.test(name)) {
    throw new TypeError(
      `Invalid signal ${JSON.stringify(signal)}. Use a name such as TERM, KILL or HUP.`,
    );
  }
  return name;
}

// Tag for the remote shell scripts below: the text is taken raw, so a backslash reaches the Cube as
// written and needs no doubling, and `@{` stands for `${` (a template literal would read `${` as its own).
// A script written with this tag takes no interpolations.
function sh(strings: TemplateStringsArray): string {
  return (strings.raw[0] ?? "").replaceAll("@{", "${");
}

// Where each process keeps its files, and the shell functions every remote script shares.
// The scripts below take every value from their argument list ($1, $2, ...) and never
// splice one in, so the SDK quotes each argument once, with shellQuote, and a name or a
// command line cannot become code. They use POSIX sh only, so dash, bash and busybox run them.
//
// ⛔ `alive` also checks the process's command line for its own directory, so a pid that
// the kernel handed to something else after a Cube restart does not read as "running".
const LIB = sh`
[ -n "$HOME" ] || { echo "HOME is not set on this Cube." >&2; exit 2; }
root="$HOME/.krova/proc"
[ ! -L "$root" ] || { echo "$root is a symbolic link; refusing to use it." >&2; exit 2; }
alive() {
  kill -0 "$1" 2>/dev/null || return 1
  [ -r "/proc/$1/cmdline" ] || return 0
  grep -qaF -- "/.krova/proc/$2" "/proc/$1/cmdline"
}
procdir() {
  d="$root/$1"
  [ ! -L "$d" ] || { echo "$d is a symbolic link; refusing to use it." >&2; exit 2; }
}
starting() {
  m=$(stat -c %Y "$1" 2>/dev/null) || return 1
  now=$(date +%s 2>/dev/null) || return 1
  case "$m$now" in ''|*[!0-9]*) return 1;; esac
  [ $((now - m)) -lt 60 ]
}
show() {
  procdir "$1"
  pid=$(cat "$d/pid" 2>/dev/null)
  case "$pid" in ''|*[!0-9]*) pid="";; esac
  code=""
  at="$d/pid"
  if [ -f "$d/exit" ]; then state=done; code=$(cat "$d/exit" 2>/dev/null)
  elif [ -n "$pid" ] && alive "$pid" "$1"; then state=running
  elif [ ! -e "$d/pid" ] && starting "$d"; then state=starting; at="$d"
  else state=gone
  fi
  # The exit webhook's state, from hook.log: "1|attempts|last status or none|delivered", or "0|0|none|0" without one.
  hk="0|0|none|0"
  if [ -f "$d/hook.log" ]; then
    hn=0; hst=none; hok=0
    while IFS= read -r hl; do
      case "$hl" in
        attempt=*)
          hn=$((hn + 1))
          hs=@{hl#*status=}
          hs=@{hs%% *}
          hst=$hs
          case "$hs" in 2??) hok=1;; esac;;
      esac
    done < "$d/hook.log"
    hk="1|$hn|$hst|$hok"
  fi
  printf '%s|%s|%s|%s|%s|%s|%s\n' "$1" "$pid" "$state" "$code" "$(stat -c %Y "$at" 2>/dev/null)" "$hk" "$(cat "$d/name" 2>/dev/null)"
}
`;

// Exit codes the scripts use to say what happened. 6 and 7 become typed errors.
const EXIT_NOT_FOUND = 6;
const EXIT_RUNNING = 7;

// $1 id, $2 name, $3 the command line (already built and quoted by buildCommand).
// The wrapper is the session and process-group leader (setsid), writes its own pid, runs the
// command with `sh -c`, and records the exit status. A TERM sent to the group reaches the
// command, and the wrapper survives it long enough to write the status. HUP, INT and QUIT are
// ignored: nohup ignores HUP, and a background job of a non-interactive shell ignores INT and
// QUIT, which the command inherits. Use TERM or KILL to stop one. The layout (the out, err,
// pid, exit and name files in a 0700 directory, the start time being the pid file's
// modification time) is shared with the Python SDK, so either one can read what the other started.
//
// The script's own files are private (umask 077), but the command must not inherit that: the
// caller's umask is saved first and put back in the wrapper just before the command runs.
//
// The exit webhook ($4 the URL, $5 the delivery script, the secret on stdin) is optional. With a
// URL, the script is saved as `hook.sh`, `hook.log` is created empty (its presence says "this process
// has a hook"), and the secret is read from stdin into `hook` (0600), so it is never on a command line.
// After the wrapper has written `exit`, it runs `hook.sh`, which sends the POST and logs each attempt.
const START = sh`
command -v setsid >/dev/null 2>&1 || { echo "setsid is not installed on this Cube, so a process cannot outlive the SSH connection." >&2; exit 3; }
old=$(umask)
umask 077
mkdir -p "$root" || exit 1
d="$root/$1"
mkdir -m 700 "$d" 2>/dev/null || { echo "A process with this id already exists." >&2; exit 4; }
printf '%s' "$2" > "$d/name"
: > "$d/out"
: > "$d/err"
if [ -n "$4" ]; then
  printf '%s' "$5" > "$d/hook.sh"
  : > "$d/hook.log"
  cat > "$d/hook"
  [ -s "$d/hook" ] || rm -f "$d/hook"
fi
setsid nohup sh -c '
trap : TERM INT
echo $$ > "$0/pid.tmp" && mv "$0/pid.tmp" "$0/pid"
umask "$2" 2>/dev/null
sh -c "$1"
code=$?
echo $code > "$0/exit.tmp" && mv "$0/exit.tmp" "$0/exit"
if [ -f "$0/hook.sh" ]; then sh "$0/hook.sh" "$0" "$3" < /dev/null > /dev/null 2>&1; fi
exit $code
' "$d" "$3" "$old" "$4" > "$d/out" 2> "$d/err" < /dev/null &
n=0
while [ ! -s "$d/pid" ] && [ "$n" -lt 100 ]; do
  sleep 0.1 2>/dev/null || sleep 1
  n=$((n + 1))
done
[ -s "$d/pid" ] || { echo "The process did not start." >&2; rm -rf -- "$d"; exit 5; }
cat "$d/pid"
`;

const LIST = `
[ -d "$root" ] || exit 0
for p in "$root"/*; do
  [ -d "$p" ] && [ ! -L "$p" ] && show "$(basename "$p")"
done
exit 0
`;

// $1 id
const STATUS = `
procdir "$1"
[ -d "$d" ] || exit ${EXIT_NOT_FOUND}
show "$1"
`;

// $1 id, $2 "out" or "err", $3 first byte to read (1-based), $4 most bytes to read.
// The state line comes first, so a process that reads as ended has all its output in what follows.
const LOGS = `
procdir "$1"
[ -d "$d" ] || exit ${EXIT_NOT_FOUND}
show "$1"
tail -c +"$3" "$d/$2" 2>/dev/null | head -c "$4"
exit 0
`;

// $1 id, $2 signal name. Prints "sent" or "ended".
const KILL = `
procdir "$1"
[ -d "$d" ] || exit ${EXIT_NOT_FOUND}
if [ -f "$d/exit" ]; then echo ended; exit 0; fi
pid=$(cat "$d/pid" 2>/dev/null)
case "$pid" in ''|*[!0-9]*) echo ended; exit 0;; esac
alive "$pid" "$1" || { echo ended; exit 0; }
kill -s "$2" -- "-$pid" 2>/dev/null || kill -s "$2" "$pid" 2>/dev/null || { echo ended; exit 0; }
echo sent
`;

// $1 id
const REMOVE = `
procdir "$1"
[ -d "$d" ] || exit ${EXIT_NOT_FOUND}
pid=$(cat "$d/pid" 2>/dev/null)
if [ -f "$d/exit" ]; then
  # The wrapper stays alive while it delivers the exit webhook, and its files must stay until it is done.
  if [ -f "$d/hook.sh" ]; then
    case "$pid" in ''|*[!0-9]*) ;; *) alive "$pid" "$1" && exit ${EXIT_RUNNING};; esac
  fi
else
  case "$pid" in
    ''|*[!0-9]*) [ ! -e "$d/pid" ] && starting "$d" && exit ${EXIT_RUNNING};;
    *) alive "$pid" "$1" && exit ${EXIT_RUNNING};;
  esac
fi
rm -rf -- "$d"
`;

// The exit webhook, run by the wrapper after it has written `exit`: `sh hook.sh <process dir> <url>`.
// It builds the `process.exited` JSON, signs it when `hook` (the secret) exists, and POSTs it with
// curl, else wget, else python3, up to 3 times (1 s, then 5 s apart), 10 s each, never following a
// redirect. Every attempt is one line in hook.log, `attempt=N tool=T status=S at=TIME` (S is the HTTP
// status, or `none`), and the last line is `result=delivered` or `result=gave-up`.
//
// ⛔ The signature is the one Krova's own webhooks carry, so `@krovacloud/webhook` verifies it:
// `X-Krova-Signature: t=<unix seconds>,v1=<hex>`, where v1 = HMAC_SHA256(secret, "<t>.<raw body>").
// The HMAC is computed here in plain sh from sha256 (sha256sum, else openssl, else python3), od and
// printf, because every ready-made HMAC tool takes the key on its command line and the secret must
// never be visible in `ps`. The secret is read from the `hook` file, never from an argument, and the
// file is deleted when delivery is over.
const HOOK_SH = sh`
set -f
d="$1"
url="$2"
umask 077
log="$d/hook.log"
body="$d/hook.body"
signed="$d/hook.signed"
trap 'rm -f "$body" "$signed" "$d/hook"' EXIT

now() { date -u +%Y-%m-%dT%H:%M:%SZ; }
iso() { date -u -d "@$1" +%Y-%m-%dT%H:%M:%SZ 2>/dev/null; }
esc() { printf '%s' "$1" | sed -e 's/\\/\\\\/g' -e 's/"/\\"/g'; }

case "$url" in
  https://*) ;;
  http://localhost|http://localhost[:/]*|http://127.0.0.1|http://127.0.0.1[:/]*) ;;
  *) echo "result=gave-up reason=url-not-allowed" >> "$log"; exit 0;;
esac

sha256hex() {
  if command -v sha256sum >/dev/null 2>&1; then sha256sum
  elif command -v openssl >/dev/null 2>&1; then openssl dgst -sha256 -r
  elif command -v python3 >/dev/null 2>&1; then python3 -c 'import hashlib,sys;print(hashlib.sha256(sys.stdin.buffer.read()).hexdigest())'
  else return 1
  fi | { read -r h _; echo "$h"; }
}
unhex() {
  s="$1"
  while [ -n "$s" ]; do
    r=@{s#??}
    b=@{s%"$r"}
    printf "\\$(printf %03o $((0x$b)))"
    s=$r
  done
}
keyhex() {
  if [ "$(stat -c %s "$d/hook")" -gt 64 ]; then
    h=$(sha256hex < "$d/hook") || return 1
    s=$h; out=""
    while [ -n "$s" ]; do r=@{s#??}; out="$out @{s%"$r"}"; s=$r; done
    printf '%s' "$out"
  else
    od -An -v -tx1 < "$d/hook"
  fi
}
pad() {
  n=0
  for b in $kh; do
    printf "\\$(printf %03o $((0x$b ^ $1)))"
    n=$((n + 1))
  done
  while [ "$n" -lt 64 ]; do
    printf "\\$(printf %03o $1)"
    n=$((n + 1))
  done
}
hmac() {
  inner=$({ pad 54; cat "$1"; } | sha256hex) || return 1
  { pad 92; unhex "$inner"; } | sha256hex
}

pid_=@{d##*/}
code=$(cat "$d/exit" 2>/dev/null)
sig=null
case "$code" in
  ''|*[!0-9]*) code=null;;
  *)
    if [ "$code" -gt 128 ]; then
      s=$(kill -l $((code - 128)) 2>/dev/null)
      s=@{s#SIG}
      case "$s" in ''|*[!A-Z0-9]*) ;; *) sig="\"$s\"";; esac
    fi;;
esac
started=$(iso "$(stat -c %Y "$d/pid" 2>/dev/null)")
if [ -n "$started" ]; then started="\"$started\""; else started=null; fi
exited=$(iso "$(stat -c %Y "$d/exit" 2>/dev/null)")
[ -n "$exited" ] || exited=$(now)
host=$(hostname 2>/dev/null || cat /etc/hostname 2>/dev/null)
name=$(cat "$d/name" 2>/dev/null)
printf '{"type":"process.exited","processId":"%s","name":"%s","exitCode":%s,"signal":%s,"startedAt":%s,"exitedAt":"%s","cubeHostname":"%s"}' "$pid_" "$(esc "$name")" "$code" "$sig" "$started" "$exited" "$(esc "$host")" > "$body"

sigheader=""
if [ -s "$d/hook" ]; then
  ts=$(date +%s)
  { printf '%s.' "$ts"; cat "$body"; } > "$signed"
  kh=$(keyhex) || kh=""
  mac=""
  [ -n "$kh" ] && mac=$(hmac "$signed")
  case "$mac" in
    *[!0-9a-f]*|'') echo "result=gave-up reason=cannot-sign" >> "$log"; exit 0;;
  esac
  [ "@{#mac}" -eq 64 ] || { echo "result=gave-up reason=cannot-sign" >> "$log"; exit 0; }
  sigheader="t=$ts,v1=$mac"
fi

delivery="dlv_$pid_"
tool=""
if command -v curl >/dev/null 2>&1; then tool=curl
elif command -v wget >/dev/null 2>&1 && case "$(wget --help 2>&1)" in *max-redirect*) true;; *) false;; esac; then tool=wget
elif command -v python3 >/dev/null 2>&1; then tool=python3
fi
if [ -z "$tool" ]; then echo "result=gave-up reason=no-http-tool" >> "$log"; exit 0; fi

n=0
for pause in 0 1 5; do
  [ "$pause" -gt 0 ] && sleep "$pause"
  n=$((n + 1))
  s=""
  case "$tool" in
    curl)
      set -- -H "Content-Type: application/json" -H "X-Krova-Event: process.exited" -H "X-Krova-Delivery: $delivery" -H "User-Agent: krova-process-hook/1"
      [ -n "$sigheader" ] && set -- "$@" -H "X-Krova-Signature: $sigheader"
      s=$(curl -sS -o /dev/null -w "%{http_code}" --max-time 10 --max-redirs 0 --proto "=http,https" --data-binary "@$body" "$@" "$url" 2>/dev/null);;
    wget)
      set -- --header="Content-Type: application/json" --header="X-Krova-Event: process.exited" --header="X-Krova-Delivery: $delivery" --header="User-Agent: krova-process-hook/1"
      [ -n "$sigheader" ] && set -- "$@" --header="X-Krova-Signature: $sigheader"
      out=$(wget -nv -S -O /dev/null --timeout=10 --tries=1 --max-redirect=0 --post-file="$body" "$@" "$url" 2>&1)
      prev=""
      for w in $out; do
        case "$prev" in HTTP/*) s=$w;; esac
        prev=$w
      done;;
    python3)
      s=$(python3 -c '
import sys, urllib.request, urllib.error
class NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, *a, **k):
        return None
url, body, delivery, sig = sys.argv[1:5]
req = urllib.request.Request(url, data=open(body, "rb").read(), method="POST")
req.add_header("Content-Type", "application/json")
req.add_header("X-Krova-Event", "process.exited")
req.add_header("X-Krova-Delivery", delivery)
req.add_header("User-Agent", "krova-process-hook/1")
if sig:
    req.add_header("X-Krova-Signature", sig)
try:
    print(urllib.request.build_opener(NoRedirect).open(req, timeout=10).status)
except urllib.error.HTTPError as e:
    print(e.code)
except Exception:
    print("none")
' "$url" "$body" "$delivery" "$sigheader" 2>/dev/null);;
  esac
  case "$s" in [1-5][0-9][0-9]) ;; *) s=none;; esac
  echo "attempt=$n tool=$tool status=$s at=$(now)" >> "$log"
  case "$s" in 2??) echo "result=delivered" >> "$log"; exit 0;; esac
done
echo "result=gave-up" >> "$log"
`;

// Waits for a LISTEN socket on a TCP port, in one remote command (no SSH round trip per poll).
// $1 the port as 4 upper-case hex digits, $2 the local addresses that count (hex, as /proc/net/tcp and
// tcp6 print them, or `*` for any), $3 how many 250 ms polls to make, $4 optional process id to watch.
// It reads /proc/net/tcp and /proc/net/tcp6 for state 0A (LISTEN), so it needs no extra package.
// Exit 0: listening. 10: gave up. 11: the process ended first (prints its exit code, then up to the
// last 4096 bytes of its stderr). The port is checked before the process, so a launcher that exits
// while the server it started keeps the port still counts as success.
const WAIT_PORT = sh`
check() {
  for f in /proc/net/tcp /proc/net/tcp6; do
    [ -r "$f" ] || continue
    while read -r sl local rem st rest; do
      [ "$st" = "0A" ] || continue
      case "$local" in *:"$1") ;; *) continue;; esac
      a=@{local%:*}
      for want in $2; do
        if [ "$want" = "*" ] || [ "$a" = "$want" ]; then return 0; fi
      done
    done < "$f"
  done
  return 1
}
n=0
while :; do
  if check "$1" "$2"; then exit 0; fi
  if [ -n "$4" ]; then
    pd="$root/$4"
    gone=0
    ecode=""
    if [ -f "$pd/exit" ]; then
      gone=1
      ecode=$(cat "$pd/exit" 2>/dev/null)
    else
      ppid=$(cat "$pd/pid" 2>/dev/null)
      case "$ppid" in ''|*[!0-9]*) ;; *) alive "$ppid" "$4" || gone=1;; esac
    fi
    if [ "$gone" = 1 ]; then
      printf '%s\n' "$ecode"
      tail -c 4096 "$pd/err" 2>/dev/null
      exit 11
    fi
  fi
  [ "$n" -ge "$3" ] && exit 10
  n=$((n + 1))
  sleep 0.25 2>/dev/null || sleep 1
done
`;

const EXIT_PORT_TIMEOUT = 10;
const EXIT_PORT_PROCESS_ENDED = 11;

const SCRIPT_TIMEOUT_MS = 30_000;
// A `wait` poll near its deadline still gets this long, so a short timeout cannot fail a poll
// that is merely slow; `wait` can run over by up to this much, never by the script timeout.
const MIN_POLL_TIMEOUT_MS = 1_000;
const POLL_INTERVAL_MS = 250;
const DEFAULT_LOG_LIMIT_BYTES = 1_048_576;
const MIN_LOG_LIMIT_BYTES = 4; // the longest UTF-8 character, so a read always makes progress

/** What `processes.start()` returns. */
export interface StartedProcess {
  /** Generated by the SDK: `p` and 12 lowercase hex digits. Pass it to every other `processes` method. */
  id: string;
  /** The pid of the process's wrapper, which leads its own process group on the Cube. */
  pid: number;
}

export interface StartProcessOptions {
  /** A label shown by `list()`: at most 200 characters, no control characters. Default none. */
  name?: string;
  /** Working directory on the Cube; quoted by the SDK. */
  cwd?: string;
  /** Environment variables for the command; names are validated, values quoted. */
  env?: Record<string, string>;
  /**
   * When the process ends (it exits, or a signal such as `TERM` stops it), the Cube POSTs a
   * {@link ProcessExitedEvent} to `onExit.url`. `KILL` of the whole group also kills the wrapper
   * that sends it, so no webhook comes after a `KILL`. See {@link ProcessExitHook}.
   */
  onExit?: ProcessExitHook;
  /**
   * Return from `start` only once something listens on this port inside the Cube. Rejects with
   * {@link PortWaitTimeoutError} if the timeout passes or the process exits first; the process is
   * not killed (the error carries its `processId`). See {@link StartPortWait}.
   */
  waitForPort?: StartPortWait;
}

/** Where, and how signed, to send the `process.exited` webhook. */
export interface ProcessExitHook {
  /**
   * `https://` only; `http://` is accepted for `localhost` and `127.0.0.1` (for tests). No
   * credentials in the URL. Never follows a redirect: a 3xx counts as a failed attempt.
   */
  url: string;
  /**
   * When given, the request is signed exactly as Krova's own webhooks are, so the receiver checks
   * it with `@krovacloud/webhook`: header `X-Krova-Signature: t=<unix seconds>,v1=<hex>`, with
   * v1 = HMAC-SHA256(secret, "<t>.<raw body>"). It is sent to the Cube over the SSH channel's
   * standard input, kept in a 0600 file in the 0700 process directory until delivery is over, and
   * never put on a command line. Without it the request is not signed.
   */
  secret?: string;
}

/** The JSON body of the `process.exited` webhook. The headers are `X-Krova-Event: process.exited`, `X-Krova-Delivery: dlv_<processId>`, and (with a secret) `X-Krova-Signature`. */
export interface ProcessExitedEvent {
  type: "process.exited";
  processId: string;
  name: string;
  /** The exit status, as in {@link ProcessInfo.exitCode}: 143 after `TERM`. */
  exitCode: number | null;
  /** The signal name without `SIG` (`"TERM"`) when `exitCode` is above 128 and names a signal, else `null`. */
  signal: string | null;
  /** ISO 8601 UTC, to the second (the `pid` file's modification time). */
  startedAt: string | null;
  /** ISO 8601 UTC, to the second (the `exit` file's modification time). */
  exitedAt: string;
  /** The Cube's `hostname`. */
  cubeHostname: string;
}

/** The state of a process's exit webhook, read from its `hook.log`. */
export interface ProcessHookState {
  /** True once an attempt got a 2xx answer. */
  delivered: boolean;
  /** The HTTP status of the last attempt, `null` when there was none or it got no answer. */
  status: number | null;
  /** Attempts made so far, at most 3. */
  attempts: number;
}

/** What to wait for in {@link StartProcessOptions.waitForPort}. */
export interface StartPortWait extends WaitForPortOptions {
  /** 1 to 65535. */
  port: number;
}

export interface WaitForPortOptions {
  /**
   * Which address the port must be reachable on: an IPv4 address, `"localhost"`, `"::1"`, or
   * `"0.0.0.0"` / `"::"` for any. A socket listening on every address counts for any host.
   * Default `"127.0.0.1"`.
   */
  host?: string;
  /** Give up after about this many milliseconds. Default 60000. */
  timeoutMs?: number;
}

export interface ProcessInfo {
  id: string;
  name: string;
  /** `null` when the Cube has no pid on record for it. */
  pid: number | null;
  running: boolean;
  /**
   * The command's exit status once it has ended. A status above 128 is a signal, as in a
   * shell: 143 is `TERM`. `null` while running, and also when the process was killed so hard
   * that nothing could record a status (`KILL`, or the Cube restarting).
   */
  exitCode: number | null;
  /** When it started, as an ISO 8601 UTC time. */
  startedAt: string;
  /** The exit webhook's state; only set for a process started with `onExit` (one whose `hook.log` exists). */
  hook?: ProcessHookState;
}

export interface LogsOptions {
  /** Which stream to read: the process's `out` or `err` file. Default `"out"`. */
  stream?: "out" | "err";
  /** Byte offset to read from; pass the `offset` of the last chunk you got to resume. Default 0. */
  offset?: number;
  /** The most bytes one read returns, at least 4. Default 1048576. */
  limitBytes?: number;
}

export interface LogChunk {
  /** The new output, decoded as UTF-8. Half of a multi-byte character at the very end is left for the next read. */
  text: string;
  /** The byte offset after this chunk: pass it as `offset` to continue. */
  offset: number;
}

function completeUtf8Length(bytes: Buffer): number {
  // A lead byte within the last 3 bytes whose character runs past the end is cut off.
  for (let back = 1; back <= Math.min(3, bytes.length); back++) {
    const byte = bytes[bytes.length - back] as number;
    if ((byte & 0xc0) === 0x80) continue; // a continuation byte: keep looking for its lead
    const need = byte >= 0xf0 ? 4 : byte >= 0xe0 ? 3 : byte >= 0xc0 ? 2 : 1;
    return need > back ? bytes.length - back : bytes.length;
  }
  return bytes.length;
}

function parseInfo(line: string): ProcessInfo | undefined {
  const parts: string[] = [];
  let rest = line;
  for (let i = 0; i < 9; i++) {
    const cut = rest.indexOf("|");
    if (cut < 0) return undefined;
    parts.push(rest.slice(0, cut));
    rest = rest.slice(cut + 1);
  }
  const [id, pid, state, code, started, hasHook, attempts, status, ok] = parts;
  if (id === undefined || !PROCESS_ID.test(id)) return undefined;
  const exit = state === "done" && /^\d+$/.test(code ?? "") ? Number(code) : null;
  const seconds = /^\d+$/.test(started ?? "") ? Number(started) : Number.NaN;
  const info: ProcessInfo = {
    id,
    name: rest,
    pid: /^\d+$/.test(pid ?? "") ? Number(pid) : null,
    // "starting" is a directory whose process has not written its pid yet: it is not over.
    running: state === "running" || state === "starting",
    exitCode: exit,
    startedAt: Number.isFinite(seconds) ? new Date(seconds * 1000).toISOString() : "",
  };
  if (hasHook === "1") {
    info.hook = {
      delivered: ok === "1",
      status: /^\d+$/.test(status ?? "") ? Number(status) : null,
      attempts: /^\d+$/.test(attempts ?? "") ? Number(attempts) : 0,
    };
  }
  return info;
}

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/**
 * Processes that outlive the SSH connection. Each one runs under `setsid nohup` and
 * keeps `out`, `err`, `pid` and `exit` files in `~/.krova/proc/<id>/` (mode 0700) on
 * the Cube, so a client that drops can reconnect and read the output from where it stopped.
 * Nothing runs on the Cube except your command and short shell scripts over this connection.
 *
 * Needs `setsid` on the Cube (util-linux and busybox have it) and a POSIX `sh`.
 * A Cube restart ends its processes; their output files stay.
 */
export class CubeProcesses {
  readonly #exec: ExecFn;

  /** @internal */
  constructor(exec: ExecFn) {
    this.#exec = exec;
  }

  async #script(
    body: string,
    args: string[],
    id?: string,
    extra: { timeoutMs?: number; stdin?: string; accept?: number[] } = {},
  ): Promise<RawResult> {
    const line = buildCommand(["sh", "-c", `${LIB}${body}`, "sh", ...args]);
    const raw = await this.#exec(line, {
      timeoutMs: extra.timeoutMs ?? SCRIPT_TIMEOUT_MS,
      ...(extra.stdin !== undefined ? { stdin: extra.stdin } : {}),
    });
    if (raw.exitCode === 0) return raw;
    if (raw.exitCode !== null && extra.accept?.includes(raw.exitCode)) return raw;
    if (raw.exitCode === EXIT_NOT_FOUND && id !== undefined) throw new ProcessNotFoundError(id);
    if (raw.exitCode === EXIT_RUNNING && id !== undefined) throw new ProcessRunningError(id);
    const said = raw.stderr.toString("utf8").trim();
    throw new SshError(said || `The command on the Cube failed with exit code ${raw.exitCode}.`);
  }

  async #status(id: string, timeoutMs?: number): Promise<ProcessInfo> {
    assertProcessId(id);
    const raw = await this.#script(STATUS, [id], id, timeoutMs === undefined ? {} : { timeoutMs });
    const info = parseInfo(raw.stdout.toString("utf8").trim());
    if (!info) throw new SshError("The Cube answered with something that is not a process record.");
    return info;
  }

  /**
   * Run a command that keeps running after this connection closes. `command`, `cwd` and `env`
   * work as for {@link CubeShell.run}, except that a string command is run by `sh -c` rather than the login shell. Returns
   * once the process has a pid (or, with `waitForPort`, once the port is up). Output goes to
   * files, not to you: read it with `logs`. `onExit` sends a webhook when it ends.
   */
  async start(
    command: string | readonly string[],
    options: StartProcessOptions = {},
  ): Promise<StartedProcess> {
    const name = options.name ?? "";
    assertProcessName(name);
    const line = buildCommand(command, { cwd: options.cwd, env: options.env });
    // Everything is checked before anything is sent, so a bad option never starts a process.
    const hook = options.onExit === undefined ? undefined : parseExitHook(options.onExit);
    const wait =
      options.waitForPort === undefined
        ? undefined
        : parsePortWait(options.waitForPort.port, options.waitForPort);
    const id = `p${randomBytes(6).toString("hex")}`;
    // The secret goes over the channel's standard input, never as an argument.
    const raw = await this.#script(
      START,
      [id, name, line, hook?.url ?? "", hook ? HOOK_SH : ""],
      id,
      hook?.secret === undefined ? {} : { stdin: hook.secret },
    );
    const pid = Number.parseInt(raw.stdout.toString("utf8").trim(), 10);
    if (!Number.isInteger(pid) || pid <= 0) {
      throw new SshError("The Cube did not report a pid for the new process.");
    }
    if (wait) await this.#waitForPort(wait, id);
    return { id, pid };
  }

  /**
   * Resolve once something listens on `port` inside the Cube, for a process started elsewhere
   * (or by another SDK). One remote script polls `/proc/net/tcp` and `/proc/net/tcp6` every 250 ms
   * for a LISTEN socket, so it costs one SSH command however long it waits. Rejects with
   * {@link PortWaitTimeoutError} after about `timeoutMs` (default 60000).
   */
  async waitForPort(port: number, options: WaitForPortOptions = {}): Promise<void> {
    await this.#waitForPort(parsePortWait(port, options));
  }

  async #waitForPort(wait: PortWait, processId?: string): Promise<void> {
    const { port, host, timeoutMs } = wait;
    if (processId !== undefined) assertProcessId(processId);
    const polls = Math.ceil(timeoutMs / PORT_POLL_MS);
    let raw: RawResult;
    try {
      raw = await this.#script(
        WAIT_PORT,
        [
          port.toString(16).toUpperCase().padStart(4, "0"),
          wait.addresses.join(" "),
          String(polls),
          processId ?? "",
        ],
        undefined,
        {
          // The script ends itself after `polls` polls; the extra time only covers a slow Cube.
          timeoutMs: timeoutMs + 15_000,
          accept: [EXIT_PORT_TIMEOUT, EXIT_PORT_PROCESS_ENDED],
        },
      );
    } catch (err) {
      if (err instanceof RunTimeoutError) {
        throw new PortWaitTimeoutError({ reason: "timeout", port, host, timeoutMs, processId });
      }
      throw err;
    }
    if (raw.exitCode === 0) return;
    if (raw.exitCode === EXIT_PORT_PROCESS_ENDED) {
      const cut = raw.stdout.indexOf(0x0a);
      const codeText = (cut < 0 ? raw.stdout : raw.stdout.subarray(0, cut)).toString("utf8").trim();
      let tail = cut < 0 ? Buffer.alloc(0) : raw.stdout.subarray(cut + 1);
      // `tail -c` can start in the middle of a character: drop the stray continuation bytes.
      let skip = 0;
      while (skip < tail.length && skip < 3 && ((tail[skip] as number) & 0xc0) === 0x80) skip++;
      tail = tail.subarray(skip);
      throw new PortWaitTimeoutError({
        reason: "process-exited",
        port,
        host,
        timeoutMs,
        processId,
        exitCode: /^\d+$/.test(codeText) ? Number(codeText) : null,
        stderr: tail.toString("utf8"),
      });
    }
    throw new PortWaitTimeoutError({ reason: "timeout", port, host, timeoutMs, processId });
  }

  /** Every process on the Cube, running or finished, oldest first. */
  async list(): Promise<ProcessInfo[]> {
    const raw = await this.#script(LIST, []);
    const out: ProcessInfo[] = [];
    for (const line of raw.stdout.toString("utf8").split("\n")) {
      const info = line === "" ? undefined : parseInfo(line);
      if (info) out.push(info);
    }
    return out.sort((a, b) => a.startedAt.localeCompare(b.startedAt) || a.id.localeCompare(b.id));
  }

  /** One process: whether it is running and, once it has ended, its exit code. */
  get(id: string): Promise<ProcessInfo> {
    return this.#status(id);
  }

  /**
   * Read a process's output from a byte offset. Without `follow`, resolves with what is there
   * now (at most `limitBytes`) and the offset to continue from. With `follow: true`, returns
   * an async iterable that yields each new chunk and finishes after the process has ended and
   * its output is read to the end; break out of the loop to stop early. Neither mode needs the
   * connection that started the process.
   */
  logs(
    id: string,
    options: LogsOptions & { follow: true },
  ): AsyncGenerator<LogChunk, void, undefined>;
  logs(id: string, options?: LogsOptions & { follow?: false }): Promise<LogChunk>;
  logs(
    id: string,
    options: LogsOptions & { follow?: boolean } = {},
  ): Promise<LogChunk> | AsyncGenerator<LogChunk, void, undefined> {
    return options.follow ? this.#follow(id, options) : this.#readOnce(id, options);
  }

  async #read(
    id: string,
    options: LogsOptions,
  ): Promise<{ info: ProcessInfo; data: Buffer; offset: number; limit: number }> {
    assertProcessId(id);
    const offset = options.offset ?? 0;
    const limit = options.limitBytes ?? DEFAULT_LOG_LIMIT_BYTES;
    if (!Number.isSafeInteger(offset) || offset < 0) {
      throw new TypeError("offset must be a whole number of bytes, 0 or more.");
    }
    if (!Number.isSafeInteger(limit) || limit < MIN_LOG_LIMIT_BYTES) {
      throw new TypeError(`limitBytes must be a whole number of at least ${MIN_LOG_LIMIT_BYTES}.`);
    }
    const stream = options.stream ?? "out";
    if (stream !== "out" && stream !== "err") {
      throw new TypeError('stream must be "out" or "err".');
    }
    const raw = await this.#script(LOGS, [id, stream, String(offset + 1), String(limit)], id);
    const cut = raw.stdout.indexOf(0x0a);
    const info = cut < 0 ? undefined : parseInfo(raw.stdout.subarray(0, cut).toString("utf8"));
    if (!info) throw new SshError("The Cube answered with something that is not a log read.");
    return { info, data: raw.stdout.subarray(cut + 1), offset, limit };
  }

  async #readOnce(id: string, options: LogsOptions): Promise<LogChunk> {
    const { data, offset } = await this.#read(id, options);
    const usable = completeUtf8Length(data);
    return { text: data.subarray(0, usable).toString("utf8"), offset: offset + usable };
  }

  async *#follow(id: string, options: LogsOptions): AsyncGenerator<LogChunk, void, undefined> {
    let offset = options.offset ?? 0;
    for (;;) {
      const read = await this.#read(id, { ...options, offset });
      // The state was read before the bytes, so a process that already ended has all its output here.
      const caughtUp = read.data.length < read.limit;
      const final = !read.info.running && caughtUp;
      const usable = final ? read.data.length : completeUtf8Length(read.data);
      if (usable > 0) {
        offset += usable;
        yield { text: read.data.subarray(0, usable).toString("utf8"), offset };
      }
      if (final) return;
      if (usable === 0) await sleep(POLL_INTERVAL_MS);
    }
  }

  /**
   * Resolve with the process's final {@link ProcessInfo} once it has ended. Polls over the
   * connection. Rejects with {@link WaitTimeoutError} after `timeoutMs` (the process keeps
   * running), and with {@link ProcessNotFoundError} for an unknown id.
   */
  async wait(id: string, options: { timeoutMs?: number } = {}): Promise<ProcessInfo> {
    assertProcessId(id);
    const { timeoutMs } = options;
    if (timeoutMs !== undefined && !(Number.isFinite(timeoutMs) && timeoutMs > 0)) {
      throw new TypeError("timeoutMs must be a positive number.");
    }
    const deadline = timeoutMs === undefined ? Number.POSITIVE_INFINITY : Date.now() + timeoutMs;
    for (;;) {
      // Each poll is a script with its own timeout; it must not outlast the wait's.
      const left = deadline - Date.now();
      const pollMs = Math.min(SCRIPT_TIMEOUT_MS, Math.max(left, MIN_POLL_TIMEOUT_MS));
      let info: ProcessInfo;
      try {
        info = await this.#status(id, pollMs);
      } catch (err) {
        if (err instanceof RunTimeoutError && pollMs < SCRIPT_TIMEOUT_MS) {
          throw new WaitTimeoutError(timeoutMs as number);
        }
        throw err;
      }
      if (!info.running) return info;
      const rest = deadline - Date.now();
      if (rest <= 0) throw new WaitTimeoutError(timeoutMs as number);
      await sleep(Math.min(POLL_INTERVAL_MS, rest));
    }
  }

  /**
   * Send a signal (default `TERM`) to the process's whole group, so its children get it too.
   * Resolves `true` when a signal was sent and `false` when the process had already ended.
   * Takes a name such as `TERM`, `KILL`, `HUP` or `SIGINT`, never a number. Note that a process
   * started this way ignores `HUP`, `INT` and `QUIT` (it runs under `nohup` as a background job),
   * so use `TERM` or `KILL` to stop it.
   */
  async kill(id: string, signal = "TERM"): Promise<boolean> {
    assertProcessId(id);
    const name = remoteSignalName(signal);
    const raw = await this.#script(KILL, [id, name], id);
    return raw.stdout.toString("utf8").trim() === "sent";
  }

  /** Delete a finished process's directory and logs. Refuses a running one with {@link ProcessRunningError}. */
  async remove(id: string): Promise<void> {
    assertProcessId(id);
    await this.#script(REMOVE, [id], id);
  }
}

/**
 * Connect to a server over SSH with a private key, accepting only a host key
 * from `hostKeys`. Most callers want {@link connectCube}.
 */
export function connectSsh(options: ConnectSshOptions): Promise<CubeShell> {
  const { host, username, hostKeys, passphrase } = options;
  const port = options.port ?? 22;
  if (hostKeys.length === 0) {
    return Promise.reject(
      new HostKeyMismatchError(
        `No host keys to verify ${host} against; refusing to connect without pinned host keys.`,
      ),
    );
  }
  return new Promise<CubeShell>((resolve, reject) => {
    const client = new Client();
    let mismatch: HostKeyMismatchError | undefined;
    let settled = false;
    const fail = (err: Error) => {
      if (settled) return;
      settled = true;
      client.end();
      reject(mismatch ?? err);
    };
    client.once("ready", () => {
      if (settled) return;
      settled = true;
      resolve(new CubeShell(client, host, port, username));
    });
    client.once("error", (err: Error) => {
      fail(new SshError(`SSH connection failed: ${redact(err.message, [passphrase])}`));
    });
    client.once("close", () =>
      fail(new SshError("The SSH connection closed before it was ready.")),
    );
    try {
      client.connect({
        host,
        port,
        username,
        privateKey: toBuffer(options.privateKey),
        ...(passphrase !== undefined ? { passphrase } : {}),
        readyTimeout: options.readyTimeoutMs ?? 20_000,
        hostVerifier: (presented: Buffer) => {
          if (hostKeyMatches(presented, hostKeys)) return true;
          mismatch = new HostKeyMismatchError(
            `Host key mismatch for ${host}:${port}; the server presented ${hostKeyFingerprint(presented)}, which is not one of the pinned keys.`,
            hostKeyFingerprint(presented),
          );
          return false;
        },
      });
    } catch (err) {
      fail(
        new SshError(
          `SSH connection failed: ${redact(err instanceof Error ? err.message : String(err), [passphrase])}`,
        ),
      );
    }
  });
}

/**
 * Open an SSH connection to a Cube. The address and host keys come from
 * `krova.cubes.ssh(spaceId, cubeId)`; the connection is refused unless the Cube
 * presents one of those keys (or one of `options.hostKeys`, which replaces them).
 */
export async function connectCube(
  krova: CubeSshSource,
  spaceId: string,
  cubeId: string,
  options: ConnectCubeOptions,
): Promise<CubeShell> {
  const info = await krova.cubes.ssh(spaceId, cubeId);
  if (info.host === null || info.host === "") {
    throw new SshError("This Cube has no SSH address yet. Wait for it to finish starting.");
  }
  const connect: ConnectSshOptions = {
    host: info.host,
    port: info.port,
    username: info.user,
    privateKey: options.privateKey,
    hostKeys: options.hostKeys ?? info.hostKeys,
  };
  if (options.passphrase !== undefined) connect.passphrase = options.passphrase;
  if (options.readyTimeoutMs !== undefined) connect.readyTimeoutMs = options.readyTimeoutMs;
  return connectSsh(connect);
}
