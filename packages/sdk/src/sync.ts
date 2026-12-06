/**
 * Copy a local folder to a Cube, sending only what changed, or copy result files back.
 *
 * One engine, two transports. This file holds the rules (which files count, what is
 * compared, what `delete` may remove, which targets are refused) and talks to the Cube
 * only through a {@link SyncTransport}. `CubeFiles.sync` in `@krovacloud/sdk/ssh` runs it
 * over the SDK's own SSH connection, and the `krova sync` command runs it over the
 * system `ssh` with the CLI's pinned host keys. Both therefore behave the same.
 *
 * The rules, in short:
 *
 * - Push (the default): the file list is `git ls-files --cached --others --exclude-standard`
 *   run in `localDir`, or a directory walk when that is not possible. `.git` and
 *   `node_modules` are never sent, at any depth. Symlinks are skipped, not followed.
 * - A file is sent when the Cube has no regular file at that path or its SHA-256 differs.
 *   Size and modification time are not compared. A sent file gets the local permission bits;
 *   a file whose content already matches is left alone, mode included.
 * - `delete` removes regular files and symlinks on the Cube that are not in the local list,
 *   except anything under `.git` or `node_modules`, anything an `exclude` pattern matches,
 *   and (in a git repo) anything the local ignore rules ignore. Empty directories stay.
 *   `/`, the home directory and a few system folders are refused as the target.
 * - Pull (`pull: [paths]`): copies those files or folders, named relative to the remote
 *   folder, into the same-named place under `localDir`. A pull sends nothing and deletes
 *   nothing, and cannot be combined with `delete`.
 *
 * Nothing here is a REST call: the bytes travel over the Cube's own SSH.
 */
import { spawn } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { createReadStream } from "node:fs";
import { lstat, mkdir, open, readdir, readFile, rename, rm, stat } from "node:fs/promises";
import { join, resolve as resolvePath } from "node:path";
import { posix } from "node:path";
import type { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import type { RunOptions, RunResult, SpawnedCommand, SpawnOptions } from "./ssh.js";

/** Thrown for a sync that cannot proceed: a refused target, a bad option or a remote command that failed. */
export class SyncError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "SyncError";
  }
}

/** How many files one `delete` may remove unless `maxDeletes` says otherwise. */
export const DEFAULT_MAX_DELETES = 200;

export interface SyncOptions {
  /**
   * Glob patterns to leave out. A pattern without a slash matches that name at any depth
   * (`*.log`, `tmp`); one with a slash is anchored to the sync root (`build/out`, `/dist`,
   * `docs/**\/*.md`); a trailing slash means directories only. `*` stops at a slash, `**`
   * does not, `?` is one character. `!` negation is not supported.
   */
  exclude?: readonly string[];
  /** Remove files on the Cube that are not in the local list. See the rules above. */
  delete?: boolean;
  /**
   * With `delete`: refuse, before sending or removing anything, when more than this many files
   * would be deleted. Default {@link DEFAULT_MAX_DELETES}; `Infinity` turns the limit off. A
   * `delete` is also refused when the local folder has no files to send.
   */
  maxDeletes?: number;
  /**
   * Switch to pulling: copy these files or folders (relative to the remote folder) from the
   * Cube into `localDir`. Pushes nothing, deletes nothing, and refuses `delete`.
   */
  pull?: readonly string[];
}

export interface SyncResult {
  direction: "push" | "pull";
  /** Paths (relative to the sync root, with `/`) that were sent, or pulled. */
  transferred: string[];
  /** Push only: files whose content already matched. */
  unchanged: number;
  /** Push with `delete`: paths removed on the Cube. */
  deleted: string[];
  /** Push only: local symlinks, which are not sent. */
  skipped: string[];
  /** Push only: how the local list was built. */
  source: "git" | "walk" | undefined;
}

export interface SyncExecResult {
  stdout: string;
  stderr: string;
  exitCode: number | null;
}

/** What the engine needs from a connection to a Cube. */
export interface SyncTransport {
  /** Run a shell command line on the Cube, in `cwd` (relative to the login directory, or absolute) when given. */
  exec(command: string, options?: { cwd?: string; stdin?: string }): Promise<SyncExecResult>;
  /** Copy local files (paths relative to `localRoot`, `/`-separated) to the same relative paths under `remoteRoot`, which exists. */
  push(remoteRoot: string, localRoot: string, files: readonly string[]): Promise<void>;
  /** Copy remote files (paths relative to `remoteRoot`) to the same relative paths under `localRoot`. */
  pull(remoteRoot: string, localRoot: string, files: readonly string[]): Promise<void>;
}

