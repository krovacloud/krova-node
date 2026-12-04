import { closeSync, openSync, readSync } from "node:fs";
import { open } from "node:fs/promises";

import { KrovaError } from "@krovacloud/sdk";

// A `.cube` archive is a plain (uncompressed) USTAR tar written by krova-cloud's
// lib/storage/cube-archive/host-build.ts: manifest.json first, then
// rootfs.ext4.zst, then checksums.txt. The dashboard reads the manifest out of
// the first bytes of the file before it uploads anything, and so does this.

const TAR_BLOCK = 512;
/** How much of the file is read to find the manifest: far more than any manifest needs. */
const MAX_READ_BYTES = 256 * 1024;
/** The server rejects a manifest bigger than this. */
const MAX_MANIFEST_BYTES = 64 * 1024;
const CUBE_FORMAT = "krova-cube-v1";

/** The parts of manifest.json the CLI uses. */
export interface CubeManifest {
  format: string;
  config: {
    vcpus: number;
    ramMb: number;
    diskLimitGb: number;
    imageId: string;
    userData: string | null;
  };
  source: { cubeId: string; cubeName: string; spaceId: string };
}

const UNPRINTABLE = new RegExp("[\\p{Cc}\\u2028\\u2029\\u202A-\\u202E\\u2066-\\u2069]", "gu");

/**
 * Text taken from a file, as it is safe to show on a terminal: in double
 * quotes, cut to `max` characters, with every control character (ESC, newline,
 * the C1 controls), line separator and bidi control written as `\uXXXX`. An
 * archive is data from outside, and its names must not move the cursor, clear
 * the screen or hide text.
 */
export function printable(text: string, max = 80): string {
  const chars = [...text];
  const shown = chars.slice(0, max).join("").replace(UNPRINTABLE, (c) => `\\u${(c.codePointAt(0) ?? 0).toString(16).padStart(4, "0")}`);
  return `"${shown}${chars.length > max ? "..." : ""}"`;
}

function tarString(view: Buffer, offset: number, max: number): string {
  let end = offset;
  const limit = Math.min(offset + max, view.length);
  while (end < limit && view[end] !== 0) end++;
  return view.toString("utf8", offset, end);
}

/** Read a Cube's configuration out of a `.cube` file, without reading the rest of it. */
export function readCubeManifest(path: string): CubeManifest {
  let head: Buffer;
  try {
    const fd = openSync(path, "r");
    try {
      const buffer = Buffer.alloc(MAX_READ_BYTES);
      const read = readSync(fd, buffer, 0, MAX_READ_BYTES, 0);
      head = buffer.subarray(0, read);
    } finally {
      closeSync(fd);
    }
  } catch (err) {
    throw new Error(`cannot read ${path} (${err instanceof Error ? err.message : String(err)})`);
  }
  if (head.length < TAR_BLOCK) throw new Error(`${path} is too small to be a .cube archive`);

  const name = tarString(head, 0, 100);
  if (name !== "manifest.json") {
    throw new Error(`${path} is not a .cube archive: expected the first entry to be "manifest.json", got ${printable(name)}`);
  }
  if (!tarString(head, 257, 6).startsWith("ustar")) {
    throw new Error(`${path} is not a USTAR tar archive, so it is not a .cube file`);
  }
  const sizeField = tarString(head, 124, 12);
  const size = Number.parseInt(sizeField.trim(), 8);
  if (!Number.isFinite(size) || size <= 0) throw new Error(`${path}: invalid manifest.json size in the tar header (${printable(sizeField)})`);
  if (size > MAX_MANIFEST_BYTES) throw new Error(`${path}: manifest.json is ${size} bytes; the most allowed is ${MAX_MANIFEST_BYTES}`);
  if (TAR_BLOCK + size > head.length) throw new Error(`${path} is truncated: manifest.json runs past the end of the file`);

  let parsed: unknown;
  try {
    parsed = JSON.parse(head.toString("utf8", TAR_BLOCK, TAR_BLOCK + size));
  } catch (err) {
    throw new Error(`${path}: manifest.json is not valid JSON (${printable(err instanceof Error ? err.message : String(err), 200)})`);
  }

  const m = parsed as Partial<CubeManifest> | null;
  if (
    !m ||
    typeof m.format !== "string" ||
    !m.source ||
    typeof m.source.cubeName !== "string" ||
    !m.config ||
    typeof m.config.vcpus !== "number" ||
    typeof m.config.ramMb !== "number" ||
    typeof m.config.diskLimitGb !== "number" ||
    typeof m.config.imageId !== "string"
  ) {
    throw new Error(`${path}: manifest.json is missing one or more required fields (format, source, config)`);
  }
  if (m.format !== CUBE_FORMAT) {
    throw new Error(`${path}: unsupported .cube format ${printable(m.format)} (this CLI reads "${CUBE_FORMAT}")`);
  }
  return {
    format: m.format,
    config: {
      vcpus: m.config.vcpus,
      ramMb: m.config.ramMb,
      diskLimitGb: m.config.diskLimitGb,
      imageId: m.config.imageId,
      userData: typeof m.config.userData === "string" ? m.config.userData : null,
    },
    source: { cubeId: m.source.cubeId, cubeName: m.source.cubeName, spaceId: m.source.spaceId },
  };
}

