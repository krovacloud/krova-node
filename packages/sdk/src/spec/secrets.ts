import { readFileSync, statSync } from "node:fs";
import { assertEnvName, shellQuote } from "../ssh.js";
import type { ResolvedSecret } from "./types.js";

const MAX_SECRET_BYTES = 4096;
const MAX_SECRETS_TOTAL_BYTES = 32 * 1024;
const ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;

/** Thrown when a secret cannot be read. The message names secrets and where they come from, never a value. */
export class SecretsError extends Error {
  /** The required secrets that have no value. */
  readonly missing: string[];

  constructor(message: string, missing: string[] = []) {
    super(message);
    this.name = "SecretsError";
    this.missing = missing;
  }
}

export interface ResolveSecretsOptions {
  /** Where `from: NAME` is read. Default `process.env`. */
  env?: Readonly<Record<string, string | undefined>>;
  /**
   * When set, only these environment variable names may be read. For a caller that takes the spec
   * from a model, such as the MCP server: the model must not choose which of the server's
   * variables get copied to a Cube. Names that start with KROVA_ are never read either way.
   */
  allowedEnv?: ReadonlySet<string>;
  /** Allow `from: file:<path>`. Default true. */
  allowFiles?: boolean;
}

export interface ResolvedSecrets {
  values: Record<string, string>;
  /** Optional secrets that had no value. */
  skipped: string[];
  /** Required secrets that had no value. Always empty on return: a missing one throws. */
  missing: string[];
}

function describeSource(from: string): string {
  return from.startsWith("file:") ? `file ${from.slice(5)}` : `environment variable ${from}`;
}

/**
 * Read the values of the secrets a spec names, from this machine. A missing required secret
 * throws {@link SecretsError} listing all of them, so a caller can stop before any API call.
 * A value is at most 4096 bytes with no NUL byte, and all together at most 32 KB. One trailing
 * newline of a file is dropped.
 */
export function resolveSecrets(declared: readonly ResolvedSecret[], options: ResolveSecretsOptions = {}): ResolvedSecrets {
  const env = options.env ?? process.env;
  // No prototype: a secret named toString or __proto__ must be a plain entry, not a lookup that always hits.
  const values: Record<string, string> = Object.create(null) as Record<string, string>;
  const skipped: string[] = [];
  const missing: string[] = [];
  const missingText: string[] = [];
  let total = 0;

  for (const secret of declared) {
    let value: string | undefined;
    const { from } = secret;
    if (from.startsWith("file:")) {
      if (options.allowFiles === false) {
        throw new SecretsError(`Secret ${secret.name}: files are not allowed as a source here. Use an environment variable the operator has allowed.`);
      }
      const path = from.slice(5);
      try {
        // Check the size before reading, so a huge file cannot be loaded into memory first. One
        // extra byte is allowed for the trailing newline, which is dropped.
        if (statSync(path).size > MAX_SECRET_BYTES + 1) throw new SecretsError(`Secret ${secret.name} is over the limit of ${MAX_SECRET_BYTES} bytes.`);
        const text = readFileSync(path, "utf8");
        value = text.endsWith("\n") ? text.slice(0, -1) : text;
      } catch (err) {
        if (err instanceof SecretsError) throw err;
        throw new SecretsError(`Secret ${secret.name}: cannot read the file ${path}.`);
      }
    } else {
      if (!ENV_NAME.test(from)) {
        throw new SecretsError(`Secret ${secret.name}: "from" must be an environment variable name or file:<path>.`);
      }
      if (from.startsWith("KROVA_") || (options.allowedEnv !== undefined && !options.allowedEnv.has(from))) {
        throw new SecretsError(`Secret ${secret.name}: reading the environment variable ${from} is not allowed here.`);
      }
      value = env[from];
    }
    if (value === undefined || value === "") {
      if (secret.required) {
        missing.push(secret.name);
        missingText.push(`${secret.name} (${describeSource(from)})`);
      } else skipped.push(secret.name);
      continue;
    }
    if (value.includes("\0")) throw new SecretsError(`Secret ${secret.name} contains a NUL byte, which a shell file cannot hold.`);
    const size = Buffer.byteLength(value, "utf8");
    if (size > MAX_SECRET_BYTES) throw new SecretsError(`Secret ${secret.name} is over the limit of ${MAX_SECRET_BYTES} bytes.`);
    total += size;
    values[secret.name] = value;
  }
  if (missing.length > 0) {
    throw new SecretsError(
      `Required secrets have no value: ${missingText.join(", ")}. Set them, or mark them required: false in the spec. Nothing was created.`,
      missing,
    );
  }
  if (total > MAX_SECRETS_TOTAL_BYTES) throw new SecretsError("The secrets are over the limit of 32 KB in total.");
  assertMaskable(values);
  return { values, skipped, missing };
}

