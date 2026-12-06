import { type CubeShell, RunTimeoutError, shellQuote } from "../ssh.js";
import type { Masker } from "./secrets.js";
import type { Command } from "./types.js";

/**
 * Shell pieces that run on the Cube. Nothing here ever holds a secret value: values go to the
 * Cube on stdin, and these are the commands that receive them.
 */

/** The folder on the Cube that holds the files this tool writes. */
export const KROVA_DIR = ".krova";

/** `~/x` and `~` become words a shell expands to the login user's home; anything else is quoted. */
export function remotePath(path: string): string {
  if (path === "~") return '"$HOME"';
  if (path.startsWith("~/")) return `"$HOME"/${shellQuote(path.slice(2))}`;
  return shellQuote(path);
}

/** Loads the variables of `env` and of the secrets file, for the phases that may see them. */
const LOAD_ENV = `set -a; for f in env secrets.env; do [ -r "$HOME/${KROVA_DIR}/$f" ] && . "$HOME/${KROVA_DIR}/$f"; done; set +a`;

/** One command, as the script that `/bin/sh -c` runs: load the files, enter the workdir, run it. */
export function commandScript(command: string | readonly string[], workdir: string, loadEnv: boolean): string {
  const body = typeof command === "string" ? command : `exec ${command.map((a) => shellQuote(a)).join(" ")}`;
  return `${loadEnv ? `${LOAD_ENV}\n` : ""}mkdir -p ${remotePath(workdir)} && cd ${remotePath(workdir)} || exit 1\n${body}`;
}

/** The commands of a command spec as a list of named scripts. A map runs in parallel. */
export function expandCommand(command: Command): { name: string; command: string | string[] }[] {
  if (typeof command === "string" || Array.isArray(command)) return [{ name: "", command }];
  return Object.entries(command).map(([name, c]) => ({ name, command: c }));
}

/** How a command ended on the Cube. */
export class RemoteCommandError extends Error {
  readonly exitCode: number | null;
  readonly timedOut: boolean;
  /** The last part of stderr (or stdout when stderr is empty), already masked. */
  readonly tail: string;
  readonly commandName: string;

  constructor(init: { exitCode: number | null; timedOut: boolean; tail: string; commandName: string; timeoutMs?: number; signal?: string }) {
    const who = init.commandName ? `command "${init.commandName}" ` : "";
    const how = init.timedOut
      ? `timed out after ${Math.round((init.timeoutMs ?? 0) / 1000)}s`
      : init.exitCode === null
        ? `ended without an exit code${init.signal ? ` (signal ${init.signal})` : ""}`
        : `failed with exit code ${init.exitCode}`;
    super(`${who}${how}${init.tail ? `: ${init.tail}` : ""}`);
    this.name = "RemoteCommandError";
    this.exitCode = init.exitCode;
    this.timedOut = init.timedOut;
    this.tail = init.tail;
    this.commandName = init.commandName;
  }
}

const TAIL_BYTES = 2000;

function tailOf(text: string): string {
  const t = text.trim();
  return t.length <= TAIL_BYTES ? t : `...${t.slice(-TAIL_BYTES)}`;
}

export interface RunScriptOptions {
  timeoutMs: number;
  stdin?: string | Uint8Array;
  env?: Record<string, string>;
  /** Called with each piece of output, already masked. */
  onOutput?: (stream: "stdout" | "stderr", text: string) => void;
  mask: Masker;
  commandName?: string;
}

/**
 * Run a script with `/bin/sh -c` and fail with a {@link RemoteCommandError} unless it exits 0.
 * Output reaches `onOutput` and the error only after masking. Streamed output is masked with a
 * rolling buffer, so a value split across two chunks is still found; the buffer is flushed when
 * the command ends.
 */
