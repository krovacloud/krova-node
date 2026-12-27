/**
 * The exec and files API of one Cube: `krova.guest(spaceId, cubeId)`.
 *
 * Krova Cloud issues a short-lived token for the Cube (with your API key), and the calls then go
 * over HTTPS to the Cube's host with that token. No SSH key is involved. It is a separate surface
 * from `@krovacloud/sdk/ssh`: nothing switches between the two by itself. It works only for a
 * running Cube on a host that serves the guest gateway, with an API key created with the "Run
 * commands and access files" permission; otherwise every call rejects and SSH still works.
 */
import { KrovaError } from "./error.js";
import type { FileInfo } from "./ssh.js";

export type { FileInfo };

/** A token is replaced this long after it was issued. It lasts 300 seconds. */
const TOKEN_REUSE_MS = 270_000;
/** The host cuts a file transfer when its token ends, so a transfer starts on a young one. */
const TRANSFER_REUSE_MS = 60_000;
/** The host's limit for a command when none is given. */
const DEFAULT_TIMEOUT_MS = 60_000;
/** Tries in a row that may bring nothing, with a longer wait before each, before a read gives up. */
const MAX_DEAD_STREAMS = 4;
const RETRY_WAIT_MS = 500;
/** After a call that changes something, these do not say whether the Cube did it. */
const MAY_HAVE_RUN = ["guest_unreachable", "outcome_unknown", "guest_exec_unavailable"];
/** The POST calls that change nothing on the Cube. */
const READS = /^\/files\/(stat|list|read)$/;
const MAX_LINE_CHARS = 1024 * 1024;
const MAX_WRITE_BYTES = 100 * 1024 * 1024;
const PROCESS_ID = /^p[0-9a-f]{12}$/;

const USE_SSH = "SSH still works: use `@krovacloud/sdk/ssh`, or the CLI without --api.";

/** The exec and files API is not enabled for this Cube, or cannot be reached. SSH still works. */
export class GuestUnavailableError extends KrovaError {
  constructor(status: number, response?: Response) {
    super(`The exec and files API is not enabled or not available for this Cube. ${USE_SSH}`, {
      status,
      code: "exec_unavailable",
      ...(response ? { response } : {}),
    });
    this.name = "GuestUnavailableError";
    Object.setPrototypeOf(this, GuestUnavailableError.prototype);
  }
}

/**
 * A command was sent and its status could not be read. It may still be running, have succeeded or
 * failed, or never have started: check it with `processes.get(processId)`. `cause` says why.
 */
export class GuestUnknownOutcomeError extends KrovaError {
  constructor(
    readonly processId: string,
    readonly stdout: string,
    readonly stderr: string,
    cause?: unknown,
  ) {
    super(`The outcome of process ${processId} is unknown: it may have run. Check it before you run it again.`, {
      status: 0,
      code: "outcome_unknown",
    });
    if (cause !== undefined) (this as { cause?: unknown }).cause = cause;
    this.name = "GuestUnknownOutcomeError";
    Object.setPrototypeOf(this, GuestUnknownOutcomeError.prototype);
  }
}

/** The command ran past its time limit and the host stopped it. */
export class GuestRunTimeoutError extends KrovaError {
  constructor(
    readonly timeoutMs: number,
    readonly processId: string,
    readonly stdout: string,
    readonly stderr: string,
  ) {
    super(`The command ran past ${timeoutMs} ms and was stopped.`, { status: 0, code: "timeout" });
    this.name = "GuestRunTimeoutError";
    Object.setPrototypeOf(this, GuestRunTimeoutError.prototype);
  }
}

export interface GuestCommandOptions {
  /** Working directory on the Cube, taken literally. Default: the login user's home. */
  cwd?: string;
  /** Environment variables for the command. */
  env?: Record<string, string>;
  /** Given to the command as its input, at most 1 MiB. */
  stdin?: string | Uint8Array;
  /**
   * Stop the command after this long. `run` defaults to 60000 and allows 24 hours; a process
   * started with `processes.start` has no limit unless one is given.
   */
  timeoutMs?: number;
  /** A process id of your own: `p` and 12 hex digits. An id that exists is refused. */
  id?: string;
}