// ── What `complete` accepts ─────────────────────────────────────────────────

// `POST .../imports/{id}/complete` rejects a configuration outside the
// platform's hardware ranges (krova-cloud config/platform.ts: CPU_OPTIONS,
// RAM_OPTIONS, DISK_OPTIONS, checked in the complete route) or with an image the
// platform does not offer, and it does so only AFTER the whole archive is
// uploaded. The CLI checks the same things first so a bad value costs nothing.
// The API stays the authority: these mirror its ranges, and a change there that
// is not made here only moves the refusal back to after the upload.
const VCPU_RANGE = { min: 1, max: 32 };
const RAM_MB_RANGE = { min: 1024, max: 131_072, step: 1024 };
const DISK_GB_RANGE = { min: 5, max: 64_000, step: 5 };

/** Which of the values came from a flag rather than the archive, so the message can name the right fix. */
export interface ImportConfigSource {
  vcpu: boolean;
  ram: boolean;
  disk: boolean;
}

/** Throw, naming the flag to change, when the vCPU count, RAM or disk is one `complete` would refuse. */
export function assertHardwareImportable(
  config: { vcpus: number; ramMb: number; diskLimitGb: number },
  fromFlag: ImportConfigSource,
): void {
  const inRange = (n: number, r: { min: number; max: number; step?: number }) =>
    Number.isFinite(n) && n >= r.min && n <= r.max && (r.step === undefined || Number.isInteger((n - r.min) / r.step));
  if (!inRange(config.vcpus, VCPU_RANGE)) {
    throw new Error(
      fromFlag.vcpu
        ? `--vcpu must be from ${VCPU_RANGE.min} to ${VCPU_RANGE.max}`
        : `the archive's vCPU count (${config.vcpus}) is outside ${VCPU_RANGE.min} to ${VCPU_RANGE.max}; pass --vcpu <n> to import it with another count`,
    );
  }
  if (!inRange(config.ramMb, RAM_MB_RANGE)) {
    const range = `from ${RAM_MB_RANGE.min / 1024} to ${RAM_MB_RANGE.max / 1024}`;
    throw new Error(
      fromFlag.ram
        ? `--ram must be a whole number of GB ${range}`
        : `the archive's RAM (${config.ramMb} MB) is not a whole number of GB ${range}; pass --ram <gb> to import it with another size`,
    );
  }
  if (!inRange(config.diskLimitGb, DISK_GB_RANGE)) {
    const range = `a multiple of ${DISK_GB_RANGE.step} GB from ${DISK_GB_RANGE.min} to ${DISK_GB_RANGE.max}`;
    throw new Error(
      fromFlag.disk
        ? `--disk must be ${range}`
        : `the archive's disk (${config.diskLimitGb} GB) is not ${range}; pass --disk <gb> to import it with another size (a disk can only grow)`,
    );
  }
}

/**
 * A warning when `imageId` is not in the image list (`ids`), or undefined when it is. It is only a warning:
 * `GET /images` lists the built images, `complete` accepts any image the platform knows, and an import brings
 * its own root filesystem, so the list cannot say the import will be refused.
 */
