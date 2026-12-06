import { createHash } from "node:crypto";
import type { SandboxSpec, SpecFile } from "./types.js";

/** Prefix of the current hash algorithm. A new algorithm gets a new prefix. */
export const HASH_PREFIX = "h1";

function compareCodePoints(a: string, b: string): number {
  const x = Array.from(a, (c) => c.codePointAt(0) as number);
  const y = Array.from(b, (c) => c.codePointAt(0) as number);
  const n = Math.min(x.length, y.length);
  for (let i = 0; i < n; i++) {
    const d = (x[i] as number) - (y[i] as number);
    if (d !== 0) return d;
  }
  return x.length - y.length;
}

/**
 * The canonical JSON of a value: map keys sorted by Unicode code point, no whitespace, strings
 * escaped as JSON requires and no more, and integers only. Node and Python must write the same
 * text for the same value; the cases in `spec/vectors.json` pin it.
 */
export function canonicalJson(value: unknown): string {
  if (value === null) return "null";
  switch (typeof value) {
    case "boolean":
      return value ? "true" : "false";
    case "string":
      return JSON.stringify(value);
    case "number":
      if (!Number.isSafeInteger(value)) throw new TypeError(`Canonical JSON takes integers only; got ${String(value)}, which is not an integer.`);
      return String(value);
    case "object": {
      if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
      const entries = Object.entries(value as Record<string, unknown>).sort(([a], [b]) => compareCodePoints(a, b));
      return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${canonicalJson(v)}`).join(",")}}`;
    }
    default:
      throw new TypeError(`Canonical JSON cannot hold a value of type ${typeof value}.`);
  }
}

/** The bytes of a baked file that is read from disk (`from`). */
export type ReadSpecFile = (file: SpecFile) => Uint8Array;

/**
 * The inputs that decide what a template holds, as the `h1` rule defines them. `readFile` gives
 * the bytes of a baked file that has `from`; a file with `content` needs no reader.
 */
export function hashInputs(spec: SandboxSpec, readFile?: ReadSpecFile): Record<string, unknown> {
  if (spec.image === undefined) {
    throw new TypeError("A spec that uses a template has no setup hash: the template already holds its setup.");
  }
  const inputs: Record<string, unknown> = {
    version: spec.version,
    image: spec.image,
    resources: { diskGb: spec.resources.diskGb },
  };
  if (Object.keys(spec.setupEnv).length > 0) inputs.setupEnv = spec.setupEnv;
  const baked = spec.files.filter((f) => f.phase === "setup");
  if (baked.length > 0) {
    inputs.files = baked.map((f) => {
      let bytes: Uint8Array;
      if (f.content !== undefined) bytes = Buffer.from(f.content, "utf8");
      else if (readFile) bytes = readFile(f);
      else throw new TypeError(`The bytes of the baked file ${String(f.from)} are needed to hash the spec.`);
      return { path: f.path, mode: f.mode, sha256: createHash("sha256").update(bytes).digest("hex") };
    });
  }
  if (spec.setup !== undefined) inputs.setup = spec.setup;
  return inputs;
}

/** The template hash of a spec: `h1-` and 32 hex digits. */
export function specHash(spec: SandboxSpec, readFile?: ReadSpecFile): string {
  const text = canonicalJson(hashInputs(spec, readFile));
  return `${HASH_PREFIX}-${createHash("sha256").update(text, "utf8").digest("hex").slice(0, 32)}`;
}