export interface GuestRunOptions extends GuestCommandOptions {
  /** Each piece of stdout as it arrives, decoded as UTF-8. */
  onStdout?: (chunk: string) => void;
  onStderr?: (chunk: string) => void;
  /** Each piece of output as raw bytes. */
  onBytes?: (stream: "stdout" | "stderr", chunk: Uint8Array) => void;
  /** Called with the process id before the command is sent, to signal it with `processes.signal`. */
  onStart?: (id: string) => void;
  /** Keep at most this many bytes of each stream in the result. Default: all of it. */
  keepOutputBytes?: number;
}

export interface GuestRunResult {
  id: string;
  stdout: string;
  stderr: string;
  /** `null` when a signal ended the command. */
  exitCode: number | null;
  /** For example `SIGTERM`. */
  signal?: string;
  /** True when `keepOutputBytes` cut a stream. */
  truncated: boolean;
}

export interface GuestProcess {
  id: string;
  pid: number | null;
  name: string;
  state: "starting" | "running" | "done" | "gone";
  exitCode: number | null;
  startedAt: string;
}

export interface GuestOutputChunk {
  data: Uint8Array;
  /** Where this chunk starts in the stream. */
  offset: number;
}

export interface GuestOutputOptions {
  stream?: "stdout" | "stderr";
  offset?: number;
  /** Keep reading until the process ends. */
  follow?: boolean;
}

interface Access {
  baseUrl: string;
  token: string;
  issued: number;
}

interface Frame {
  type: string;
  data?: string;
  offset?: number;
  id?: string;
  exitCode?: number | null;
  signal?: string | null;
  code?: string;
}

interface Exit {
  exitCode: number | null;
  signal: string | null;
}

/** What the client needs from `KrovaClient`. */
export interface GuestTransport {
  /** `POST .../guest-access`, with the client's key, retries and errors. */
  mint(): Promise<{ data?: unknown; error?: unknown; response: Response }>;
  fetch: typeof fetch;
  /** Throws for a base URL that would send the token in cleartext. */
  checkUrl(url: string): void;
  errorFrom(response: Response, body: unknown): KrovaError;
}

// No Node `Buffer`: the main entry of this package also runs outside Node.
const utf8 = (data: string | Uint8Array): Uint8Array => (typeof data === "string" ? new TextEncoder().encode(data) : data);

function concat(chunks: readonly Uint8Array[]): Uint8Array {
  const all = new Uint8Array(chunks.reduce((n, c) => n + c.length, 0));
  let at = 0;
  for (const chunk of chunks) {
    all.set(chunk, at);
    at += chunk.length;
  }
  return all;
}

function toBase64(data: Uint8Array): string {
  let binary = "";
  for (let at = 0; at < data.length; at += 0x8000) binary += String.fromCharCode(...data.subarray(at, at + 0x8000));
  return btoa(binary);
}

const fromBase64 = (text: string): Uint8Array => Uint8Array.from(atob(text), (c) => c.charCodeAt(0));

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

function newId(): string {
  const bytes = globalThis.crypto.getRandomValues(new Uint8Array(6));
  return `p${Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("")}`;
}

function checkId(id: string): string {
  if (!PROCESS_ID.test(id)) throw new TypeError("A process id is p and 12 hex digits.");
  return id;
}

/** The connection failed: whether the host did the work is not known. */
function unreachable(cause: unknown): KrovaError {
  const error = new KrovaError(`The connection to the Cube's host failed. ${USE_SSH}`, {
    status: 0,
    code: "guest_unreachable",
  });
  (error as { cause?: unknown }).cause = cause;
  return error;
}

/** A failure after which the same process may still be read. */
function isPassing(error: unknown): boolean {
  return (
    error instanceof KrovaError &&
    (error.status === 0 || error.status === 429 || error.status >= 500 || error.code === "invalid_token")
  );
}

const hasCode = (error: unknown, codes: readonly string[]): boolean =>
  error instanceof KrovaError && error.code !== undefined && codes.includes(error.code);

