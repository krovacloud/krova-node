/**
 * Local app-platform project config: `krova.toml` (or `krova.json`) in the
 * project directory, plus the `.env` and Git helpers `krova launch` reads.
 *
 * `krova.toml` holds only non-secret configuration:
 *
 *   app = "web"
 *   project = "default"
 *
 *   [source]
 *   type = "git"          # or type = "image"
 *   provider = "github"
 *   owner = "acme"
 *   repo = "site"
 *   ref = "main"
 *
 *   [env]                 # plain defaults; use .env or --env for secrets
 *   NODE_ENV = "production"
 *
 * The TOML reader is deliberately a small subset (top-level keys, `[source]`,
 * `[build]`, `[env]`, strings/booleans/numbers/arrays) so the CLI needs no new
 * dependency. Anything outside it is refused with the line number.
 */
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { basename, resolve } from "node:path";
import { spawnSync } from "node:child_process";

import type { AppSource } from "@krovacloud/sdk";

export interface KrovaBuildConfig {
  type?: string;
  dockerfile?: string;
  [key: string]: unknown;
}

export interface KrovaFileConfig {
  app?: string;
  project?: string;
  source?: AppSource;
  build?: KrovaBuildConfig;
  env?: Record<string, string>;
}

export interface LoadedKrovaConfig {
  path: string;
  format: "toml" | "json";
  config: KrovaFileConfig;
}

export const CONFIG_FILES = ["krova.toml", "krova.json"] as const;

type TomlValue = string | number | boolean | string[];

function stripComment(line: string): string {
  let quote: '"' | "'" | null = null;
  let escaped = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i]!;
    if (quote === '"') {
      if (escaped) escaped = false;
      else if (ch === "\\") escaped = true;
      else if (ch === '"') quote = null;
      continue;
    }
    if (quote === "'") {
      if (ch === "'") quote = null;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      continue;
    }
    if (ch === "#") return line.slice(0, i);
  }
  return line;
}

function parseTomlString(raw: string, lineNo: number): string {
  if (raw.startsWith('"')) {
    try {
      const parsed: unknown = JSON.parse(raw);
      if (typeof parsed !== "string") throw new Error("not a string");
      return parsed;
    } catch {
      throw new Error(`line ${lineNo}: invalid double-quoted string`);
    }
  }
  if (raw.startsWith("'")) {
    if (!raw.endsWith("'") || raw.length < 2) {
      throw new Error(`line ${lineNo}: unterminated literal string`);
    }
    return raw.slice(1, -1);
  }
  throw new Error(`line ${lineNo}: expected a quoted string`);
}

function parseTomlValue(raw: string, lineNo: number): TomlValue {
  const value = raw.trim();
  if (!value) throw new Error(`line ${lineNo}: missing value`);
  if (value.startsWith('"') || value.startsWith("'")) {
    return parseTomlString(value, lineNo);
  }
  if (value === "true") return true;
  if (value === "false") return false;
  if (/^-?\d+(?:\.\d+)?$/.test(value)) return Number(value);
  if (value.startsWith("[")) {
    if (!value.endsWith("]")) throw new Error(`line ${lineNo}: unterminated array`);
    const inner = value.slice(1, -1).trim();
    if (!inner) return [];
    const items: string[] = [];
    let current = "";
    let quote: '"' | "'" | null = null;
    let escaped = false;
    for (let i = 0; i < inner.length; i++) {
      const ch = inner[i]!;
      if (quote === '"') {
        current += ch;
        if (escaped) escaped = false;
        else if (ch === "\\") escaped = true;
        else if (ch === '"') quote = null;
        continue;
      }
      if (quote === "'") {
        current += ch;
        if (ch === "'") quote = null;
        continue;
      }
      if (ch === '"' || ch === "'") {
        quote = ch;
        current += ch;
        continue;
      }
      if (ch === ",") {
        if (current.trim()) items.push(current.trim());
        current = "";
        continue;
      }
      current += ch;
    }
    if (quote) throw new Error(`line ${lineNo}: unterminated string in array`);
    if (current.trim()) items.push(current.trim());
    return items.map((item) => parseTomlString(item, lineNo));
  }
  throw new Error(`line ${lineNo}: unsupported value "${value}"`);
}

const KEY_RE = /^[A-Za-z0-9_.-]+$/;

/**
 * Parse the supported `krova.toml` subset. Throws an Error naming the line for
 * anything malformed or outside the subset, so a typo never silently drops a
 * setting (for example a wrong `ref` deploying the default branch).
 */
