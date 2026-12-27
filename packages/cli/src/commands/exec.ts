import { Command } from "commander";

import { execOverApi } from "../lib/guest.js";

import { buildExecRemoteCommand, parseCommandTimeout } from "../lib/exec-command.js";
import {
  buildSCPArgs,
  buildSSHArgs,
  execInherit,
  parseCpOperands,
  resolveSshTarget,
} from "../lib/ssh.js";

const collect = (v: string, acc: string[]) => {
  acc.push(v);
  return acc;
};

export function execCommand(): Command {
  return new Command("exec")
    .argument("<cube>", "cube name or ID")
    .argument("<command...>", "command to run (after --)")
    .description(
      "run a command on a Cube over SSH without a terminal, and exit with its exit code. The words after -- are joined with spaces and run by the remote shell, like ssh."
    )
    .option("-i, --identity <file>", "SSH identity (private key) file, passed to ssh -i")
    .option("--cwd <dir>", "run the command in this directory on the Cube (quoted for you)")
    .option("-e, --env <NAME=value>", "set an environment variable for the command (repeatable; the value is quoted for you)", collect, [])
    .option("--command-timeout <duration>", "stop the command after this long (for example 90, 30s, 2m) and exit with 124; the global --timeout is the API request timeout")
    .option("--api", "use the exec and files API instead of SSH: no SSH key, but the Cube must be running on a host that serves the guest gateway and your API key must have the Run commands and access files permission. Local stdin is not sent.")
    .action(async (cubeRef: string, command: string[], opts, cmd: Command) => {
      if (!command.some((w) => w.trim())) {
        throw new Error("exec needs a command to run, e.g. krova exec <cube> -- uname -a");
      }
      const timeoutMs = parseCommandTimeout(opts.commandTimeout as string | undefined);
      if (opts.api) {
        if (opts.identity !== undefined) throw new Error("--identity is for SSH and cannot be used with --api.");
        process.exitCode = await execOverApi(cmd, cubeRef, command, {
          cwd: opts.cwd as string | undefined,
          env: opts.env as string[],
          timeoutMs,
        });
        return;
      }
      const remoteCmd = await buildExecRemoteCommand(command, {
        cwd: opts.cwd as string | undefined,
        env: opts.env as string[],
      });
      const { info, knownHosts } = await resolveSshTarget(cmd, cubeRef, { requireHostKeys: true });
      const args = buildSSHArgs(info, {
        preArgs: ["-T"],
        identity: opts.identity as string | undefined,
        knownHosts,
        remoteCmd,
      });
      process.exitCode = await execInherit("ssh", args, timeoutMs === undefined ? {} : { timeoutMs });
    });
}

export function cpCommand(): Command {
  return new Command("cp")
    .argument("<src>", "source: a local path or <cube>:<path>")
    .argument("<dst>", "destination: a local path or <cube>:<path>")
    .description(
      "copy files between this machine and a Cube over scp. Exactly one side is <cube>:<path> (cube by name or ID)."
    )
    .option("-r, --recursive", "copy directories recursively")
    .option("-i, --identity <file>", "SSH identity (private key) file, passed to scp -i")
    .action(async (src: string, dst: string, opts, cmd: Command) => {
      const operands = parseCpOperands(src, dst);
      const { info, knownHosts } = await resolveSshTarget(cmd, operands.cube, { requireHostKeys: true });
      const args = buildSCPArgs(info, {
        knownHosts,
        identity: opts.identity as string | undefined,
        recursive: Boolean(opts.recursive),
        operands,
      });
      process.exitCode = await execInherit("scp", args);
    });
}
