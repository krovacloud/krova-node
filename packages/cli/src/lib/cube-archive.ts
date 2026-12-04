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
    throw new Error(`${path} is not a .cube archive: expected the first entry to be "manifest.json", got "${name}"`);
  }
  if (!tarString(head, 257, 6).startsWith("ustar")) {
    throw new Error(`${path} is not a USTAR tar archive, so it is not a .cube file`);
  }
  const sizeField = tarString(head, 124, 12);
  const size = Number.parseInt(sizeField.trim(), 8);
  if (!Number.isFinite(size) || size <= 0) throw new Error(`${path}: invalid manifest.json size in the tar header ("${sizeField}")`);
  if (size > MAX_MANIFEST_BYTES) throw new Error(`${path}: manifest.json is ${size} bytes; the most allowed is ${MAX_MANIFEST_BYTES}`);
  if (TAR_BLOCK + size > head.length) throw new Error(`${path} is truncated: manifest.json runs past the end of the file`);

  let parsed: unknown;
  try {
    parsed = JSON.parse(head.toString("utf8", TAR_BLOCK, TAR_BLOCK + size));
  } catch (err) {
    throw new Error(`${path}: manifest.json is not valid JSON (${err instanceof Error ? err.message : String(err)})`);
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
    throw new Error(`${path}: unsupported .cube format "${m.format}" (this CLI reads "${CUBE_FORMAT}")`);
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
  /** Injectable for tests. */
  fetchImpl?: typeof fetch;
  sleep?: (ms: number) => Promise<void>;
}

/** Product behavior: a part is tried this many times when the storage answers 5xx or the connection drops. */
const PART_ATTEMPTS = 3;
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
        const resp = await doFetch(part.url, { method: "PUT", body, redirect: "manual" });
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
        lastError = new Error(`part ${part.partNumber} failed: ${err instanceof Error ? err.message : String(err)}`);
      }
      if (attempt < PART_ATTEMPTS) await sleep(PART_RETRY_DELAYS_MS[attempt - 1] ?? 1500);
    }
    throw lastError ?? new Error(`part ${part.partNumber} failed`);
  };

  const worker = async (): Promise<void> => {
    while (failure === undefined) {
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
  if (failure !== undefined) throw failure;
  return [...results].sort((a, b) => a.partNumber - b.partNumber);
}

/** An error that retrying will not fix. */
class NoRetry extends Error {}

// ── Waiting for the import ──────────────────────────────────────────────────

export interface ImportState {
  id: string;
  status: string;
  cubeId: string | null;
  error: string | null;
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