// Not imported from ssh.ts, which imports this file.
function q(arg: string): string {
  if (arg.includes("\0")) throw new TypeError("Shell arguments cannot contain a NUL byte.");
  return `'${arg.replaceAll("'", `'\\''`)}'`;
}

// ---------------------------------------------------------------------------
// Exclude patterns
// ---------------------------------------------------------------------------

/** At most this many exclude patterns, each at most this many characters. */
export const MAX_EXCLUDE_PATTERNS = 64;
export const MAX_EXCLUDE_LENGTH = 256;

interface GlobEdge {
  /** `null` is an edge that consumes nothing. */
  test: ((ch: string) => boolean) | null;
  to: number;
}

const notSlash = (ch: string) => ch !== "/";
const anyChar = () => true;
const isSlash = (ch: string) => ch === "/";

/**
 * A glob as a small automaton, run over the text one character at a time with the set of states
 * it can be in. Time is the text length times the pattern length, whatever the pattern holds:
 * no backtracking, so a pattern such as `**a**a**a**b` cannot make a match take minutes.
 *
 * `*` is any run without `/`, `**` any run, `**` and `/` together an optional run of folders,
 * `?` one character that is not `/`. Everything else is itself.
 */
function compileGlob(glob: string): (text: string) => boolean {
  const edges: GlobEdge[][] = [[]];
  const node = (): number => edges.push([]) - 1;
  let cur = 0;
  for (let i = 0; i < glob.length; i++) {
    const c = glob[i] as string;
    if (c === "*") {
      const double = glob[i + 1] === "*";
      if (double && glob[i + 2] === "/") {
        // (?:.*/)?
        const loop = node();
        const after = node();
        (edges[cur] as GlobEdge[]).push({ test: null, to: after }, { test: null, to: loop });
        (edges[loop] as GlobEdge[]).push({ test: anyChar, to: loop }, { test: isSlash, to: after });
        cur = after;
        i += 2;
      } else {
        const next = node();
        (edges[cur] as GlobEdge[]).push({ test: null, to: next });
        (edges[next] as GlobEdge[]).push({ test: double ? anyChar : notSlash, to: next });
        cur = next;
        if (double) i += 1;
      }
    } else {
      const next = node();
      (edges[cur] as GlobEdge[]).push({ test: c === "?" ? notSlash : (ch) => ch === c, to: next });
      cur = next;
    }
  }
  const accept = cur;
  const close = (set: Set<number>): Set<number> => {
    const stack = [...set];
    while (stack.length > 0) {
      const s = stack.pop() as number;
      for (const e of edges[s] as GlobEdge[]) {
        if (e.test === null && !set.has(e.to)) {
          set.add(e.to);
          stack.push(e.to);
        }
      }
    }
    return set;
  };
  return (text) => {
    let active = close(new Set([0]));
    for (let i = 0; i < text.length; i++) {
      const ch = text[i] as string;
      const next = new Set<number>();
      for (const s of active) {
        for (const e of edges[s] as GlobEdge[]) if (e.test !== null && e.test(ch)) next.add(e.to);
      }
      if (next.size === 0) return false;
      active = close(next);
    }
    return active.has(accept);
  };
}

/**
 * Compile `exclude` patterns into a test on a sync-root-relative path (`/`-separated). A
 * path is excluded when the pattern matches it or any directory above it.
 */
export function compileExcludes(patterns: readonly string[]): (relPath: string) => boolean {
  if (patterns.length > MAX_EXCLUDE_PATTERNS) {
    throw new TypeError(`Give at most ${MAX_EXCLUDE_PATTERNS} exclude patterns.`);
  }
  const rules = patterns.map((raw) => {
    if (typeof raw !== "string" || raw.trim() === "") {
      throw new TypeError("An exclude pattern cannot be empty.");
    }
    if (raw.length > MAX_EXCLUDE_LENGTH) {
      throw new TypeError(`An exclude pattern can have at most ${MAX_EXCLUDE_LENGTH} characters.`);
    }
    if (raw.includes("\0")) throw new TypeError("An exclude pattern cannot contain a NUL byte.");
    if (raw.startsWith("!")) {
      throw new TypeError(`Exclude patterns cannot be negated with "!": ${JSON.stringify(raw)}.`);
    }
    let p = raw;
    const dirOnly = p.endsWith("/");
    if (dirOnly) p = p.replace(/\/+$/, "");
    const leadingSlash = p.startsWith("/");
    if (leadingSlash) p = p.replace(/^\/+/, "");
    if (p === "") throw new TypeError("An exclude pattern cannot be empty.");
    const anchored = leadingSlash || p.includes("/");
    return { dirOnly, anchored, matches: compileGlob(p) };
  });
  return (relPath) => {
    const segments = relPath.split("/");
    for (const rule of rules) {
      // A directory-only rule can match any segment but the last: the last is the file itself.
      const last = rule.dirOnly ? segments.length - 1 : segments.length;
      if (rule.anchored) {
        for (let n = 1; n <= last; n++) {
          if (rule.matches(segments.slice(0, n).join("/"))) return true;
        }
      } else {
        for (let n = 0; n < last; n++) {
          if (rule.matches(segments[n] as string)) return true;
        }
      }
    }
    return false;
  };
}

// ---------------------------------------------------------------------------
// Path rules
// ---------------------------------------------------------------------------

/** Folders under which nothing is ever sent, and nothing is ever deleted. */
const ALWAYS_SKIPPED = new Set([".git", "node_modules"]);

function hasSkippedSegment(relPath: string): boolean {
  return relPath.split("/").some((s) => ALWAYS_SKIPPED.has(s));
}

/** Check the folder on the Cube and return it cleaned up (no trailing slash, no `a/..`). */
export function assertRemoteRoot(remotePath: string): string {
  if (typeof remotePath !== "string" || remotePath.trim() === "") {
    throw new SyncError("The remote path is empty. Give a folder on the Cube, such as /srv/app or app.");
  }
  if (remotePath.includes("\0")) throw new SyncError("The remote path cannot contain a NUL byte.");
  if (remotePath.startsWith("~")) {
    throw new SyncError(
      "The remote path cannot start with ~: it is not expanded. Use an absolute path, or a path relative to the login directory.",
    );
  }
  return posix.normalize(remotePath).replace(/(.)\/+$/, "$1");
}

const SYSTEM_FOLDERS = new Set([
  "etc", "usr", "bin", "sbin", "lib", "lib64", "var", "boot", "dev", "proc", "sys", "run", "tmp", "home", "root",
]);

/**
 * `delete` removes files, so it refuses the targets where that would hurt most: `/`, the
 * login (home) directory in any spelling, a home directory such as `/home/<user>` or
 * `/root`, and the top-level system folders. The path is checked after cleaning it up.
 */
export function assertDeleteTarget(remotePath: string): void {
  const refuse = (): never => {
    throw new SyncError(
      `Refusing to delete files in ${JSON.stringify(remotePath)}: delete needs a project folder, not the root, a home directory or a system folder.`,
    );
  };
  const raw = typeof remotePath === "string" ? remotePath.trim() : "";
  if (raw === "" || /^(?:~|\$HOME|\$\{HOME\})(?:\/|$)/.test(raw)) refuse();
  const p = posix.normalize(raw).replace(/(.)\/+$/, "$1");
  // `//` and `/./` clean up to `/`; `.` is the login directory, which is the home directory.
  if (p === "/" || p === "." || p === ".." || p.startsWith("../")) refuse();
  const segments = p.split("/").filter(Boolean);
  if (p.startsWith("/")) {
    if (segments.length === 1 && SYSTEM_FOLDERS.has(segments[0] as string)) refuse();
    if (segments[0] === "home" && segments.length === 2) refuse();
  }
}