export async function runScript(shell: CubeShell, script: string, options: RunScriptOptions): Promise<{ stdout: string }> {
  let result: Awaited<ReturnType<CubeShell["run"]>>;
  const out = options.onOutput ? options.mask.stream() : undefined;
  const err = options.onOutput ? options.mask.stream() : undefined;
  const emit = (stream: "stdout" | "stderr", text: string) => {
    if (text !== "") options.onOutput?.(stream, text);
  };
  try {
    result = await shell.run(["/bin/sh", "-c", script], {
      timeoutMs: options.timeoutMs,
      ...(options.stdin !== undefined ? { stdin: options.stdin } : {}),
      ...(options.env !== undefined ? { env: options.env } : {}),
      ...(out && err
        ? {
            onStdout: (c: string) => emit("stdout", out.push(c)),
            onStderr: (c: string) => emit("stderr", err.push(c)),
          }
        : {}),
    });
  } catch (error) {
    if (out && err) {
      emit("stdout", out.flush());
      emit("stderr", err.flush());
    }
    if (error instanceof RunTimeoutError) {
      throw new RemoteCommandError({ exitCode: null, timedOut: true, tail: "", commandName: options.commandName ?? "", timeoutMs: options.timeoutMs });
    }
    throw error;
  }
  if (out && err) {
    emit("stdout", out.flush());
    emit("stderr", err.flush());
  }
  if (result.exitCode !== 0) {
    throw new RemoteCommandError({
      exitCode: result.exitCode,
      timedOut: false,
      // Mask the whole text first, then keep its end: cutting first could split a value in half.
      tail: tailOf(options.mask(result.stderr.trim() ? result.stderr : result.stdout)),
      commandName: options.commandName ?? "",
      ...(result.signal !== undefined ? { signal: result.signal } : {}),
    });
  }
  return { stdout: result.stdout };
}

/**
 * Write a file on the Cube from stdin: to a temporary name first, then renamed, with the mode
 * set before the rename, so a reader never sees a half-written or wide-open file. When the
 * folder is not writable by the login user, `sudo -n` does it.
 */
export function writeFileScript(path: string, mode: string): string {
  return [
    `p=${remotePath(path)}`,
    'd=$(dirname "$p")',
    'if mkdir -p "$d" 2>/dev/null && [ -w "$d" ]; then S=; else S="sudo -n"; fi',
    '$S mkdir -p "$d" || exit 1',
    'tmp="$p.krova-tmp.$$"',
    `$S sh -c 'umask 077; cat > "$1"' sh "$tmp" || exit 1`,
    `$S chmod ${mode} "$tmp" && $S mv -f "$tmp" "$p"`,
  ].join("\n");
}

/** The script that makes `~/.krova` (mode 0700) and hooks the env files into login shells once. */
export const PREPARE_SCRIPT = [
  "umask 077",
  `mkdir -p "$HOME/${KROVA_DIR}" && chmod 700 "$HOME/${KROVA_DIR}" || exit 1`,
  `if ! grep -qs 'krova-sandbox-env' "$HOME/.profile" 2>/dev/null; then`,
  `  printf '%s\\n' '# krova-sandbox-env: variables and secrets from krova.yaml' 'set -a' '[ -r "$HOME/${KROVA_DIR}/env" ] && . "$HOME/${KROVA_DIR}/env"' '[ -r "$HOME/${KROVA_DIR}/secrets.env" ] && . "$HOME/${KROVA_DIR}/secrets.env"' 'set +a' >> "$HOME/.profile"`,
  "fi",
].join("\n");

/** The script that stores `stdin` as `~/.krova/<name>` with mode 0600. */
export function writeKrovaFileScript(name: string): string {
  const target = `"$HOME/${KROVA_DIR}/${name}"`;
  // The temporary name holds this shell's pid, so two runs at once do not write one file.
  return [
    "umask 077",
    `t=${target}.new.$$`,
    'cat > "$t" || exit 1',
    `chmod 600 "$t" && mv -f "$t" ${target}`,
  ].join("\n");
}

/** Exit 0 when a marker file exists. */
export const markerExists = (name: string): string => `test -f "$HOME/${KROVA_DIR}/${name}"`;

/** Store `text` (not a secret) as a marker. */
export const writeMarker = (name: string, text: string): string =>
  `printf '%s\\n' ${shellQuote(text)} > "$HOME/${KROVA_DIR}/${name}"`;