/** The JSON of an answer. An answer cut short is a failed connection. */
async function answer<T>(response: Response): Promise<T> {
  try {
    return (await response.json()) as T;
  } catch (err) {
    throw unreachable(err);
  }
}

async function* frames(response: Response): AsyncGenerator<Frame> {
  const decoder = new TextDecoder();
  let buffered = "";
  if (!response.body) return;
  try {
    for await (const chunk of response.body) {
      buffered += decoder.decode(chunk as Uint8Array, { stream: true });
      let end = buffered.indexOf("\n");
      while (end !== -1) {
        const line = buffered.slice(0, end);
        buffered = buffered.slice(end + 1);
        yield JSON.parse(line) as Frame;
        end = buffered.indexOf("\n");
      }
      if (buffered.length > MAX_LINE_CHARS) throw new Error("A stream line is too long.");
    }
  } catch (err) {
    throw unreachable(err);
  }
}

/** Collects one stream of a command. */
class Capture {
  readonly #chunks: Uint8Array[] = [];
  readonly #decoder = new TextDecoder();
  #kept = 0;
  received = 0;
  truncated = false;

  constructor(
    private readonly name: "stdout" | "stderr",
    private readonly options: GuestRunOptions,
  ) {}

  push(data: Uint8Array): void {
    this.received += data.length;
    const room = (this.options.keepOutputBytes ?? Number.POSITIVE_INFINITY) - this.#kept;
    if (data.length > room) this.truncated = true;
    if (room > 0) {
      const part = data.length > room ? data.subarray(0, room) : data;
      this.#chunks.push(part);
      this.#kept += part.length;
    }
    this.options.onBytes?.(this.name, data);
    const onText = this.name === "stdout" ? this.options.onStdout : this.options.onStderr;
    if (onText) {
      const text = this.#decoder.decode(data, { stream: true });
      if (text !== "") onText(text);
    }
  }