/** Check one `pull` path: relative, no `..`, no control characters. Returns it cleaned up. */
export function assertPullPath(path: string): string {
  if (typeof path !== "string" || path.trim() === "") throw new SyncError("A pull path is empty.");
  // biome-ignore lint/suspicious/noControlCharactersInRegex: that is the point
  if (/[\x00-\x1f\x7f]/.test(path)) throw new SyncError("A pull path cannot contain control characters.");
  if (path.startsWith("/")) throw new SyncError(`A pull path must be relative to the remote folder: ${JSON.stringify(path)}.`);
  const clean = posix.normalize(path).replace(/(.)\/+$/, "$1");
  if (clean === ".." || clean.startsWith("../")) {
    throw new SyncError(`A pull path cannot go outside the remote folder: ${JSON.stringify(path)}.`);
  }
  if (clean === ".") {
    throw new SyncError("A pull path cannot be the whole remote folder. Name the files or folders to copy back.");
  }
  if (pullBlockedSegment(clean) !== undefined) {
    throw new SyncError(
      `Cannot pull ${JSON.stringify(path)}: a path with ${PULL_BLOCKED.join(", ")} in it is never copied back to this machine.`,
    );
  }
  return clean;
}

/**
 * Names that can make a local program run code the Cube chose: a `.git` folder (config and hooks),
 * `.husky` and `.vscode` (hooks and tasks), `.envrc` (direnv) and `node_modules` (install scripts,
 * and a place a build trusts). A pull never writes anything under them, however deep.
 */
