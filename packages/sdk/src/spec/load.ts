import { readFileSync, realpathSync, statSync } from "node:fs";
import { basename, dirname, isAbsolute, relative, resolve as resolvePath } from "node:path";
import { MAX_SPEC_BYTES, parseSpecText } from "./parse.js";
import { type SpecFile, type SpecIssue, SpecError, type ValidatedSpec } from "./types.js";
import { validateSpec } from "./validate.js";

const MAX_EXTENDS_DEPTH = 3;
const MAX_BAKED_FILE_BYTES = 1024 * 1024;
const COMMAND_KEYS = new Set(["setup", "create", "start", "ready", "test"]);
const URL_LIKE = /^[A-Za-z][A-Za-z0-9+.-]*:/;

const isMap = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const fail = (path: string, message: string): never => {
  throw new SpecError([{ path, message }]);
};

export interface LoadSpecOptions {
  /** Warn about unknown keys instead of refusing them. */
  lenient?: boolean;
}

export interface LoadedSpec extends ValidatedSpec {
  /** The absolute path of the spec file. */
  file: string;
}

function readText(file: string): string {
  try {
    const size = statSync(file).size;
    if (size > MAX_SPEC_BYTES) fail("", `The spec file ${file} is too large: the limit is ${MAX_SPEC_BYTES / 1024} KB.`);
    return readFileSync(file, "utf8");
  } catch (err) {
    if (err instanceof SpecError) throw err;
    const code = (err as NodeJS.ErrnoException).code;
    return fail("", `Cannot read the spec file ${file}${code ? ` (${code})` : ""}.`);
  }
}

/** True when `child` is `dir` or inside it. Both are absolute and already resolved. */
function isInside(dir: string, child: string): boolean {
  const rel = relative(dir, child);
  return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel));
}

/**
 * The path a `from` names, made absolute, and refused unless it stays inside the folder of the
 * file that names it, also after symbolic links are followed. A spec can come from a cloned
 * repository, and `from: /home/me/.ssh/id_ed25519` would copy that file to the Cube. A file that
 * does not exist yet is checked by its spelling and checked again by whoever reads it.
 */
function confinedPath(from: string, dir: string, at: string): string {
  const lexical = resolvePath(dir, from);
  let realDir: string;
  try {
    realDir = realpathSync(dir);
  } catch {
    realDir = dir;
  }
  let real: string | undefined;
  try {
    real = realpathSync(lexical);
  } catch {
    real = undefined;
  }
  const outside =
    real !== undefined ? !isInside(realDir, real) : !isInside(dir, lexical) && !isInside(realDir, lexical);
  if (outside) {
    throw new SpecError([
      {
        path: at,
        message: `"${from}" is outside the folder of the spec file. A file to copy must be inside that folder (a symbolic link that leads out of it does not count). Put a copy there, or send the text as content.`,
      },
    ]);
  }
  return real ?? lexical;
}

/** Paths in a file are relative to that file; make them absolute so a merge of several files is unambiguous. */
function absolutizePaths(raw: Record<string, unknown>, dir: string): void {
  if (Array.isArray(raw.files)) {
    raw.files.forEach((f, i) => {
      if (isMap(f) && typeof f.from === "string") f.from = confinedPath(f.from, dir, `/files/${i}/from`);
    });
  }
  if (isMap(raw.secrets)) {
    for (const def of Object.values(raw.secrets)) {
      if (isMap(def) && typeof def.from === "string" && def.from.startsWith("file:")) {
        const p = def.from.slice(5);
        if (!isAbsolute(p)) def.from = `file:${resolvePath(dir, p)}`;
      }
    }
  }
}

function merge(base: Record<string, unknown>, over: Record<string, unknown>, top: boolean): Record<string, unknown> {
  const out = new Map<string, unknown>(Object.entries(base));
  for (const [key, value] of Object.entries(over)) {
    const current = out.get(key);
    // Maps merge per key; lists, scalars and commands replace.
    if (isMap(current) && isMap(value) && !(top && COMMAND_KEYS.has(key))) out.set(key, merge(current, value, false));
    else out.set(key, value);
  }
  return Object.fromEntries(out);
}

