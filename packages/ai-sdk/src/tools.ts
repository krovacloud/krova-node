import { posix } from "node:path";
import type { KrovaClient } from "@krovacloud/sdk";
import type {
  ConnectCubeOptions,
  CubeSshSource,
  FileInfo,
  RunOptions,
  RunResult,
} from "@krovacloud/sdk/ssh";
import { connectCube } from "@krovacloud/sdk/ssh";
import { type Tool, tool } from "ai";
import { z } from "zod";
import { assertMaxOutputBytes, DEFAULT_MAX_OUTPUT_BYTES, truncateText } from "./truncate.js";

/**
 * The part of a `CubeShell` the tools use. A real `CubeShell` satisfies it, and so does a
 * plain object in a test.
 */
export interface KrovaShell {
  run(command: string | readonly string[], options?: RunOptions): Promise<RunResult>;
  files: {
    read(remotePath: string): Promise<Uint8Array>;
    write(remotePath: string, data: string | Uint8Array): Promise<void>;
    list(remotePath: string, options?: { maxEntries?: number }): Promise<FileInfo[]>;
    remove(remotePath: string): Promise<void>;
  };
}

export interface KrovaToolsOptions {
  /** An open connection to a Cube, from `connectCube` in `@krovacloud/sdk/ssh`. */
  shell: KrovaShell;
  /** Cap for each of stdout, stderr and a file's content, in bytes. Default 32768. */
  maxOutputBytes?: number;
  /** Command timeout when the model gives none, in milliseconds. Default 120000. */
  defaultTimeoutMs?: number;
}

const MAX_TIMEOUT_SECONDS = 3600;
const DEFAULT_TIMEOUT_MS = 120_000;

const RUN_DESCRIPTION =
  "Run a shell command in a Krova Cube, a CPU-only Linux VM, over SSH. Returns stdout, stderr and the exit code. Each call is a fresh shell, so state such as `cd` does not carry over; pass `cwd` instead.";
const READ_DESCRIPTION =
  "Read a text file from the Cube's filesystem. The path is literal: `~` and `$VAR` are not expanded.";
const WRITE_DESCRIPTION =
  "Write a text file in the Cube's filesystem, replacing it if it exists. The path is literal: `~` and `$VAR` are not expanded.";

const LIST_DESCRIPTION =
  "List a directory in the Cube's filesystem: name, kind (file, directory, symlink, other), size in bytes, modification time (UTC) and permission bits, sorted by name. The path is literal: `~` and `$VAR` are not expanded.";
const REMOVE_DESCRIPTION =
  "Delete one file or symlink in the Cube's filesystem. A directory is refused. To remove a directory, run a command. Deleting cannot be undone.";
const DEFAULT_LIST_ENTRIES = 200;
const MAX_LIST_ENTRIES = 1000;
const MAX_KEPT_BYTES = 16 * 1024 * 1024;
const API_RUN_DESCRIPTION = RUN_DESCRIPTION.replace("over SSH", "through the exec and files API");

export interface RunToolInput {
  command: string;
  cwd?: string | undefined;
  timeoutSeconds?: number | undefined;
}

export interface RunToolOutput {
  /** `null` when the command was killed by a signal. */
  exitCode: number | null;
  signal?: string;
  stdout: string;
  stderr: string;
  /** True when stdout or stderr was cut to the output cap. */
  truncated: boolean;
}

export interface ReadFileToolInput {
  path: string;
}

export type ReadFileToolOutput =
  | { path: string; sizeBytes: number; binary: true }
  | { path: string; sizeBytes: number; binary: false; content: string; truncated: boolean };

export interface WriteFileToolInput {
  path: string;
  content: string;
  createParents?: boolean | undefined;
}

export interface WriteFileToolOutput {
  path: string;
  bytesWritten: number;
}

export interface ListFilesToolInput {
  path?: string | undefined;
  maxEntries?: number | undefined;
}

export interface ListFilesToolOutput {
  path: string;
  entries: FileInfo[];
  /** How many entries were read, whether or not they are all listed. */
  totalEntries: number;
  /** True when reading stopped at the read cap, so `totalEntries` is only a lower bound. */
  totalIsLowerBound: boolean;
  truncated: boolean;
}

export interface RemoveFileToolInput {
  path: string;
}

export interface RemoveFileToolOutput {
  path: string;
  removed: true;
}