export const PULL_BLOCKED: readonly string[] = [".git", "node_modules", ".husky", ".vscode", ".envrc"];

// Characters some file systems drop from a name (zero-width and bidirectional marks), so a name
// with one in it can be the same folder as `.git` there.
const IGNORABLE_IN_NAMES = new RegExp("[\\u200b-\\u200f\\u202a-\\u202e\\u2060-\\u2064\\u206a-\\u206f\\ufeff]", "g");

/** The first blocked folder or file name in a `/`-separated path, in any case, or `undefined`. */
export function pullBlockedSegment(relPath: string): string | undefined {
  for (const segment of relPath.split(/[\\/]/)) {
    // Case-insensitive file systems, trailing dots and spaces (Windows), and the 8.3 name of .git.
    const s = segment.replace(IGNORABLE_IN_NAMES, "").toLowerCase().replace(/[. ]+$/, "");
    if (s === "git~1") return ".git";
    const hit = PULL_BLOCKED.find((b) => b === s);
    if (hit !== undefined) return hit;
  }
  return undefined;
}

/** True for a clean relative `/`-separated path with no `.`, `..`, empty or backslash segment. */
function isCleanRelative(path: string): boolean {
  if (path === "" || path.startsWith("/") || path.includes("\0") || path.includes("\\")) return false;
  return path.split("/").every((s) => s !== "" && s !== "." && s !== "..");
}

// ---------------------------------------------------------------------------
// Local file list
// ---------------------------------------------------------------------------

export interface LocalFiles {
  /** Regular files to send, sorted, relative to the folder, `/`-separated. */
  files: string[];
  /** Symlinks that were left out. */
  skipped: string[];
  source: "git" | "walk";
}

/**
 * The folder being synced can hold a `.git` whose config this program did not write (it may have
 * come from a Cube, a download or a teammate), and git runs some commands that config names.
 * Command-line `-c` beats the repository's config, so every setting that starts a program is
 * switched off for the calls made here: the file system monitor (`core.fsmonitor`, a command
 * that runs on `ls-files`), hooks, the ssh command, the pager, the askpass helper and external
 * diff. `ls-files` and `check-ignore` run no filter, textconv or credential helper. The
 * environment drops the variables that name a program as well.
 */
const GIT_NEUTRAL_CONFIG = [
  "-c", "core.fsmonitor=false",
  "-c", "core.hooksPath=/dev/null",
  "-c", "core.sshCommand=",
  "-c", "core.pager=cat",
  "-c", "core.askPass=",
  "-c", "core.editor=true",
  "-c", "diff.external=",
  "-c", "protocol.allow=never",
  "-c", "gc.auto=0",
];

function gitEnvironment(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env, GIT_TERMINAL_PROMPT: "0", GIT_PAGER: "cat", GIT_OPTIONAL_LOCKS: "0" };
  for (const name of [
    "GIT_EXTERNAL_DIFF",
    "GIT_SSH",
    "GIT_SSH_COMMAND",
    "GIT_ASKPASS",
    "SSH_ASKPASS",
    "GIT_EDITOR",
    "GIT_PROXY_COMMAND",
    "GIT_CONFIG_PARAMETERS",
  ]) {
    delete env[name];
  }
  return env;
}

