import { watch } from "node:fs";
import { basename, resolve } from "node:path";

import type { SyncResult } from "@krovacloud/sdk/ssh";
import { Command } from "commander";

import { printJSON, sanitizeForTerminal } from "../lib/output.js";
import { getRuntime } from "../lib/runtime.js";
import { resolveSshTarget, splitRemote } from "../lib/ssh.js";
import { sshSyncTransport } from "../lib/sync-transport.js";

/** Split `<cube>` or `<cube>:<path>`. An empty path means "not given". */
export function parseSyncTarget(arg: string): { cube: string; path: string | undefined } {
  const remote = splitRemote(arg);
  if (remote) return { cube: remote.cube, path: remote.path === "" ? undefined : remote.path };
  if (arg.trim() === "" || arg.startsWith(":")) {
    throw new Error("sync needs a Cube: krova sync <cube>[:<path>] [localDir]");
  }
  return { cube: arg, path: undefined };
}

/** With no `:path`, the project goes into a folder named after the local one, under the login directory. */
export function defaultRemotePath(localDir: string): string {
  const name = basename(resolve(localDir));
  if (name === "" || name === "." || name === "..") {
    throw new Error("cannot pick a folder name from this local path: name the remote folder, as <cube>:<path>");
  }
  return name;
}

function collectOption(value: string, previous: string[] | undefined): string[] {
  return [...(previous ?? []), value];
}

const LIST_LIMIT = 20;

function listLines(prefix: string, paths: readonly string[]): string {
  // File names can come from the Cube, so they are printed with terminal escapes removed.
  const shown = paths.slice(0, LIST_LIMIT).map((p) => `  ${prefix} ${sanitizeForTerminal(p)}\n`);
  if (paths.length > LIST_LIMIT) shown.push(`  ... and ${paths.length - LIST_LIMIT} more\n`);
  return shown.join("");
}

/** The files a pull left out, with the reason for each (they come from the Cube, so they are cleaned for the terminal). */
function listSkipped(result: SyncResult): string {
  if (result.skippedWhy.length === 0) return "";
  const shown = result.skippedWhy
    .slice(0, LIST_LIMIT)
    .map((s) => `  skipped ${sanitizeForTerminal(s.path)}: ${sanitizeForTerminal(s.reason)}\n`);
  if (result.skippedWhy.length > LIST_LIMIT) shown.push(`  ... and ${result.skippedWhy.length - LIST_LIMIT} more skipped\n`);
  return `${plural(result.skippedWhy.length, "file")} on the Cube not copied:\n${shown.join("")}`;
}

function plural(n: number, word: string): string {
  return `${n} ${word}${n === 1 ? "" : "s"}`;
}

export function describeSync(result: SyncResult, cube: string, remotePath: string): string {
  if (result.direction === "pull") {
    const head = `Copied ${plural(result.transferred.length, "file")} back from ${cube}:${remotePath}\n`;
    return head + listLines("<-", result.transferred) + listSkipped(result);
  }
  const parts = [`${result.unchanged} unchanged`];
  if (result.deleted.length > 0) parts.push(`${result.deleted.length} deleted`);
  if (result.skipped.length > 0) parts.push(`${plural(result.skipped.length, "symlink")} skipped`);
  const head = `Synced ${plural(result.transferred.length, "file")} to ${cube}:${remotePath} (${parts.join(", ")})\n`;
  return head + listLines("->", result.transferred) + listLines("rm", result.deleted);
}