export function parseKrovaToml(text: string): KrovaFileConfig {
  const config: KrovaFileConfig = {};
  let section: "root" | "source" | "build" | "env" = "root";
  const source: Record<string, unknown> = {};
  const build: Record<string, unknown> = {};
  const env: Record<string, string> = {};

  const lines = text.split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    const lineNo = i + 1;
    const cleaned = stripComment(lines[i] ?? "").trim();
    if (!cleaned) continue;
    if (cleaned.startsWith("[")) {
      if (!cleaned.endsWith("]")) throw new Error(`line ${lineNo}: unterminated table header`);
      const name = cleaned.slice(1, -1).trim();
      if (name === "source" || name === "build" || name === "env") {
        section = name;
        continue;
      }
      throw new Error(`line ${lineNo}: unsupported table [${name}]`);
    }
    const eq = cleaned.indexOf("=");
    if (eq <= 0) throw new Error(`line ${lineNo}: expected key = value`);
    const key = cleaned.slice(0, eq).trim();
    if (!KEY_RE.test(key)) throw new Error(`line ${lineNo}: invalid key "${key}"`);
    const value = parseTomlValue(cleaned.slice(eq + 1), lineNo);

    if (section === "root") {
      if (key === "app" || key === "project") {
        if (typeof value !== "string") throw new Error(`line ${lineNo}: ${key} must be a string`);
        config[key] = value;
      } else if (key === "source" || key === "build" || key === "env") {
        throw new Error(`line ${lineNo}: use [${key}] for that setting`);
      } else {
        throw new Error(`line ${lineNo}: unknown top-level key "${key}"`);
      }
    } else if (section === "source") {
      source[key] = value;
    } else if (section === "build") {
      build[key] = value;
    } else {
      if (Array.isArray(value)) {
        throw new Error(`line ${lineNo}: [env] values must be strings`);
      }
      env[key] = String(value);
    }
  }

  if (Object.keys(build).length > 0) config.build = build as KrovaBuildConfig;
  if (Object.keys(env).length > 0) config.env = env;
  if (Object.keys(source).length > 0) {
    const ref =
      typeof source.ref === "string"
        ? source.ref
        : typeof source.branch === "string"
          ? source.branch
          : undefined;
    if (source.type === "image") {
      if (typeof source.image !== "string" || !source.image.trim()) {
        throw new Error("[source] with type = \"image\" needs image = \"...\"");
      }
      config.source = { type: "image", image: source.image.trim() };
    } else if (source.type === "git" || (source.type === undefined && source.repo !== undefined)) {
      for (const field of ["provider", "owner", "repo"] as const) {
        if (typeof source[field] !== "string" || !(source[field] as string).trim()) {
          throw new Error(`[source] needs ${field} = "..." for a git source`);
        }
      }
      if (typeof ref !== "string" || !ref.trim()) {
        throw new Error('[source] needs ref = "..." (or branch = "...") for a git source');
      }
      config.source = {
        type: "git",
        provider: (source.provider as string).trim(),
        owner: (source.owner as string).trim(),
        repo: (source.repo as string).trim(),
        ref: ref.trim(),
      };
    } else {
      throw new Error('[source] needs type = "git" or type = "image"');
    }
  }
  return config;
}

/** Serialize a config to `krova.toml`. Env defaults are included; never pass secrets here. */
export function serializeKrovaToml(config: KrovaFileConfig): string {
  const out: string[] = [];
  if (config.app) out.push(`app = ${JSON.stringify(config.app)}`);
  if (config.project) out.push(`project = ${JSON.stringify(config.project)}`);
  if (config.source) {
    if (out.length) out.push("");
    out.push("[source]");
    if (config.source.type === "image") {
      out.push('type = "image"');
      out.push(`image = ${JSON.stringify(config.source.image)}`);
    } else if (config.source.type === "git") {
      out.push('type = "git"');
      out.push(`provider = ${JSON.stringify(config.source.provider)}`);
      out.push(`owner = ${JSON.stringify(config.source.owner)}`);
      out.push(`repo = ${JSON.stringify(config.source.repo)}`);
      out.push(`ref = ${JSON.stringify(config.source.ref)}`);
    }
  }
  if (config.build && Object.keys(config.build).length > 0) {
    out.push("");
    out.push("[build]");
    for (const [key, value] of Object.entries(config.build)) {
      if (value === undefined) continue;
      if (typeof value === "string") out.push(`${key} = ${JSON.stringify(value)}`);
      else if (typeof value === "boolean" || typeof value === "number") out.push(`${key} = ${String(value)}`);
    }
  }
  if (config.env && Object.keys(config.env).length > 0) {
    out.push("");
    out.push("[env]");
    for (const [key, value] of Object.entries(config.env).sort(([a], [b]) => a.localeCompare(b))) {
      out.push(`${key} = ${JSON.stringify(value)}`);
    }
  }
  return `${out.join("\n")}\n`;
}

