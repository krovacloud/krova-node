import { Command } from "commander";

import { openCubeShell } from "../lib/cube-shell.js";
import { printJSON, printTable } from "../lib/output.js";
import { confirm, printAborted, shouldConfirm } from "../lib/safety.js";
import { getRuntime } from "../lib/runtime.js";

const IDENTITY = ["-i, --identity <file>", "SSH private key file (or set KROVA_SSH_KEY_FILE)"] as const;

/** `krova files` — list, print and delete files on a Cube over its SSH (SFTP). Use `krova cp` to copy. */
export function filesCommand(): Command {
  const cmd = new Command("files").description(
    "list, print and delete files on a Cube over its own SSH. Needs a private key file (-i or KROVA_SSH_KEY_FILE); use `krova cp` to copy files."
  );

  cmd
    .command("ls")
    .argument("<cube>", "cube name or ID")
    .argument("[path]", "directory on the Cube (default: the login directory)", ".")
    .option(...IDENTITY)
    .description("list a directory on a Cube: name, kind, size, modified time (UTC) and permission bits")
    .action(async (cubeRef: string, path: string, opts, c: Command) => {
      const rt = getRuntime(c);
      const shell = await openCubeShell(c, cubeRef, opts.identity as string | undefined);
      try {
        const entries = await shell.files.list(path);
        if (rt.json) return printJSON(entries);
        printTable(
          ["NAME", "KIND", "SIZE", "MODIFIED", "MODE"],
          entries.map((e) => [e.name, e.kind, String(e.sizeBytes), e.modifiedAt, e.mode.toString(8).padStart(4, "0")])
        );
      } finally {
        await shell.close();
      }
    });

  cmd
    .command("cat")
    .argument("<cube>", "cube name or ID")
    .argument("<path>", "file on the Cube")
    .option(...IDENTITY)
    .description("write a file from a Cube to stdout, byte for byte. The whole file is held in memory.")
    .action(async (cubeRef: string, path: string, opts, c: Command) => {
      const shell = await openCubeShell(c, cubeRef, opts.identity as string | undefined);
      try {
        const data = await shell.files.read(path);
        // Wait for the write to drain: a pipe may be slower than the process.
        await new Promise<void>((resolve, reject) =>
          process.stdout.write(data, (err) => (err ? reject(err) : resolve()))
        );
      } finally {
        await shell.close();
      }
    });

  cmd
    .command("rm")
    .argument("<cube>", "cube name or ID")
    .argument("<path>", "file or symlink on the Cube")
    .option("-y, --yes", "skip the confirmation prompt")
    .option(...IDENTITY)
    .description("delete one file or symlink on a Cube. A directory is refused; to remove one, run a command with `krova exec`.")
    .action(async (cubeRef: string, path: string, opts, c: Command) => {
      const rt = getRuntime(c);
      if (shouldConfirm(opts)) {
        const ok = await confirm(`Delete ${path} on cube ${cubeRef}? This cannot be undone. [y/N] `);
        if (!ok) return printAborted(rt.json);
      }
      const shell = await openCubeShell(c, cubeRef, opts.identity as string | undefined);
      try {
        await shell.files.remove(path);
      } finally {
        await shell.close();
      }
      if (rt.json) return printJSON({ path, result: "removed" });
      process.stdout.write(`Removed ${path}\n`);
    });

  return cmd;
}