export function syncCommand(): Command {
  return new Command("sync")
    .argument("<target>", "the Cube, as <cube> or <cube>:<path> (default path: a folder named after localDir)")
    .argument("[localDir]", "the local folder", ".")
    .description(
      "copy a local folder to a Cube over SSH, sending only the files whose content changed. The list is what git tracks plus untracked files that are not ignored (a plain walk outside git), never .git or node_modules. With --pull, copies result files from the Cube back instead."
    )
    .option("--pull <path...>", "copy these files or folders, named relative to the Cube folder, back into localDir (sends nothing; put it last)")
    .option("--delete", "remove files on the Cube that are not in the local list (never /, a home directory or a system folder; not .git, node_modules, excluded or git-ignored files)")
    .option("--max-delete <n>", "with --delete: refuse to remove more than this many files on the Cube (default 200; 0 removes none)")
    .option("--exclude <pattern>", "leave out files matching this glob, repeatable (`*.log` anywhere, `build/out` from the root, `tmp/` directories)", collectOption)
    .option("--watch", "keep running and sync again whenever a local file changes (Ctrl-C to stop)")
    .option("-i, --identity <file>", "SSH identity (private key) file, passed to ssh -i")
    .action(async (targetArg: string, localArg: string, opts, cmd: Command) => {
      const { cube, path } = parseSyncTarget(targetArg);
      const pull = (opts.pull as string[] | undefined) ?? [];
      const exclude = (opts.exclude as string[] | undefined) ?? [];
      if (pull.length > 0 && opts.delete) {
        throw new Error("--pull and --delete cannot be combined: a pull never deletes anything");
      }
      if (pull.length > 0 && opts.watch) {
        throw new Error("--watch only pushes; it cannot be combined with --pull");
      }
      let maxDeletes: number | undefined;
      if (opts.maxDelete !== undefined) {
        if (!opts.delete) throw new Error("--max-delete only goes with --delete");
        if (!/^\d+$/.test(String(opts.maxDelete))) throw new Error("--max-delete needs a whole number of 0 or more");
        maxDeletes = Number(opts.maxDelete);
      }
      const localDir = resolve(localArg);
      const remotePath = path ?? defaultRemotePath(localDir);

      // Refuse before any request: the SDK engine repeats these checks, but this keeps a bad target from costing a round trip.
      const { assertDeleteTarget, assertRemoteRoot, compileExcludes, syncDirectory } = await import("@krovacloud/sdk/ssh");
      if (opts.delete) assertDeleteTarget(assertRemoteRoot(remotePath));
      compileExcludes(exclude); // the pattern limits (count, length, characters in all, ** in one)

      const rt = getRuntime(cmd);
      const { info, knownHosts } = await resolveSshTarget(cmd, cube, { requireHostKeys: true });
      const transport = sshSyncTransport({ info, knownHosts, identity: opts.identity as string | undefined });
      const once = () =>
        syncDirectory(transport, localDir, remotePath, {
          exclude,
          delete: Boolean(opts.delete),
          ...(maxDeletes === undefined ? {} : { maxDeletes }),
          pull,
        });

      const report = (result: SyncResult): void => {
        if (rt.json) printJSON({ cube, remotePath, ...result });
        else process.stdout.write(describeSync(result, cube, remotePath));
      };

      const result = await once();
      report(result);
      if (pull.length > 0 && result.transferred.length === 0 && !rt.json) {
        process.stderr.write("note: nothing was found to copy back at those paths\n");
      }
      if (!opts.watch) return;

      process.stderr.write(`Watching ${localDir} (Ctrl-C to stop)\n`);
      await watchAndSync(localDir, async () => {
        const next = await once();
        if (next.transferred.length > 0 || next.deleted.length > 0) report(next);
      });
    });
}

/** Run `sync` once after a quiet moment following each local change, never two at once, until Ctrl-C. */
async function watchAndSync(localDir: string, sync: () => Promise<void>): Promise<void> {
  let running = false;
  let again = false;
  let timer: NodeJS.Timeout | undefined;
  const go = async (): Promise<void> => {
    if (running) {
      again = true;
      return;
    }
    running = true;
    try {
      await sync();
    } catch (err) {
      process.stderr.write(`Error: ${err instanceof Error ? err.message : String(err)}\n`);
    } finally {
      running = false;
      if (again) {
        again = false;
        void go();
      }
    }
  };
  const watcher = watch(localDir, { recursive: true }, (_event, name) => {
    if (name && /(^|[\\/])(\.git|node_modules)([\\/]|$)/.test(name.toString())) return;
    clearTimeout(timer);
    timer = setTimeout(() => void go(), 300);
  });
  await new Promise<void>((done) => {
    const stop = () => done();
    process.once("SIGINT", stop);
    process.once("SIGTERM", stop);
  });
  clearTimeout(timer);
  watcher.close();
}