export function imageNotListedWarning(imageId: string, ids: readonly string[], fromFlag: boolean): string | undefined {
  if (ids.includes(imageId)) return undefined;
  const what = fromFlag ? `--image ${printable(imageId)}` : `image ${printable(imageId)}`;
  return `warning: ${what} is not in the image list (\`krova images\`); continuing, the API checks it when the import is completed${
    fromFlag ? "" : ", and --image <slug> picks another one"
  }`;
}

// ── Upload ──────────────────────────────────────────────────────────────────

export interface UploadPart {
  partNumber: number;
  url: string;
}

export interface UploadedPart {
  partNumber: number;
  etag: string;
}

export interface UploadOptions {
  file: string;
  fileSize: number;
  parts: UploadPart[];
  chunkSizeBytes: number;
  /** Parts in flight at once. */
  parallelism?: number;
  /** Called after each part with the bytes sent so far. */
  onProgress?: (bytesSent: number, totalBytes: number) => void;
  /** How long one attempt at one part may take before it is abandoned and retried. */
  partTimeoutMs?: number;
  /** Aborting stops the upload: parts in flight are cut off, no new part starts, and `uploadParts` throws. */
  signal?: AbortSignal;
  /** Injectable for tests. */
  fetchImpl?: typeof fetch;
  sleep?: (ms: number) => Promise<void>;
}

/** Product behavior: a part is tried this many times when the storage answers 5xx, the connection drops or it stops answering. */
const PART_ATTEMPTS = 3;
/** Product behavior: one 8 MB part gets five minutes an attempt, enough for a slow link and short enough to notice a dead one. */
const DEFAULT_PART_TIMEOUT_MS = 5 * 60_000;
const PART_RETRY_DELAYS_MS = [500, 1500];
const DEFAULT_PARALLELISM = 4;

const realSleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

/**
 * Upload every part to its presigned URL, a few at a time, and return the
 * part numbers with their ETags in part order. Each part is read from the file
 * when its turn comes, so the file is never held in memory whole. The first
 * part that cannot be uploaded stops the rest and throws.
 */
