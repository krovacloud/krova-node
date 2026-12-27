import { Command } from "commander";

import { openCubeShell } from "../lib/cube-shell.js";
import { openCubeApi } from "../lib/guest.js";
import { printJSON, printTable } from "../lib/output.js";
import { confirm, printAborted, shouldConfirm } from "../lib/safety.js";
import { getRuntime } from "../lib/runtime.js";

const IDENTITY = ["-i, --identity <file>", "SSH private key file (or set KROVA_SSH_KEY_FILE)"] as const;
const API = ["--api", "use the exec and files API instead of SSH (no SSH key; the API key needs the Run commands and access files permission)"] as const;

/** The file calls over SSH, or over the exec and files API with `--api`. */
async function openFiles(cmd: Command, cubeRef: string, opts: { identity?: string; api?: boolean }) {
  if (!opts.api) return openCubeShell(cmd, cubeRef, opts.identity);
  if (opts.identity !== undefined) throw new Error("--identity is for SSH and cannot be used with --api.");
  const { files } = await openCubeApi(cmd, cubeRef);
  return { files, close: async () => {} };
}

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
    .option(...API)
    .description("list a directory on a Cube: name, kind, size, modified time (UTC) and permission bits")
    .action(async (cubeRef: string, path: string, opts, c: Command) => {
      const rt = getRuntime(c);
      const shell = await openFiles(c, cubeRef, opts);
      try {
        const entries = await shell.files.list(path);
        if (rt.json) return printJSON(entries);
        printTable(
          ["NAME", "KIND", "SIZE", "MODIFIED", "MODE"],
          entries.map((e) => [e.name, e.kind, String(e.sizeBytes), e.modifiedAt, e.permissions])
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
    .option(...API)
    .description("write a file from a Cube to stdout, byte for byte. The whole file is held in memory.")
    .action(async (cubeRef: string, path: string, opts, c: Command) => {
      const shell = await openFiles(c, cubeRef, opts);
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
    .option(...API)
    .description("delete one file or symlink on a Cube. A directory is refused; to remove one, run a command with `krova exec`.")
    .action(async (cubeRef: string, path: string, opts, c: Command) => {
      const rt = getRuntime(c);
      if (shouldConfirm(opts)) {
        const ok = await confirm(`Delete ${path} on cube ${cubeRef}? This cannot be undone. [y/N] `);
        if (!ok) return printAborted(rt.json);
      }
      const shell = await openFiles(c, cubeRef, opts);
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