function normalizeConfig(raw: unknown, path: string): KrovaFileConfig {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw new Error(`${path}: expected a JSON object`);
  }
  const record = raw as Record<string, unknown>;
  const config: KrovaFileConfig = {};
  if (typeof record.app === "string") config.app = record.app;
  if (typeof record.project === "string") config.project = record.project;
  if (record.source !== undefined) {
    const source = record.source as Record<string, unknown>;
    if (!source || typeof source !== "object" || Array.isArray(source)) {
      throw new Error(`${path}: "source" must be an object`);
    }
    if (source.type === "image") {
      if (typeof source.image !== "string") throw new Error(`${path}: source.image must be a string`);
      config.source = { type: "image", image: source.image };
    } else if (source.type === "git") {
      for (const field of ["provider", "owner", "repo", "ref"] as const) {
        if (typeof source[field] !== "string") throw new Error(`${path}: source.${field} must be a string`);
      }
      config.source = {
        type: "git",
        provider: source.provider as string,
        owner: source.owner as string,
        repo: source.repo as string,
        ref: source.ref as string,
      };
    } else {
      throw new Error(`${path}: source.type must be "git" or "image"`);
    }
  }
  if (record.build && typeof record.build === "object" && !Array.isArray(record.build)) {
    config.build = record.build as KrovaBuildConfig;
  }
  if (record.env && typeof record.env === "object" && !Array.isArray(record.env)) {
    const env: Record<string, string> = {};
    for (const [key, value] of Object.entries(record.env as Record<string, unknown>)) {
      if (typeof value === "string" || typeof value === "number" || typeof value === "boolean") {
        env[key] = String(value);
      }
    }
    config.env = env;
  }
  return config;
}

export function findConfigFile(dir: string = process.cwd()): string | null {
  for (const name of CONFIG_FILES) {
    const path = resolve(dir, name);
    if (existsSync(path)) return path;
  }
  return null;
}

export function loadKrovaConfig(dir: string = process.cwd()): LoadedKrovaConfig | null {
  const path = findConfigFile(dir);
  if (!path) return null;
  const text = readFileSync(path, "utf8");
  if (path.endsWith(".json")) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch (err) {
      throw new Error(`${path}: invalid JSON (${err instanceof Error ? err.message : String(err)})`);
    }
    return { path, format: "json", config: normalizeConfig(parsed, path) };
  }
  try {
    return { path, format: "toml", config: parseKrovaToml(text) };
  } catch (err) {
    throw new Error(`${path}: ${err instanceof Error ? err.message : String(err)}`);
  }
}

export function writeKrovaToml(
  dir: string,
  config: KrovaFileConfig,
  opts: { force?: boolean; filename?: string } = {},
): string {
  const path = resolve(dir, opts.filename ?? "krova.toml");
  if (existsSync(path) && !opts.force) {
    throw new Error(`${path} already exists (pass --force to overwrite it)`);
  }
  writeFileSync(path, serializeKrovaToml(config));
  return path;
}

/**
 * Parse a `.env` file. Supports `KEY=value`, `export KEY=value`, quoted values
 * with `\n`, `\r`, `\t`, `\"` and `\\` escapes, and `#` comments. A malformed
 * line throws with its line number instead of silently dropping a secret.
 */
export function parseEnvFile(text: string, name = ".env"): Record<string, string> {
  const out: Record<string, string> = {};
  const lines = text.split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    const lineNo = i + 1;
    const trimmed = lines[i]!.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    const withoutExport = trimmed.startsWith("export ") ? trimmed.slice(7).trim() : trimmed;
    const eq = withoutExport.indexOf("=");
    if (eq <= 0) throw new Error(`${name}:${lineNo}: expected KEY=value`);
    const key = withoutExport.slice(0, eq).trim();
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) {
      throw new Error(`${name}:${lineNo}: invalid environment key "${key}"`);
    }
    let raw = withoutExport.slice(eq + 1).trim();
    if (raw.startsWith('"')) {
      let value = "";
      let i2 = 1;
      let closed = false;
      for (; i2 < raw.length; i2++) {
        const ch = raw[i2]!;
        if (ch === "\\") {
          const next = raw[++i2];
          value += next === "n" ? "\n" : next === "r" ? "\r" : next === "t" ? "\t" : (next ?? "");
        } else if (ch === '"') {
          closed = true;
          i2++;
          break;
        } else {
          value += ch;
        }
      }
      if (!closed) throw new Error(`${name}:${lineNo}: unterminated double-quoted value`);
      const rest = raw.slice(i2).trim();
      if (rest && !rest.startsWith("#")) {
        throw new Error(`${name}:${lineNo}: unexpected text after the quoted value`);
      }
      out[key] = value;
    } else if (raw.startsWith("'")) {
      const end = raw.indexOf("'", 1);
      if (end === -1) throw new Error(`${name}:${lineNo}: unterminated single-quoted value`);
      const rest = raw.slice(end + 1).trim();
      if (rest && !rest.startsWith("#")) {
        throw new Error(`${name}:${lineNo}: unexpected text after the quoted value`);
      }
      out[key] = raw.slice(1, end);
    } else {
      const comment = raw.search(/\s#/);
      if (comment !== -1) raw = raw.slice(0, comment).trim();
      out[key] = raw;
    }
  }
  return out;
}

