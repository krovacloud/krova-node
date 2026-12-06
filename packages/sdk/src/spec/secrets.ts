import { readFileSync } from "node:fs";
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
  const values: Record<string, string> = {};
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
        const text = readFileSync(path, "utf8");
        value = text.endsWith("\n") ? text.slice(0, -1) : text;
      } catch {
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

/**
 * A function that replaces each secret value in a text with `***`, as a last guard on output a
 * person or a model will read. It is best effort: it cannot see a value that a command has
 * changed (encoded, split, or cut). Values under 4 characters are left alone so that a short one
 * does not garble the text. The shell-quoted spelling of a value is masked too.
 */
export function maskSecrets(values: readonly string[]): (text: string) => string {
  const forms = new Set<string>();
  for (const v of values) {
    if (v.length < 4) continue;
    forms.add(v);
    forms.add(v.replaceAll("'", `'\\''`));
  }
  const sorted = [...forms].sort((a, b) => b.length - a.length);
  if (sorted.length === 0) return (text) => text;
  return (text) => {
    let out = text;
    for (const form of sorted) out = out.split(form).join("***");
    return out;
  };
}