/**
 * The tool set `krovaTools` returns. Spelled out because the inferred type names modules
 * under `@ai-sdk/*` that a published `.d.ts` cannot reference.
 */
// A type alias, not an interface: only an alias gets the implicit index signature `ToolSet` needs.
export type KrovaTools = {
  krova_run: Tool<RunToolInput, RunToolOutput>;
  krova_read_file: Tool<ReadFileToolInput, ReadFileToolOutput>;
  krova_write_file: Tool<WriteFileToolInput, WriteFileToolOutput>;
  krova_list_files: Tool<ListFilesToolInput, ListFilesToolOutput>;
  krova_remove_file: Tool<RemoveFileToolInput, RemoveFileToolOutput>;
};

/** Tools that let an agent run commands and read and write files in one Krova Cube. */
export function krovaTools(options: KrovaToolsOptions): KrovaTools {
  return buildTools(options, RUN_DESCRIPTION);
}

function buildTools(options: KrovaToolsOptions, runDescription: string): KrovaTools {
  const { shell } = options;
  const maxBytes = options.maxOutputBytes ?? DEFAULT_MAX_OUTPUT_BYTES;
  assertMaxOutputBytes(maxBytes);
  const defaultTimeoutMs = options.defaultTimeoutMs ?? DEFAULT_TIMEOUT_MS;

  const krova_run = tool({
    description: runDescription,
    inputSchema: z.object({
      command: z.string().min(1).describe("The command line to run, for example `ls -la`."),
      cwd: z
        .string()
        .min(1)
        .optional()
        .describe("Directory to run in. Defaults to the home directory."),
      timeoutSeconds: z
        .number()
        .int()
        .min(1)
        .max(MAX_TIMEOUT_SECONDS)
        .optional()
        .describe(
          `Stop the command after this many seconds. Default ${Math.round(defaultTimeoutMs / 1000)}.`,
        ),
    }),
    execute: async ({ command, cwd, timeoutSeconds }, { abortSignal }) => {
      abortSignal?.throwIfAborted();
      const run: RunOptions = {
        timeoutMs: timeoutSeconds === undefined ? defaultTimeoutMs : timeoutSeconds * 1000,
      };
      if (cwd !== undefined) run.cwd = cwd;
      const result = await shell.run(command, run);
      const stdout = truncateText(result.stdout, maxBytes);
      const stderr = truncateText(result.stderr, maxBytes);
      return {
        exitCode: result.exitCode,
        ...(result.signal === undefined ? {} : { signal: result.signal }),
        stdout: stdout.text,
        stderr: stderr.text,
        truncated: stdout.truncated || stderr.truncated,
      };
    },
  });

  const krova_read_file = tool({
    description: READ_DESCRIPTION,
    inputSchema: z.object({
      path: z.string().min(1).describe("Absolute path, or relative to the home directory."),
    }),
    execute: async ({ path }, { abortSignal }) => {
      abortSignal?.throwIfAborted();
      const data = await shell.files.read(path);
      if (data.includes(0)) {
        return { path, sizeBytes: data.length, binary: true as const };
      }
      const text = truncateText(Buffer.from(data).toString("utf8"), maxBytes);
      return {
        path,
        sizeBytes: data.length,
        binary: false as const,
        content: text.text,
        truncated: text.truncated,
      };
    },
  });

  const krova_write_file = tool({
    description: WRITE_DESCRIPTION,
    inputSchema: z.object({
      path: z.string().min(1).describe("Absolute path, or relative to the home directory."),
      content: z.string().describe("The full new content of the file."),
      createParents: z
        .boolean()
        .optional()
        .describe("Create missing parent directories first. Default true."),
    }),
    execute: async ({ path, content, createParents }, { abortSignal }) => {
      abortSignal?.throwIfAborted();
      const dir = posix.dirname(path);
      if ((createParents ?? true) && dir !== "." && dir !== "/") {
        const made = await shell.run(["mkdir", "-p", "--", dir], { timeoutMs: defaultTimeoutMs });
        if (made.exitCode !== 0) {
          throw new Error(
            `Could not create ${dir}: ${truncateText(made.stderr.trim(), 1024).text || `exit code ${made.exitCode}`}`,
          );
        }
      }
      await shell.files.write(path, content);
      return { path, bytesWritten: Buffer.byteLength(content, "utf8") };
    },
  });

  const krova_list_files = tool({
    description: LIST_DESCRIPTION,
    inputSchema: z.object({
      path: z.string().min(1).optional().describe("The directory. Defaults to the home directory."),
      maxEntries: z
        .number()
        .int()
        .min(1)
        .max(MAX_LIST_ENTRIES)
        .optional()
        .describe(`List at most this many entries. Default ${DEFAULT_LIST_ENTRIES}.`),
    }),
    execute: async ({ path, maxEntries }, { abortSignal }) => {
      abortSignal?.throwIfAborted();
      const dir = path ?? ".";
      // Stop reading a huge directory instead of holding all of it: `totalEntries` is then a lower bound.
      const all = await shell.files.list(dir, { maxEntries: MAX_LIST_ENTRIES });
      const max = maxEntries ?? DEFAULT_LIST_ENTRIES;
      return {
        path: dir,
        entries: all.slice(0, max),
        totalEntries: all.length,
        totalIsLowerBound: all.length >= MAX_LIST_ENTRIES,
        truncated: all.length > max,
      };
    },
  });

  const krova_remove_file = tool({
    description: REMOVE_DESCRIPTION,
    inputSchema: z.object({
      path: z.string().min(1).describe("Absolute path, or relative to the home directory."),
    }),
    execute: async ({ path }, { abortSignal }) => {
      abortSignal?.throwIfAborted();
      await shell.files.remove(path);
      return { path, removed: true as const };
    },
  });

  return { krova_run, krova_read_file, krova_write_file, krova_list_files, krova_remove_file };
}