  text(): string {
    return new TextDecoder().decode(concat(this.#chunks));
  }
}

export class GuestProcesses {
  constructor(private readonly guest: CubeGuest) {}

  /** Start a command that keeps running after this call, and after a disconnect. */
  async start(
    command: string | readonly string[],
    options: GuestCommandOptions & { name?: string } = {},
  ): Promise<{ id: string; pid: number | null }> {
    const body = { ...commandBody(command, options), ...(options.name === undefined ? {} : { name: options.name }) };
    try {
      return await answer<{ id: string; pid: number | null }>(
        await this.guest.request("POST", "/processes", { json: body }),
      );
    } catch (err) {
      // The process may have started: the id we sent tells.
      const ours = options.id === undefined && hasCode(err, ["process_exists"]);
      if (!ours && !hasCode(err, MAY_HAVE_RUN)) throw err;
      try {
        const found = await this.get(body.id);
        return { id: found.id, pid: found.pid };
      } catch (check) {
        // The host answered that the daemon did not, and there is no such process: its own refusal.
        if (hasCode(err, ["guest_exec_unavailable"]) && hasCode(check, ["not_found"])) throw err;
        throw new GuestUnknownOutcomeError(body.id, "", "", err);
      }
    }
  }

  async list(): Promise<GuestProcess[]> {
    const response = await this.guest.request("GET", "/processes");
    return (await answer<{ processes: GuestProcess[] }>(response)).processes;
  }

  async get(id: string): Promise<GuestProcess> {
    return answer<GuestProcess>(await this.guest.request("GET", `/processes/${checkId(id)}`));
  }

  /** Returns false when the process had already ended. */
  async signal(id: string, signal: "TERM" | "KILL" | "INT" | "HUP" = "TERM"): Promise<boolean> {
    const response = await this.guest.request("POST", `/processes/${checkId(id)}/signal`, { json: { signal } });
    return (await answer<{ sent: boolean }>(response)).sent;
  }

  /** Delete the record and output of a process that has ended. */
  async remove(id: string): Promise<void> {
    await this.guest.request("DELETE", `/processes/${checkId(id)}`);
  }

  /** The output of a process from `offset`, one stream at a time. */
  async *output(id: string, options: GuestOutputOptions = {}): AsyncGenerator<GuestOutputChunk> {
    yield* this.guest.follow(checkId(id), options.stream ?? "stdout", options.offset ?? 0, options.follow === true);
  }
}

export class GuestFiles {
  constructor(private readonly guest: CubeGuest) {}

  async stat(path: string): Promise<FileInfo> {
    return answer<FileInfo>(await this.guest.request("POST", "/files/stat", { json: { path } }));
  }

  /** The entries of a directory, sorted by name, at most 10000. */
  async list(path: string, options: { maxEntries?: number } = {}): Promise<FileInfo[]> {
    const json = { path, ...(options.maxEntries === undefined ? {} : { maxEntries: options.maxEntries }) };
    const response = await this.guest.request("POST", "/files/list", { json });
    const { entries, truncated } = await answer<{ entries: FileInfo[]; truncated: boolean }>(response);
    if (truncated && options.maxEntries === undefined) {
      throw new KrovaError(`${path} has too many entries to list whole. Pass maxEntries to take the first ones.`, {
        status: 0,
        code: "too_large",
      });
    }
    return entries;
  }

  /** A file's bytes, or the part from `offset` of at most `maxBytes`. One read carries at most 1 GiB. */
  async read(path: string, options: { offset?: number; maxBytes?: number } = {}): Promise<Uint8Array> {
    const json = {
      path,
      ...(options.offset === undefined ? {} : { offset: options.offset }),
      ...(options.maxBytes === undefined ? {} : { length: options.maxBytes }),
    };
    const response = await this.guest.request("POST", "/files/read", { json });
    try {
      return new Uint8Array(await response.arrayBuffer());
    } catch (err) {
      throw unreachable(err);
    }
  }

  /** Replace a file, at most 100 MiB. Use SFTP for a larger one. */
  async write(
    path: string,
    data: string | Uint8Array,
    options: { mode?: number; createParents?: boolean } = {},
  ): Promise<void> {
    const bytes = utf8(data);
    if (bytes.length > MAX_WRITE_BYTES) {
      throw new RangeError(`A write is at most ${MAX_WRITE_BYTES} bytes; use SFTP for a larger file.`);
    }
    const line = utf8(`${JSON.stringify({ path, mode: options.mode, createParents: options.createParents })}\n`);
    await this.guest.request("POST", "/files/write", { bytes: concat([line, bytes]) });
  }

  async mkdir(path: string, options: { createParents?: boolean } = {}): Promise<void> {
    await this.guest.request("POST", "/files/mkdir", { json: { path, createParents: options.createParents } });
  }

  /** Remove a file or a link; a directory only with `recursive`. */
  async remove(path: string, options: { recursive?: boolean } = {}): Promise<void> {
    await this.guest.request("POST", "/files/remove", { json: { path, recursive: options.recursive } });
  }

  async move(from: string, to: string): Promise<void> {
    await this.guest.request("POST", "/files/move", { json: { path: from, to } });
  }
}

function commandBody(command: string | readonly string[], options: GuestCommandOptions) {
  return {
    id: options.id === undefined ? newId() : checkId(options.id),
    command,
    ...(options.cwd === undefined ? {} : { cwd: options.cwd }),
    ...(options.env === undefined ? {} : { env: options.env }),
    ...(options.stdin === undefined ? {} : { stdin: toBase64(utf8(options.stdin)) }),
    ...(options.timeoutMs === undefined ? {} : { timeoutMs: options.timeoutMs }),
  };
}

/** One Cube's exec and files API. Get one with `krova.guest(spaceId, cubeId)`. */
export class CubeGuest {
  readonly processes = new GuestProcesses(this);
  readonly files = new GuestFiles(this);
  #access: Promise<Access> | undefined;

  constructor(private readonly transport: GuestTransport) {}

  async #mint(): Promise<Access> {
    const issued = Date.now();
    const { data, error, response } = await this.transport.mint().catch((cause: unknown) => {
      if (cause instanceof KrovaError) throw cause;
      // Nothing was sent to the Cube, so this is not `guest_unreachable`.
      const failed = new KrovaError("The connection to the Krova API failed.", { status: 0, code: "api_unreachable" });
      (failed as { cause?: unknown }).cause = cause;
      throw failed;
    });
    if (!response.ok) {
      const refusal = this.transport.errorFrom(response, error);
      // A panel without this route answers 404 with no API error in it.
      const noRoute = response.status === 404 && !refusal.body;
      if (noRoute || refusal.code === "exec_unavailable") throw new GuestUnavailableError(response.status, response);
      throw refusal;
    }
    const { baseUrl, token } = (data ?? {}) as { baseUrl?: unknown; token?: unknown };
    if (typeof baseUrl !== "string" || typeof token !== "string") throw new GuestUnavailableError(response.status, response);
    this.transport.checkUrl(baseUrl);
    return { baseUrl: baseUrl.replace(/\/+$/, ""), token, issued };
  }

  async #token(maxAge: number): Promise<Access> {
    const held = this.#access;
    if (held) {
      const access = await held;
      if (Date.now() - access.issued < maxAge) return access;
      if (this.#access === held) this.#access = undefined;
    }
    this.#access ??= this.#mint();
    const pending = this.#access;
    try {
      return await pending;
    } catch (err) {
      if (this.#access === pending) this.#access = undefined;
      throw err;
    }
  }

  /** @internal One data-plane request. A refused token is replaced and the request sent once more. */
  async request(
    method: string,
    path: string,
    body: { json?: unknown; bytes?: Uint8Array; signal?: AbortSignal } = {},
  ): Promise<Response> {
    for (let attempt = 0; ; attempt++) {
      const access = await this.#token(/^\/files\/(read|write)$/.test(path) ? TRANSFER_REUSE_MS : TOKEN_REUSE_MS);
      let response: Response;
      try {
        response = await this.transport.fetch(`${access.baseUrl}${path}`, {
          method,
          // The token must not follow a redirect.
          redirect: "manual",
          ...(body.signal ? { signal: body.signal } : {}),
          headers: {
            Authorization: `Bearer ${access.token}`,
            ...(body.json === undefined ? {} : { "Content-Type": "application/json" }),
            ...(body.bytes === undefined ? {} : { "Content-Type": "application/octet-stream" }),
          },
          ...(body.json === undefined ? {} : { body: JSON.stringify(body.json) }),
          ...(body.bytes === undefined ? {} : { body: body.bytes as Uint8Array<ArrayBuffer> }),
        });
      } catch (err) {
        throw unreachable(err);
      }
      if (response.ok) return response;
      const parsed: unknown = await response.json().catch(() => undefined);
      if (response.status === 401) {
        this.#access = undefined;
        if (attempt === 0) continue;
      }
      // The token ended while the host waited for the Cube: the operation may have happened.
      if (response.status === 504) {
        this.#access = undefined;
        throw new KrovaError("The outcome is unknown: the operation may have run.", { status: 504, code: "outcome_unknown", response });
      }
      const error = this.transport.errorFrom(response, parsed);
      if (!error.code) {
        // A proxy's 5xx after a change proves nothing: the Cube may have done it.
        if (response.status >= 500 && method !== "GET" && !READS.test(path)) {
          throw new KrovaError("The outcome is unknown: the operation may have run.", {
            status: response.status,
            code: "outcome_unknown",
            response,
          });
        }
        throw new GuestUnavailableError(response.status, response);
      }
      throw error;
    }
  }

  /** @internal One stream of a process. Returns the exit status, or nothing for a read without `follow` of a running process. */
  async *follow(
    id: string,
    stream: "stdout" | "stderr",
    from: number,
    follow: boolean,
    signal?: AbortSignal,
  ): AsyncGenerator<GuestOutputChunk, Exit | undefined> {
    let offset = from;
    for (let dead = 0; ; ) {
      let lost: unknown;
      let alive = false;
      if (signal?.aborted) return undefined;
      try {
        const query = `stream=${stream}&offset=${offset}&follow=${follow ? 1 : 0}`;
        const response = await this.request("GET", `/processes/${id}/output?${query}`, signal ? { signal } : {});
        for await (const f of frames(response)) {
          if (f.type === "exit") return { exitCode: f.exitCode ?? null, signal: f.signal ?? null };
          if (f.type === "error") {
            if (f.code === "token_expired" || f.code === "invalid_token") this.#access = undefined;
            lost = f.code;
            break;
          }
          alive = true;
          if (f.type === stream && f.data !== undefined) {
            const data = fromBase64(f.data);
            yield { data, offset };
            offset += data.length;
          }
        }
        if (!follow && lost === undefined) return undefined;
      } catch (err) {
        if (!isPassing(err)) throw err;
        lost = err;
      }
      dead = alive ? 0 : dead + 1;
      if (dead >= MAX_DEAD_STREAMS) {
        if (lost instanceof KrovaError) throw lost;
        throw new GuestUnknownOutcomeError(id, "", "");
      }
      if (dead > 0) await sleep(dead * RETRY_WAIT_MS);
    }
  }

  /**
   * Run a command and wait for it. A string runs through the user's shell; an array is run
   * without a shell. A command that outlasts a token or a dropped connection is read again from
   * where it stopped, so output is neither lost nor repeated.
   */
  async run(command: string | readonly string[], options: GuestRunOptions = {}): Promise<GuestRunResult> {
    const body = commandBody(command, options);
    const { id } = body;
    options.onStart?.(id);
    const out = new Capture("stdout", options);
    const err = new Capture("stderr", options);
    const unknown = () => new GuestUnknownOutcomeError(id, out.text(), err.text(), attach);
    const started = Date.now();
    let exit: Exit | undefined;
    let attach: unknown;
    try {
      const response = await this.request("POST", "/exec", { json: body });
      for await (const f of frames(response)) {
        if (f.type === "exit") exit = { exitCode: f.exitCode ?? null, signal: f.signal ?? null };
        else if (f.type === "error" && (f.code === "token_expired" || f.code === "invalid_token")) this.#access = undefined;
        else if (f.type === "stdout" && f.data !== undefined) out.push(fromBase64(f.data));
        else if (f.type === "stderr" && f.data !== undefined) err.push(fromBase64(f.data));
      }
      if (!exit) attach = new KrovaError("The output stream ended without an exit status.", { status: 0 });
    } catch (error) {
      // Our own id already exists only when a try that was refused for its token started it.
      const ours = options.id === undefined && error instanceof KrovaError && error.code === "process_exists";
      if (!ours && !hasCode(error, MAY_HAVE_RUN)) throw error;
      attach = error;
    }
    if (!exit) {
      const stop = new AbortController();
      const read = async (capture: Capture, stream: "stdout" | "stderr") => {
        const chunks = this.follow(id, stream, capture.received, true, stop.signal);
        for (;;) {
          const next = await chunks.next().catch((error: unknown) => {
            // The host answered that the daemon did not, and there is no such process: its own refusal.
            if (hasCode(attach, ["guest_exec_unavailable"]) && hasCode(error, ["not_found"])) throw attach;
            throw new GuestUnknownOutcomeError(id, out.text(), err.text(), error);
          });
          if (next.done) return next.value;
          if (stop.signal.aborted) return undefined;
          capture.push(next.value.data);
        }
      };
      try {
        [exit] = await Promise.all([read(out, "stdout"), read(err, "stderr")]);
      } finally {
        // One stream failing ends the other, so no callback runs after `run` has rejected.
        stop.abort();
      }
    }
    if (!exit) throw unknown();
    const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    if (exit.signal === "KILL" && Date.now() - started >= timeoutMs) {
      throw new GuestRunTimeoutError(timeoutMs, id, out.text(), err.text());
    }
    return {
      id,
      stdout: out.text(),
      stderr: err.text(),
      exitCode: exit.signal ? null : exit.exitCode,
      ...(exit.signal ? { signal: `SIG${exit.signal}` } : {}),
      truncated: out.truncated || err.truncated,
    };
  }
}