function loadRaw(file: string, depth: number, seen: readonly string[]): Record<string, unknown> {
  const raw = parseSpecText(readText(file));
  if (!isMap(raw)) return fail("", `The spec file ${file} must be a map of keys.`);
  absolutizePaths(raw, dirname(file));
  const ext = raw.extends;
  if (ext === undefined) return raw;
  if (typeof ext !== "string" || ext === "") return fail("/extends", "must be a path to a spec file");
  if (URL_LIKE.test(ext) && !/^[A-Za-z]:[\\/]/.test(ext)) return fail("/extends", "extends takes a local path, not a URL");
  if (depth + 1 > MAX_EXTENDS_DEPTH) return fail("/extends", `extends is nested more than ${MAX_EXTENDS_DEPTH} levels`);
  const baseFile = resolvePath(dirname(file), ext);
  if (seen.includes(baseFile)) return fail("/extends", `extends has a cycle: ${[...seen, baseFile].join(" -> ")}`);
  const base = loadRaw(baseFile, depth + 1, [...seen, baseFile]);
  const own = Object.fromEntries(Object.entries(raw).filter(([key]) => key !== "extends"));
  return merge(base, own, true);
}

/** A name for a spec that has none: the folder it is in, cleaned to the characters a name allows. */
function folderName(file: string): string {
  const cleaned = basename(dirname(file))
    .replace(/[^A-Za-z0-9._-]+/g, "-")
    .slice(0, 63)
    .replace(/^[^A-Za-z0-9]+|[^A-Za-z0-9]+$/g, "");
  return cleaned;
}

/**
 * Read and check a spec file (YAML or JSON), following `extends` up to three levels. Strict
 * unless `lenient`. Paths for `files[].from` and `secrets.*.from: file:` come back absolute.
 * Throws {@link SpecError}.
 */
export function loadSpecFile(path: string, options: LoadSpecOptions = {}): LoadedSpec {
  const file = resolvePath(path);
  const merged = loadRaw(file, 0, [file]);
  delete merged.extends;
  const { spec, warnings } = validateSpec(merged, { lenient: options.lenient === true, defaultName: folderName(file) });
  return { spec, warnings, file };
}

/** The bytes of a file named by `from`, for hashing or copying. At most 1 MB. */
export function readBakedFile(file: Partial<SpecFile>): Uint8Array {
  const from = file.from;
  if (from === undefined) throw new SpecError([{ path: "/files", message: "A file has neither content nor from." }]);
  try {
    if (statSync(from).size > MAX_BAKED_FILE_BYTES) {
      throw new SpecError([{ path: "/files", message: `The file ${from} is over the 1 MB limit.` }]);
    }
    return readFileSync(from);
  } catch (err) {
    if (err instanceof SpecError) throw err;
    return fail("/files", `Cannot read the file ${from}.`);
  }
}

/**
 * Refuse the parts of a spec that read this machine, for a spec that a model wrote (for
 * example over MCP): extends, `files[].from`, `file:` secrets and `sync`. A model that could
 * name a local path could read any file the server can.
 */
export function assertRemoteSafeSpec(raw: unknown): void {
  if (!isMap(raw)) return;
  const issues: SpecIssue[] = [];
  if (raw.extends !== undefined) issues.push({ path: "/extends", message: "extends reads a file on this machine and is not available here. Send the whole spec." });
  if (raw.sync !== undefined) issues.push({ path: "/sync", message: "sync copies a folder from this machine and is not available here." });
  if (Array.isArray(raw.files)) {
    raw.files.forEach((f, i) => {
      if (isMap(f) && f.from !== undefined) {
        issues.push({ path: `/files/${i}/from`, message: "from reads a file on this machine and is not available here. Send the text as content." });
      }
    });
  }
  if (isMap(raw.secrets)) {
    for (const [name, def] of Object.entries(raw.secrets)) {
      if (isMap(def) && typeof def.from === "string" && def.from.startsWith("file:")) {
        issues.push({ path: `/secrets/${name}/from`, message: "file: reads a file on this machine and is not available here." });
      }
    }
  }
  if (issues.length > 0) throw new SpecError(issues);
}