export function readEnvFile(path: string): Record<string, string> {
  return parseEnvFile(readFileSync(path, "utf8"), path);
}

export interface GitSourceDetection {
  source: Extract<AppSource, { type: "git" }>;
  remote: string;
}

/**
 * Parse a Git remote URL into the API's git source fields. Handles HTTPS,
 * `ssh://` and SCP-like `git@host:owner/repo.git`. Returns null for a local
 * path or anything without a host and at least owner/repo.
 */
export function parseGitRemote(
  raw: string,
): { provider: string; owner: string; repo: string } | null {
  const text = raw.trim();
  if (!text) return null;
  let host = "";
  let path = "";
  const scp = /^(?:[^@/\s]+@)?([^:/\s]+):(.+)$/.exec(text);
  if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(text) && scp) {
    host = scp[1]!;
    path = scp[2]!;
  } else {
    let url: URL;
    try {
      url = new URL(text);
    } catch {
      return null;
    }
    if (!url.hostname) return null;
    host = url.hostname;
    path = url.pathname;
  }
  host = host.toLowerCase().replace(/^www\./, "");
  if (!host || host === "localhost" || host.includes("/")) return null;
  const cleaned = path
    .replace(/^\/+/, "")
    .replace(/\/+$/, "")
    .replace(/\.git$/i, "");
  const parts = cleaned.split("/").filter(Boolean);
  if (parts.length < 2) return null;
  const repo = parts.at(-1)!;
  const owner = parts.slice(0, -1).join("/");
  const provider =
    host === "github.com"
      ? "github"
      : host === "gitlab.com"
        ? "gitlab"
        : host === "bitbucket.org"
          ? "bitbucket"
          : host;
  return { provider, owner, repo };
}

function runGit(args: string[], dir: string): { ok: boolean; stdout: string } {
  const result = spawnSync("git", args, {
    cwd: dir,
    encoding: "utf8",
    timeout: 5000,
    stdio: ["ignore", "pipe", "ignore"],
  });
  if (result.error || result.status !== 0) return { ok: false, stdout: "" };
  return { ok: true, stdout: (result.stdout ?? "").trim() };
}

export function currentGitBranch(dir: string = process.cwd()): string | undefined {
  const branch = runGit(["symbolic-ref", "--short", "-q", "HEAD"], dir);
  return branch.ok && branch.stdout ? branch.stdout : undefined;
}

/** Detect the git source from the current directory's origin remote and branch. */
export function detectGitSource(
  dir: string = process.cwd(),
  opts: { branch?: string; remote?: string } = {},
): GitSourceDetection | null {
  const remoteName = opts.remote ?? "origin";
  const remote = runGit(["config", "--get", `remote.${remoteName}.url`], dir);
  if (!remote.ok || !remote.stdout) return null;
  const parsed = parseGitRemote(remote.stdout);
  if (!parsed) {
    throw new Error(
      `could not work out the Git provider/owner/repo from the ${remoteName} remote "${remote.stdout}" — pass --image or --git <url>`,
    );
  }
  const ref = opts.branch?.trim() || currentGitBranch(dir);
  if (!ref) {
    throw new Error(
      "your Git checkout is on a detached HEAD and has no branch name — pass --branch <branch>",
    );
  }
  return {
    source: { type: "git", provider: parsed.provider, owner: parsed.owner, repo: parsed.repo, ref },
    remote: remote.stdout,
  };
}

/** A valid app name derived from a directory name (2-40 chars, lowercase, no `krova-` prefix). */
export function deriveAppName(dir: string): string {
  const raw = basename(resolve(dir));
  let name = raw
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 40)
    .replace(/-+$/g, "");
  if (name.startsWith("krova-")) name = `app-${name.slice(6)}`.slice(0, 40);
  if (name.length < 2) name = `${name || "my"}-app`;
  return name;
}

export function gitRemoteFromUrl(url: string, branch?: string): AppSource | null {
  const parsed = parseGitRemote(url);
  if (!parsed) return null;
  const ref = branch?.trim() || "main";
  return { type: "git", provider: parsed.provider, owner: parsed.owner, repo: parsed.repo, ref };
}