export interface CreateKrovaSandboxOptions
  extends ConnectCubeOptions,
    Omit<KrovaToolsOptions, "shell"> {
  /** A `KrovaClient`, or anything with `cubes.ssh(spaceId, cubeId)`. */
  krova: CubeSshSource;
  spaceId: string;
  cubeId: string;
}

export interface KrovaSandbox {
  tools: KrovaTools;
  /** The open connection, for code that wants to run its own commands. */
  shell: KrovaShell;
  /** Close the SSH connection. Call it when the agent is done. */
  close(): Promise<void>;
}

/** Connect to a Cube over SSH and return the tools for it, plus a `close()` for the connection. */
export async function createKrovaSandbox(
  options: CreateKrovaSandboxOptions,
): Promise<KrovaSandbox> {
  const { krova, spaceId, cubeId, maxOutputBytes, defaultTimeoutMs, ...connect } = options;
  const toolOptions: Omit<KrovaToolsOptions, "shell"> = {};
  if (maxOutputBytes !== undefined) toolOptions.maxOutputBytes = maxOutputBytes;
  if (defaultTimeoutMs !== undefined) toolOptions.defaultTimeoutMs = defaultTimeoutMs;
  // Validate before opening a connection so a bad option does not leak one.
  if (maxOutputBytes !== undefined) assertMaxOutputBytes(maxOutputBytes);
  const shell = await connectCube(krova, spaceId, cubeId, connect);
  return {
    tools: krovaTools({ shell, ...toolOptions }),
    shell,
    close: () => shell.close(),
  };
}

export interface CreateKrovaApiSandboxOptions extends Omit<KrovaToolsOptions, "shell"> {
  krova: Pick<KrovaClient, "guest">;
  spaceId: string;
  cubeId: string;
}

/**
 * The same tools as {@link createKrovaSandbox}, over the exec and files API instead of SSH: no
 * SSH key, but the API must be enabled for the Cube and the API key created with permission to
 * run commands and access files. There is no connection to close. A call rejects with a
 * `GuestUnavailableError` where the API is not available.
 */
export function createKrovaApiSandbox(options: CreateKrovaApiSandboxOptions): {
  tools: KrovaTools;
} {
  const { krova, spaceId, cubeId, ...toolOptions } = options;
  const guest = krova.guest(spaceId, cubeId);
  const shell: KrovaShell = {
    run: (command, { cwd, env, timeoutMs } = {}) =>
      guest.run(command, {
        ...(cwd === undefined ? {} : { cwd }),
        ...(env === undefined ? {} : { env }),
        ...(timeoutMs === undefined ? {} : { timeoutMs }),
        // Bounds memory; the tools cut far below this.
        keepOutputBytes: MAX_KEPT_BYTES,
      }),
    files: guest.files,
  };
  return { tools: buildTools({ shell, ...toolOptions }, API_RUN_DESCRIPTION) };
}
