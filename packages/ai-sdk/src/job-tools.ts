import type {
  RunJobClient,
  RunJobOptions,
  RunJobResult,
  RunJobSpec,
  SyncOptions,
  SyncResult,
} from "@krovacloud/sdk/ssh";
import {
  assertPullPath,
  compileExcludes,
  MAX_EXCLUDE_LENGTH,
  MAX_EXCLUDE_PATTERNS,
  runJob as sdkRunJob,
} from "@krovacloud/sdk/ssh";
import { type Tool, tool } from "ai";
import { z } from "zod";
import { assertMaxOutputBytes, DEFAULT_MAX_OUTPUT_BYTES, truncateText } from "./truncate.js";

/** How many file names a tool result lists. The counts are always exact. */
const MAX_LISTED_FILES = 100;
const MAX_TIMEOUT_SECONDS = 3600;

/** The part of a `CubeShell` that `krovaSyncTool` uses. A real `CubeShell` satisfies it. */
export interface KrovaSyncShell {
  files: {
    sync(localDir: string, remotePath: string, options?: SyncOptions): Promise<SyncResult>;
  };
}

export interface KrovaSyncToolOptions {
  /** An open connection to a Cube, from `connectCube` in `@krovacloud/sdk/ssh`. */
  shell: KrovaSyncShell;
  /** The local folder the tool may copy from and into. The model cannot name another. */
  localDir: string;
  /** The folder on the Cube it copies to and from. The model cannot name another. */
  remotePath: string;
}

export interface SyncToolInput {
  delete?: boolean | undefined;
  exclude?: string[] | undefined;
  pull?: string[] | undefined;
}

export interface SyncToolOutput {
  direction: "push" | "pull";
  transferredCount: number;
  /** The first 100 paths. */
  transferred: string[];
  unchanged: number;
  deletedCount: number;
  deleted: string[];
  skippedSymlinks: number;
  /** Push: symlinks not sent. Pull: files the name rules refused to write. The first 100, each with a reason. */
  skipped: { path: string; reason: string }[];
  skippedCount: number;
}

const SYNC_DESCRIPTION =
  "Copy the project folder to the Cube, sending only the files whose content changed (git-tracked and untracked files that are not ignored; never .git or node_modules). With `pull`, copy those files or folders (named relative to the Cube folder) from the Cube back into the project folder instead. `delete` removes files on the Cube that are not in the project.";

function describe(result: SyncResult): SyncToolOutput {
  return {
    direction: result.direction,
    transferredCount: result.transferred.length,
    transferred: result.transferred.slice(0, MAX_LISTED_FILES),
    unchanged: result.unchanged,
    deletedCount: result.deleted.length,
    deleted: result.deleted.slice(0, MAX_LISTED_FILES),
    skippedSymlinks: result.direction === "push" ? result.skipped.length : 0,
    skipped: result.skippedWhy.slice(0, MAX_LISTED_FILES),
    skippedCount: result.skippedWhy.length,
  };
}

/**
 * A tool that copies one fixed local folder to one fixed folder on a Cube, or copies result
 * files back. The folders are options, not tool input, so a model can only choose what moves
 * inside them.
 */
export function krovaSyncTool(options: KrovaSyncToolOptions): Tool<SyncToolInput, SyncToolOutput> {
  const { shell, localDir, remotePath } = options;
  return tool({
    description: SYNC_DESCRIPTION,
    inputSchema: z.object({
      delete: z
        .boolean()
        .optional()
        .describe("Remove files on the Cube that are not in the project. Not with pull."),
      exclude: z
        .array(z.string().min(1).max(MAX_EXCLUDE_LENGTH))
        .max(MAX_EXCLUDE_PATTERNS)
        .superRefine((patterns, ctx) => {
          // The engine's own limits (characters in all, `**` in a pattern), so a bad list is refused with the input.
          try {
            compileExcludes(patterns);
          } catch (err) {
            ctx.addIssue({
              code: "custom",
              message: err instanceof Error ? err.message : String(err),
            });
          }
        })
        .optional()
        .describe("Globs to leave out, such as `*.log` or `build/`."),
      pull: z
        .array(z.string().min(1).max(1024))
        .min(1)
        .max(64)
        .optional()
        .describe(
          "Copy these Cube paths back into the project folder instead of sending files. Never anything under .git, node_modules, .husky, .vscode or .envrc.",
        ),
    }),
    execute: async ({ delete: del, exclude, pull }, { abortSignal }) => {
      abortSignal?.throwIfAborted();
      // A pull writes what the Cube sends onto this machine: refuse a path that could carry code
      // (a `.git` with hooks or a config) before any connection work is done.
      for (const p of pull ?? []) assertPullPath(p);
      const sync: SyncOptions = {};
      if (del !== undefined) sync.delete = del;
      if (exclude !== undefined) sync.exclude = exclude;
      if (pull !== undefined) sync.pull = pull;
      return describe(await shell.files.sync(localDir, remotePath, sync));
    },
  });
}