export async function uploadParts(o: UploadOptions): Promise<UploadedPart[]> {
  const doFetch = o.fetchImpl ?? fetch;
  const sleep = o.sleep ?? realSleep;
  const partTimeoutMs = o.partTimeoutMs ?? DEFAULT_PART_TIMEOUT_MS;
  const handle = await open(o.file, "r");
  const results = new Array<UploadedPart>(o.parts.length);
  let next = 0;
  let sent = 0;
  let failure: unknown;

  const readChunk = async (start: number, end: number): Promise<Buffer> => {
    const buf = Buffer.allocUnsafe(end - start);
    let filled = 0;
    while (filled < buf.length) {
      const { bytesRead } = await handle.read(buf, filled, buf.length - filled, start + filled);
      if (bytesRead === 0) throw new Error(`${o.file} ended early: it is shorter than it was when the upload started`);
      filled += bytesRead;
    }
    return buf;
  };

  const sendPart = async (part: UploadPart, body: Buffer): Promise<string> => {
    let lastError: Error | undefined;
    for (let attempt = 1; attempt <= PART_ATTEMPTS; attempt++) {
      try {
        // Every attempt has its own deadline, so a connection that stops answering fails and is retried instead of hanging the upload.
        const attemptSignal = o.signal ? AbortSignal.any([AbortSignal.timeout(partTimeoutMs), o.signal]) : AbortSignal.timeout(partTimeoutMs);
        const resp = await doFetch(part.url, { method: "PUT", body, redirect: "manual", signal: attemptSignal });
        if (resp.ok) {
          const etag = resp.headers.get("etag");
          if (!etag) {
            throw new NoRetry(`part ${part.partNumber} returned no ETag header: the storage bucket does not expose it, so the upload cannot be completed. Contact support`);
          }
          return etag.replace(/"/g, "");
        }
        lastError = new Error(`part ${part.partNumber} failed: HTTP ${resp.status}`);
        // A 4xx (an expired or refused URL) will not get better by asking again.
        if (resp.status < 500) throw new NoRetry(lastError.message);
      } catch (err) {
        if (err instanceof NoRetry) throw new Error(err.message);
        if (o.signal?.aborted) throw new Error("the upload was interrupted");
        const reason =
          err instanceof Error && err.name === "TimeoutError" ? `no answer after ${partTimeoutMs / 1000}s` : err instanceof Error ? err.message : String(err);
        lastError = new Error(`part ${part.partNumber} failed: ${reason}`);
      }
      if (attempt < PART_ATTEMPTS) await sleep(PART_RETRY_DELAYS_MS[attempt - 1] ?? 1500);
    }
    throw lastError ?? new Error(`part ${part.partNumber} failed`);
  };

  const worker = async (): Promise<void> => {
    while (failure === undefined) {
      if (o.signal?.aborted) {
        failure ??= new Error("the upload was interrupted");
        return;
      }
      const idx = next++;
      const part = o.parts[idx];
      if (!part) return;
      try {
        const start = (part.partNumber - 1) * o.chunkSizeBytes;
        const end = Math.min(start + o.chunkSizeBytes, o.fileSize);
        const etag = await sendPart(part, await readChunk(start, end));
        results[idx] = { partNumber: part.partNumber, etag };
        sent += end - start;
        o.onProgress?.(sent, o.fileSize);
      } catch (err) {
        failure ??= err;
        return;
      }
    }
  };

  try {
    await Promise.all(Array.from({ length: Math.min(o.parallelism ?? DEFAULT_PARALLELISM, o.parts.length) }, worker));
  } finally {
    await handle.close();
  }
  // An abort that came after the last part finished still counts: the caller asked for the upload to stop.
  if (failure === undefined && o.signal?.aborted) failure = new Error("the upload was interrupted");
  if (failure !== undefined) throw failure;
  return [...results].sort((a, b) => a.partNumber - b.partNumber);
}

/** An error that retrying will not fix. */
class NoRetry extends Error {}

// ── Completing the import ───────────────────────────────────────────────────

/** Product behavior: `complete` is tried this many times in all when the API answers 429 or 5xx. */
const COMPLETE_ATTEMPTS = 3;
const COMPLETE_BACKOFF_MS = [500, 1000];
/** A server-sent Retry-After is honored up to this long, so a bad value cannot park the CLI. */
const COMPLETE_MAX_WAIT_MS = 10_000;

/** A Retry-After header as milliseconds: delta-seconds or an HTTP date. Undefined when absent or unreadable. */
function retryAfterMs(value: string | null | undefined): number | undefined {
  if (!value) return undefined;
  const secs = Number(value);
  if (Number.isFinite(secs) && secs >= 0) return secs * 1000;
  const at = Date.parse(value);
  return Number.isNaN(at) ? undefined : Math.max(0, at - Date.now());
}

export interface RetryCompleteOptions {
  /** Injectable for tests. */
  sleep?: (ms: number) => Promise<void>;
}

/**
 * Run `complete`, trying again when the API answers 429 or 5xx (or the connection fails before any answer),
 * up to three tries in all. A Retry-After header sets the wait, else it backs off. Any other error, such as a
 * 400 for a value the API does not accept, or a dropped connection (the API may have got the request), is
 * thrown at once. The caller should use a client with its own retries off, so the three tries are the only ones.
 */
export async function retryComplete<T>(attempt: () => Promise<T>, o: RetryCompleteOptions = {}): Promise<T> {
  const sleep = o.sleep ?? realSleep;
  for (let n = 1; ; n++) {
    try {
      return await attempt();
    } catch (err) {
      // Only an answer of 429 or 5xx is retried. A dropped connection is not: the API may have received the request.
      if (!(err instanceof KrovaError) || !(err.status === 429 || err.status >= 500) || n >= COMPLETE_ATTEMPTS) throw err;
      const wait = retryAfterMs(err.response?.headers.get("retry-after"));
      await sleep(Math.min(wait ?? COMPLETE_BACKOFF_MS[n - 1] ?? 1000, COMPLETE_MAX_WAIT_MS));
    }
  }
}

// ── Waiting for the import ──────────────────────────────────────────────────

export interface ImportState {
  id: string;
  status: string;
  cubeId: string | null;
  error: string | null;
}

/** What to do when the finish step ended without a clear success: go on as if it had succeeded, or stop with this message. */
export type FinishOutcome = { kind: "continue"; cubeId: string; status: string } | { kind: "stop"; message: string };

/**
 * The API claims the import and then assembles the parts before it answers `complete`, so an edge timeout
 * (502, 524) or a dropped connection can cut off the answer to a finish step that worked. The retry then gets 409
 * ("Import is not in uploading state"), or every try ends in 5xx, or the connection fails. None of that proves the
 * import failed. `ended` says how the finish step ended (for the message), and the import is asked for its real
 * status: provisioning or complete means it went through, failed or expired is reported with the server's reason,
 * and anything else is reported as it is. Starting a new import is only ever advised for an import that has
 * ended, never for one that is progressing or whose status is unknown, since that would make a second Cube and
 * bill twice.
 */
export async function resolveFinishOutcome(importId: string, ended: string, get: () => Promise<ImportState>): Promise<FinishOutcome> {
  let state: ImportState;
  try {
    state = await get();
  } catch (err) {
    const reason = err instanceof Error ? err.message : String(err);
    return {
      kind: "stop",
      message: `The finish step of import ${importId} ended with ${ended}, which can also mean the import went through, and its status could not be read (${reason}). Do not start a new import yet: look at it with \`krova imports get ${importId}\` first.`,
    };
  }
  const id = state.id || importId;
  if (state.status === "provisioning" || state.status === "complete") {
    if (state.cubeId) return { kind: "continue", cubeId: state.cubeId, status: state.status };
    return {
      kind: "stop",
      message: `Import ${id} is ${state.status}, but the API gave no Cube ID for it yet. Do not start a new import: look at it with \`krova imports get ${id}\`.`,
    };
  }
  if (state.status === "failed") {
    return { kind: "stop", message: `import ${id} failed: ${state.error ?? "no reason given"}. To import the file, start a new \`krova cubes import\`.` };
  }
  if (state.status === "expired") {
    return { kind: "stop", message: `import ${id} expired${state.error ? `: ${state.error}` : ""}. To import the file, start a new \`krova cubes import\`.` };
  }
  return {
    kind: "stop",
    message: `Import ${id} is ${state.status}: the finish step ended with ${ended}. Do not start a new import while it is in progress: follow it with \`krova imports get ${id}\`.`,
  };
}

export interface WaitForImportOptions {
  /** One look at the import. */
  get: () => Promise<ImportState>;
  timeoutS: number;
  intervalMs?: number;
  /** Called after every look, with the status and the seconds waited so far. */
  onPoll?: (status: string, elapsedS: number) => void;
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
}

/** Product behavior: how often the CLI asks the API while an import provisions. */
export const IMPORT_POLL_MS = 3000;
/** The dashboard gives an import 40 minutes to provision. */
export const DEFAULT_IMPORT_WAIT_TIMEOUT_S = 2400;
const MAX_POLL_FAILURES = 3;

/**
 * Poll an import until it is `complete`. Rejects with the import's own error
 * when it ends `failed` or `expired`, and on a timeout. A few failed polls in a
 * row (a dropped connection, a 5xx) are ridden out.
 */
export async function waitForImport(o: WaitForImportOptions): Promise<ImportState> {
  const interval = o.intervalMs ?? IMPORT_POLL_MS;
  const sleep = o.sleep ?? realSleep;
  const now = o.now ?? Date.now;
  const start = now();
  const deadline = start + o.timeoutS * 1000;
  let last = "unknown";
  let lastId = "";
  let failures = 0;
  for (;;) {
    let state: ImportState | undefined;
    try {
      state = await o.get();
      failures = 0;
    } catch (err) {
      const transient = !(err instanceof KrovaError) || err.status >= 500;
      if (!transient || ++failures >= MAX_POLL_FAILURES) throw err;
    }
    if (state) {
      last = state.status;
      lastId = state.id;
      o.onPoll?.(last, Math.floor((now() - start) / 1000));
      if (last === "complete") return state;
      if (last === "failed") throw new Error(`import ${state.id} failed: ${state.error ?? "no reason given"}`);
      if (last === "expired") throw new Error(`import ${state.id} expired${state.error ? `: ${state.error}` : ""}`);
    }
    const left = deadline - now();
    if (left <= 0) {
      throw new Error(`timed out after ${o.timeoutS}s waiting for import ${lastId} (last status: ${last})`);
    }
    await sleep(Math.min(interval, left));
  }
}