/**
 * The text of a file of `NAME='value'` lines that a shell can source. Values are quoted by the
 * same function the SDK uses for commands, so nothing in a value is interpreted.
 */
export function renderEnvFile(vars: Readonly<Record<string, string>>): string {
  const names = Object.keys(vars).sort();
  for (const name of names) assertEnvName(name);
  return names.map((name) => `${name}=${shellQuote(vars[name] as string)}\n`).join("");
}

/** Output that arrives in pieces, masked as it comes. Call `flush` once at the end. */
export interface StreamMasker {
  push(chunk: string): string;
  flush(): string;
}

/** A masking function that can also mask a stream, where a value may be split across chunks. */
export interface Masker {
  (text: string): string;
  stream(): StreamMasker;
}

/** The shortest secret that can be masked without garbling ordinary text. */
export const MIN_SECRET_LENGTH = 4;

/** Refuse a secret that is too short to mask. The message names the secret and never its value. */
export function assertMaskable(values: Readonly<Record<string, string>>): void {
  const short = Object.keys(values).filter((name) => (values[name] as string).length < MIN_SECRET_LENGTH);
  if (short.length > 0) {
    throw new SecretsError(
      `Secret ${short.join(", ")} is shorter than ${MIN_SECRET_LENGTH} characters. A value that short cannot be kept out of command output, so it is refused. Use a longer value.`,
    );
  }
}

/** The spellings of one value that command output could carry. */
function formsOf(value: string): string[] {
  const forms = [value, value.replaceAll("'", `'\\''`)]; // as written, and as a shell quotes it
  const bytes = Buffer.from(value, "utf8");
  const b64 = bytes.toString("base64");
  forms.push(b64, b64.replace(/=+$/, ""), bytes.toString("base64url"));
  forms.push(encodeURIComponent(value), encodeURIComponent(value).toLowerCase());
  return forms.filter((f) => f.length > 0);
}

/**
 * A function that replaces each secret value in a text with `***`, as a last guard on output a
 * person or a model will read. It also masks the value as base64, base64url and URL-encoded text
 * and as a shell quotes it. It is best effort: it cannot see a value a command has otherwise
 * changed or cut. Callers refuse values under {@link MIN_SECRET_LENGTH} characters (see
 * {@link assertMaskable}). `.stream()` gives a masker for output that arrives in chunks: it holds
 * back the last (longest form - 1) characters so a value split across two chunks is still found.
 */
export function maskSecrets(values: readonly string[]): Masker {
  const unique = new Set<string>();
  for (const v of values) for (const f of formsOf(v)) unique.add(f);
  const forms = [...unique].sort((a, b) => b.length - a.length);
  const longest = forms[0]?.length ?? 0;

  const mask = ((text: string): string => {
    let out = text;
    for (const form of forms) out = out.split(form).join("***");
    return out;
  }) as Masker;

  mask.stream = (): StreamMasker => {
    if (forms.length === 0) return { push: (chunk) => chunk, flush: () => "" };
    let pending = "";
    // The leftmost match, longest at the same place.
    const firstMatch = (): { index: number; length: number } | undefined => {
      let best: { index: number; length: number } | undefined;
      for (const form of forms) {
        const index = pending.indexOf(form);
        if (index === -1) continue;
        if (best === undefined || index < best.index || (index === best.index && form.length > best.length)) {
          best = { index, length: form.length };
        }
      }
      return best;
    };
    const drain = (final: boolean): string => {
      let out = "";
      for (;;) {
        // A match that starts before `safe` has all of its characters in `pending`.
        const safe = final ? pending.length : Math.max(0, pending.length - (longest - 1));
        const hit = firstMatch();
        if (hit !== undefined && (final || hit.index < safe)) {
          out += `${pending.slice(0, hit.index)}***`;
          pending = pending.slice(hit.index + hit.length);
          continue;
        }
        out += pending.slice(0, safe);
        pending = pending.slice(safe);
        return out;
      }
    };
    return { push: (chunk) => ((pending += chunk), drain(false)), flush: () => drain(true) };
  };
  return mask;
}