export interface KrovaRunJobToolOptions extends Omit<RunJobSpec, "localDir"> {
  /** `KrovaClient`, or anything with the four `cubes` methods `runJob` uses. */
  krova: RunJobClient;
  /** The local folder each job copies to its Cube. The model cannot name another. */
  localDir: string;
  /** Leave each Cube running afterwards. Default false: every job's Cube is deleted. */
  keep?: boolean;
  /** Cap for each of stdout and stderr, in bytes. Default 32768. */
  maxOutputBytes?: number;
  /** Command timeout when the model gives none, in milliseconds. Default none. */
  defaultTimeoutMs?: number;
  /** Replace `runJob`, for tests. */
  runJob?: typeof sdkRunJob;
}

export interface RunJobToolInput {
  command: string;
  pull?: string[] | undefined;
  env?: Record<string, string> | undefined;
  timeoutSeconds?: number | undefined;
}

export interface RunJobToolOutput {
  /** `null` when a signal ended the command. */
  exitCode: number | null;
  signal?: string;
  stdout: string;
  stderr: string;
  /** True when stdout or stderr was cut to the output cap. */
  truncated: boolean;
  /** Paths copied back into the project folder. */
  pulled: string[];
  pullError?: string;
  cubeId: string;
  /** True when this call deleted the Cube. */
  deleted: boolean;
  /** True when the Cube was left running on purpose (`keep`): it still bills until its delete deadline. */
  kept: boolean;
  /** True when the connection dropped while the command ran: `exitCode` is null for that, not for a signal. */
  connectionLost?: true;
  deleteError?: string;
}

const RUN_JOB_DESCRIPTION =
  "Run one command, such as a test suite, on a new throwaway Krova Cube (CPU-only Linux VM): the project folder is copied to it, the command runs there, files named in `pull` are copied back, and the Cube is deleted. Returns the command's exit code, stdout and stderr. Each call is a new Cube, so nothing carries over between calls.";

/** A tool that runs a command on a throwaway Cube with {@link sdkRunJob} and returns the result. */
export function krovaRunJobTool(
  options: KrovaRunJobToolOptions,
): Tool<RunJobToolInput, RunJobToolOutput> {
  const { krova, keep, maxOutputBytes, defaultTimeoutMs, runJob = sdkRunJob, ...spec } = options;
  const maxBytes = maxOutputBytes ?? DEFAULT_MAX_OUTPUT_BYTES;
  assertMaxOutputBytes(maxBytes);

  return tool({
    description: RUN_JOB_DESCRIPTION,
    inputSchema: z.object({
      command: z.string().min(1).describe("The command line to run, for example `npm test`."),
      pull: z
        .array(z.string().min(1))
        .optional()
        .describe(
          "Files or folders, relative to the project folder on the Cube, to copy back when the command ends, pass or fail.",
        ),
      env: z
        .record(z.string(), z.string())
        .optional()
        .describe("Environment variables for the command."),
      timeoutSeconds: z
        .number()
        .int()
        .min(1)
        .max(MAX_TIMEOUT_SECONDS)
        .optional()
        .describe("Stop the command after this many seconds."),
    }),
    execute: async ({ command, pull, env, timeoutSeconds }, { abortSignal }) => {
      abortSignal?.throwIfAborted();
      const job: RunJobOptions = {};
      if (pull !== undefined) job.pull = pull;
      if (env !== undefined) job.env = env;
      if (keep !== undefined) job.keep = keep;
      const timeoutMs = timeoutSeconds === undefined ? defaultTimeoutMs : timeoutSeconds * 1000;
      if (timeoutMs !== undefined) job.timeoutMs = timeoutMs;
      if (abortSignal) job.signal = abortSignal;
      const result: RunJobResult = await runJob(krova, spec as RunJobSpec, command, job);
      const stdout = truncateText(result.stdout, maxBytes);
      const stderr = truncateText(result.stderr, maxBytes);
      return {
        exitCode: result.exitCode,
        ...(result.signal === undefined ? {} : { signal: result.signal }),
        stdout: stdout.text,
        stderr: stderr.text,
        truncated: stdout.truncated || stderr.truncated,
        pulled: result.pulled?.transferred ?? [],
        ...(result.pullError === undefined ? {} : { pullError: result.pullError }),
        cubeId: result.cubeId,
        deleted: result.deleted,
        kept: result.kept,
        ...(result.connectionLost ? { connectionLost: true as const } : {}),
        ...(result.deleteError === undefined ? {} : { deleteError: result.deleteError }),
      };
    },
  });
}