function runGit(cwd: string, args: string[], stdin?: Buffer): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const child = spawn("git", [...GIT_NEUTRAL_CONFIG, ...args], {
      cwd,
      env: gitEnvironment(),
      stdio: ["pipe", "pipe", "pipe"],
    });
    const out: Buffer[] = [];
    const err: Buffer[] = [];
    child.stdout.on("data", (c: Buffer) => out.push(c));
    child.stderr.on("data", (c: Buffer) => err.push(c));
    child.stdin.on("error", () => {});
    child.once("error", reject);
    child.once("close", (code) => {
      if (code === 0) resolve(Buffer.concat(out));
      else {
        const e = new Error(Buffer.concat(err).toString("utf8").trim() || `git exited with ${code}`);
        (e as Error & { code?: number | null }).code = code;
        reject(e);
      }
    });
    child.stdin.end(stdin);
  });
}

async function gitFileList(dir: string): Promise<string[] | undefined> {
  try {
    const out = await runGit(dir, ["ls-files", "-z", "--cached", "--others", "--exclude-standard"]);
    return out.toString("utf8").split("\0").filter(Boolean);
  } catch {
    return undefined; // not a repository, or no git on this machine
  }
}

async function walk(root: string, excluded: (rel: string) => boolean): Promise<string[]> {
  const found: string[] = [];
  const visit = async (rel: string): Promise<void> => {
    const entries = await readdir(join(root, rel), { withFileTypes: true });
    for (const entry of entries) {
      const next = rel === "" ? entry.name : `${rel}/${entry.name}`;
      if (ALWAYS_SKIPPED.has(entry.name)) continue;
      if (entry.isDirectory()) {
        // `next/_` asks "is anything under this directory excluded", so a directory-only pattern prunes it.
        if (excluded(`${next}/_`)) continue;
        await visit(next);
      } else {
        found.push(next);
      }
    }
  };
  await visit("");
  return found;
}

/** Build the list of files to send from `localDir`. See the file header for the rules. */
export async function listLocalFiles(
  localDir: string,
  excluded: (relPath: string) => boolean,
): Promise<LocalFiles> {
  let info: Awaited<ReturnType<typeof stat>>;
  try {
    info = await stat(localDir);
  } catch (err) {
    throw new SyncError(`The local folder ${JSON.stringify(localDir)} does not exist: ${(err as Error).message}`);
  }
  if (!info.isDirectory()) throw new SyncError(`${JSON.stringify(localDir)} is not a directory.`);

  const fromGit = await gitFileList(localDir);
  const source = fromGit ? "git" : "walk";
  const candidates = fromGit ?? (await walk(localDir, excluded));

  const files: string[] = [];
  const skipped: string[] = [];
  for (const rel of new Set(candidates)) {
    if (!isCleanRelative(rel) || hasSkippedSegment(rel) || excluded(rel)) continue;
    let st: Awaited<ReturnType<typeof lstat>>;
    try {
      st = await lstat(join(localDir, ...rel.split("/")));
    } catch {
      continue; // tracked, then deleted from disk
    }
    if (st.isSymbolicLink()) skipped.push(rel);
    else if (st.isFile()) files.push(rel);
    // Anything else (a directory, a submodule, a socket) is not a file to send.
  }
  files.sort();
  skipped.sort();
  return { files, skipped, source };
}

// ---------------------------------------------------------------------------
// The engine
// ---------------------------------------------------------------------------

const HASH_CONCURRENCY = 8;
const TRANSFER_CONCURRENCY = 4;

async function mapPool<T, R>(items: readonly T[], size: number, fn: (item: T) => Promise<R>): Promise<R[]> {
  const results = new Array<R>(items.length);
  let next = 0;
  const worker = async (): Promise<void> => {
    while (next < items.length) {
      const i = next++;
      results[i] = await fn(items[i] as T);
    }
  };
  await Promise.all(Array.from({ length: Math.min(size, items.length) }, worker));
  return results;
}

function sha256File(path: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const hash = createHash("sha256");
    const rs = createReadStream(path);
    rs.on("data", (c) => hash.update(c));
    rs.once("error", reject);
    rs.once("end", () => resolve(hash.digest("hex")));
  });
}

function must(result: SyncExecResult, what: string): string {
  if (result.exitCode !== 0) {
    const why = result.stderr.trim() || `exit code ${result.exitCode}`;
    throw new SyncError(`Could not ${what}: ${why}`);
  }
  return result.stdout;
}

// Prints `<hash> NUL <path> NUL` for each listed path that is a regular file (not a symlink).
const REMOTE_HASH_COMMAND =
  `xargs -0 -r sh -c 'for f; do if [ -f "$f" ] && [ ! -L "$f" ]; then h=$(sha256sum < "$f") || exit 1; printf "%s\\0%s\\0" "\${h%% *}" "$f"; fi; done' sh`;

async function remoteHashes(
  transport: SyncTransport,
  root: string,
  paths: readonly string[],
): Promise<Map<string, string>> {
  const hashes = new Map<string, string>();
  if (paths.length === 0) return hashes;
  const out = must(
    await transport.exec(REMOTE_HASH_COMMAND, { cwd: root, stdin: `${paths.join("\0")}\0` }),
    "read the files already on the Cube (it needs sha256sum, xargs and sh)",
  );
  const parts = out.split("\0");
  for (let i = 0; i + 1 < parts.length; i += 2) hashes.set(parts[i + 1] as string, parts[i] as string);
  return hashes;
}

async function localIgnored(localDir: string, paths: readonly string[]): Promise<Set<string>> {
  if (paths.length === 0) return new Set();
  try {
    const out = await runGit(localDir, ["check-ignore", "-z", "--stdin", "--no-index"], Buffer.from(`${paths.join("\0")}\0`));
    return new Set(out.toString("utf8").split("\0").filter(Boolean));
  } catch (err) {
    if ((err as { code?: number }).code === 1) return new Set(); // none of them is ignored
    throw new SyncError(`Could not check the local ignore rules: ${(err as Error).message}`);
  }
}

async function deleteCandidates(
  transport: SyncTransport,
  root: string,
  localDir: string,
  local: LocalFiles,
  excluded: (rel: string) => boolean,
): Promise<string[]> {
  const out = must(
    await transport.exec(
      "find . \\( -name node_modules -o -name .git \\) -prune -o \\( -type f -o -type l \\) -print0",
      { cwd: root },
    ),
    "list the files on the Cube",
  );
  const keep = new Set([...local.files, ...local.skipped]);
  const candidates = out
    .split("\0")
    .filter(Boolean)
    .map((p) => p.replace(/^\.\//, ""))
    .filter((p) => isCleanRelative(p) && !keep.has(p) && !hasSkippedSegment(p) && !excluded(p));
  if (local.source !== "git") return candidates.sort();
  const ignored = await localIgnored(localDir, candidates);
  return candidates.filter((p) => !ignored.has(p)).sort();
}

async function pushDirectory(
  transport: SyncTransport,
  localDir: string,
  remotePath: string,
  options: SyncOptions,
): Promise<SyncResult> {
  const root = assertRemoteRoot(remotePath);
  if (options.delete) assertDeleteTarget(root);
  const maxDeletes = options.maxDeletes ?? DEFAULT_MAX_DELETES;
  if (!(maxDeletes === Number.POSITIVE_INFINITY || (Number.isInteger(maxDeletes) && maxDeletes >= 0))) {
    throw new SyncError("maxDeletes must be a whole number of 0 or more, or Infinity.");
  }
  const excluded = compileExcludes(options.exclude ?? []);
  const local = await listLocalFiles(localDir, excluded);
  const localRoot = resolvePath(localDir);
  // A wrong or empty local folder would otherwise make `delete` empty the Cube folder.
  if (options.delete && local.files.length === 0) {
    throw new SyncError(
      "Refusing to delete: the local folder has nothing to send (no files, or all of them excluded or ignored), so every file on the Cube folder would be removed. Check the folder, or leave out delete.",
    );
  }

  must(await transport.exec(`mkdir -p -- ${q(root)}`), `create ${root} on the Cube`);

  // Decide what to delete before sending or removing anything, so a refusal changes nothing.
  let deleted: string[] = [];
  if (options.delete) {
    deleted = await deleteCandidates(transport, root, localRoot, local, excluded);
    if (deleted.length > maxDeletes) {
      throw new SyncError(
        `Refusing to delete ${deleted.length} files on the Cube: that is more than maxDeletes (${maxDeletes}). Check that the local folder and the Cube folder are the ones you mean, then raise maxDeletes.`,
      );
    }
  }

  const remote = await remoteHashes(transport, root, local.files);
  const changed: string[] = [];
  const hashed = await mapPool(local.files, HASH_CONCURRENCY, async (rel) => ({
    rel,
    hash: await sha256File(join(localRoot, ...rel.split("/"))),
  }));
  for (const { rel, hash } of hashed) if (remote.get(rel) !== hash) changed.push(rel);

  if (changed.length > 0) await transport.push(root, localRoot, changed);

  if (deleted.length > 0) {
    must(
      await transport.exec("xargs -0 -r rm -f --", { cwd: root, stdin: `${deleted.join("\0")}\0` }),
      "delete the extra files on the Cube",
    );
  }

  return {
    direction: "push",
    transferred: changed,
    unchanged: local.files.length - changed.length,
    deleted,
    skipped: local.skipped,
    source: local.source,
  };
}

async function pullPaths(
  transport: SyncTransport,
  localDir: string,
  remotePath: string,
  paths: readonly string[],
): Promise<SyncResult> {
  const root = assertRemoteRoot(remotePath);
  const wanted = [...new Set(paths.map(assertPullPath))];
  if (wanted.length === 0) throw new SyncError("pull needs at least one path.");
  const out = must(
    await transport.exec(`find ${wanted.map((p) => q(`./${p}`)).join(" ")} -type f -print0`, { cwd: root }),
    `find ${wanted.join(", ")} on the Cube`,
  );
  // What the Cube lists is not trusted: a pulled folder can hold a `.git` with a config that runs
  // a command, hooks, or a link. Only plain relative names that are not blocked come back.
  const files = [...new Set(out.split("\0").filter(Boolean).map((p) => p.replace(/^\.\//, "")))]
    .filter((p) => isCleanRelative(p) && pullBlockedSegment(p) === undefined)
    .sort();
  const localRoot = resolvePath(localDir);
  await mkdir(localRoot, { recursive: true });
  if (files.length > 0) await transport.pull(root, localRoot, files);
  return { direction: "pull", transferred: files, unchanged: 0, deleted: [], skipped: [], source: undefined };
}

/**
 * Make sure every folder above `rel` exists under `localRoot` as a real folder, creating the
 * missing ones one at a time, and return the folder that holds the file. A symbolic link (or
 * anything that is not a folder) in the way is refused, so a link already sitting in the local
 * folder cannot send a pulled file somewhere else. `localRoot` itself is the caller's choice and
 * may be a link.
 */
async function ensureLocalFolder(localRoot: string, rel: string): Promise<string> {
  const segments = rel.split("/");
  let dir = localRoot;
  for (let i = 0; i < segments.length - 1; i++) {
    const next = join(dir, segments[i] as string);
    const shown = segments.slice(0, i + 1).join("/");
    let info = await lstat(next).catch((err: NodeJS.ErrnoException) => {
      if (err.code === "ENOENT") return undefined;
      throw err;
    });
    if (info === undefined) {
      await mkdir(next).catch((err: NodeJS.ErrnoException) => {
        if (err.code !== "EEXIST") throw err;
      });
      info = await lstat(next);
    }
    if (info.isSymbolicLink()) {
      throw new SyncError(`Cannot write ${rel}: ${shown} is a symbolic link in the local folder, and a pull does not follow links.`);
    }
    if (!info.isDirectory()) {
      throw new SyncError(`Cannot write ${rel}: ${shown} is not a folder in the local folder.`);
    }
    dir = next;
  }
  return dir;
}

/**
 * Write `source` to `rel` under `localRoot` without ever touching the file that is there until
 * the whole copy has arrived: the bytes go to a new file next to it (created with `wx`, so it
 * cannot be a link or an existing file), and only a finished copy is renamed over the target.
 * A failed copy removes its own temporary file and leaves the old file alone. A link at the
 * target is replaced, not followed; a folder at the target is an error. `beforeCommit` runs
 * after the last byte and before the rename; throw from it to cancel. `mode` is the permission
 * bits of a new file (default 0o666, less the process umask).
 */
export async function writeLocalFile(
  localRoot: string,
  rel: string,
  source: Readable,
  options: { beforeCommit?: () => Promise<void>; mode?: number } = {},
): Promise<void> {
  const { beforeCommit, mode = 0o666 } = options;
  // A refusal below can happen before anything reads `source`; an error on it then has nobody
  // to report to, and must not become an unhandled one.
  source.on("error", () => {});
  try {
    if (!isCleanRelative(rel)) throw new SyncError(`Cannot write ${JSON.stringify(rel)}: not a plain relative path.`);
    await writeLocalFileChecked(localRoot, rel, source, beforeCommit, mode);
  } catch (err) {
    source.destroy();
    throw err;
  }
}

async function writeLocalFileChecked(
  localRoot: string,
  rel: string,
  source: Readable,
  beforeCommit: (() => Promise<void>) | undefined,
  mode: number,
): Promise<void> {
  const dir = await ensureLocalFolder(localRoot, rel);
  const target = join(dir, rel.split("/").at(-1) as string);
  const temp = join(dir, `.krova-pull-${randomBytes(8).toString("hex")}.tmp`);
  let handle: Awaited<ReturnType<typeof open>> | undefined;
  try {
    handle = await open(temp, "wx", mode & 0o777);
    await pipeline(source, handle.createWriteStream());
    handle = undefined; // the stream closed it
    if (beforeCommit) await beforeCommit();
    const existing = await lstat(target).catch(() => undefined);
    if (existing?.isDirectory()) throw new SyncError(`Cannot write ${rel}: a folder with that name is in the way.`);
    await rename(temp, target);
  } catch (err) {
    await handle?.close().catch(() => {});
    await rm(temp, { force: true });
    throw err;
  }
}

/** Run a sync over `transport`. See the file header for what it does. */
export async function syncDirectory(
  transport: SyncTransport,
  localDir: string,
  remotePath: string,
  options: SyncOptions = {},
): Promise<SyncResult> {
  if (options.pull !== undefined && options.pull.length > 0) {
    if (options.delete) throw new SyncError("pull and delete cannot be combined: a pull never deletes anything.");
    return pullPaths(transport, localDir, remotePath, options.pull);
  }
  return pushDirectory(transport, localDir, remotePath, options);
}

// ---------------------------------------------------------------------------
// Transport over the SDK's SSH connection
// ---------------------------------------------------------------------------

/** The slice of `CubeShell` that {@link shellSyncTransport} uses. */
export interface SyncShell {
  run(command: string | readonly string[], options?: RunOptions): Promise<RunResult>;
  spawn(command: string | readonly string[], options?: SpawnOptions): Promise<SpawnedCommand>;
}

/** A {@link SyncTransport} that moves files with `cat` over exec channels, so it needs nothing on the Cube beyond a POSIX shell. */
export function shellSyncTransport(shell: SyncShell): SyncTransport {
  return {
    async exec(command, options = {}) {
      const run: RunOptions = {};
      if (options.cwd !== undefined) run.cwd = options.cwd;
      if (options.stdin !== undefined) run.stdin = options.stdin;
      const r = await shell.run(command, run);
      return { stdout: r.stdout, stderr: r.stderr, exitCode: r.exitCode };
    },

    async push(remoteRoot, localRoot, files) {
      await mapPool(files, TRANSFER_CONCURRENCY, async (rel) => {
        const abs = join(localRoot, ...rel.split("/"));
        const [data, info] = await Promise.all([readFile(abs), stat(abs)]);
        const mode = (info.mode & 0o777).toString(8);
        const dest = `./${rel}`;
        const tmp = `./${rel}.krova-sync.tmp`;
        const line =
          `mkdir -p -- ${q(posix.dirname(dest))} && cat > ${q(tmp)} && chmod ${mode} -- ${q(tmp)} && mv -f -- ${q(tmp)} ${q(dest)}` +
          ` || { rm -f -- ${q(tmp)}; exit 1; }`;
        const r = await shell.run(line, { cwd: remoteRoot, stdin: data });
        if (r.exitCode !== 0) {
          throw new SyncError(`Could not send ${rel}: ${r.stderr.trim() || `exit code ${r.exitCode}`}`);
        }
      });
    },

    async pull(remoteRoot, localRoot, files) {
      await mapPool(files, TRANSFER_CONCURRENCY, async (rel) => {
        const cmd = await shell.spawn(["cat", "--", `./${rel}`], { cwd: remoteRoot });
        const errChunks: Buffer[] = [];
        cmd.stderr.on("data", (c: Buffer) => errChunks.push(c));
        // The file that is already here is only replaced by a complete copy of a command that succeeded.
        await writeLocalFile(localRoot, rel, cmd.stdout, {
          beforeCommit: async () => {
            const end = await cmd.wait();
            if (end.exitCode !== 0) {
              const why = Buffer.concat(errChunks).toString("utf8").trim() || `exit code ${end.exitCode}`;
              throw new SyncError(`Could not copy ${rel} back: ${why}`);
            }
          },
        }).catch((err) => {
          cmd.kill();
          throw err;
        });
      });
    },
  };
}
