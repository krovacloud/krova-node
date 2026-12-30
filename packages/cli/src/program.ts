import { Command } from "commander";

import { billingCommand, capCommand, scalingCommand, usageCommand } from "./commands/app-billing.js";
import { appsCommand } from "./commands/apps.js";
import { authCommand } from "./commands/auth.js";
import { backupsCommand } from "./commands/backups.js";
import { buildCommand } from "./commands/build.js";
import { dbCommand } from "./commands/db.js";
import { envCommand } from "./commands/env.js";
import { configCommand, initCommand } from "./commands/init.js";
import { deployCommand, launchCommand } from "./commands/launch.js";
import { deploymentsCommand } from "./commands/deployments.js";
import { logsCommand } from "./commands/logs.js";
import { projectsCommand } from "./commands/projects.js";
import { imagesCommand, pricingCommand, regionsCommand } from "./commands/catalog.js";
import { completionCommand } from "./commands/completion.js";
import { contextCommand } from "./commands/context.js";
import { cubesCommand, rootGetCommand, rootListCommand } from "./commands/cubes.js";
import { dockerContextCommand, dockerEnvCommand } from "./commands/docker.js";
import { domainsCommand } from "./commands/domains.js";
import { filesCommand } from "./commands/files.js";
import { importsCommand } from "./commands/imports.js";
import { poolCommand } from "./commands/pool.js";
import { previewsCommand } from "./commands/previews.js";
import { loginCommand } from "./commands/login.js";
import { mountsCommand } from "./commands/mounts.js";
import { snapshotsCommand } from "./commands/snapshots.js";
import { templatesCommand } from "./commands/templates.js";
import { volumesCommand } from "./commands/volumes.js";
import { mysqlCommand, psqlCommand, redisCommand } from "./commands/dbclients.js";
import { cpCommand, execCommand } from "./commands/exec.js";
import { runCommand } from "./commands/run.js";
import { sshCommand } from "./commands/ssh.js";
import { syncCommand } from "./commands/sync.js";
import { connectCommand, tunnelCommand } from "./commands/tunnel.js";
import { tcpCommand } from "./commands/tcp.js";
import { updateCommand } from "./commands/update.js";
import { CLI_VERSION, versionCommand } from "./commands/version.js";
import { webhooksCommand } from "./commands/webhooks.js";
import { whoamiCommand } from "./commands/whoami.js";
import { parseOutputFormat } from "./lib/output-format.js";
import { sandboxCommand } from "./commands/sandbox.js";

// cobra-style persistent flags: usable on any command, before or after it.
// Skips a flag a command already defines locally (e.g. login's own --context).
const applyGlobals = (cmd: Command): void => {
  const have = new Set(cmd.options.map((o) => o.long));
  const add = (flags: string, desc: string, def?: string) => {
    const long = flags.split(/[ ,<[]/).find((f) => f.startsWith("--"));
    if (long && !have.has(long)) cmd.option(flags, desc, def);
  };
  add("--api-key <key>", "Krova Cloud API key (overrides env and context)");
  add("--space <id>", "Space ID (overrides KROVA_SPACE_ID and context)");
  add("--base-url <url>", "override the API base URL (https, or http only to localhost)");
  add("--allow-insecure-base-url", "allow an http:// base URL to a host other than localhost; the API key is then sent unencrypted");
  add("--context <name>", "use a named context (overrides KROVA_CONTEXT)");
  add("--json", "output machine-readable JSON instead of a table");
  add("-o, --output <format>", "output format: table (default) or json; -o json is the same as --json");
  add("--timeout <duration>", "per-request timeout", "30s");
  for (const c of cmd.commands) applyGlobals(c);
};

/**
 * Build the whole `krova` command tree, without parsing anything. `index.ts`
 * parses `process.argv` with it, and the parity test walks it to check that
 * every API operation has a command and every flag it should.
 */
export function buildProgram(): Command {
  const program = new Command();
  program
    .name("krova")
    .description(
      "krova is the command-line interface for Krova Cloud — manage Cubes (Firecracker microVMs), browse the catalog, and receive webhooks."
    )
    .version(CLI_VERSION, "-v, --version", "print the krova CLI version")
    .showHelpAfterError();

  program.addCommand(loginCommand());
  program.addCommand(authCommand());
  program.addCommand(contextCommand());
  program.addCommand(whoamiCommand());
  program.addCommand(launchCommand());
  program.addCommand(deployCommand());
  program.addCommand(appsCommand());
  program.addCommand(deploymentsCommand());
  program.addCommand(logsCommand());
  program.addCommand(envCommand());
  program.addCommand(mountsCommand());
  program.addCommand(volumesCommand());
  program.addCommand(buildCommand());
  program.addCommand(projectsCommand());
  program.addCommand(usageCommand());
  program.addCommand(billingCommand());
  program.addCommand(capCommand());
  program.addCommand(scalingCommand());
  program.addCommand(dbCommand());
  program.addCommand(initCommand());
  program.addCommand(configCommand());
  program.addCommand(cubesCommand());
  program.addCommand(poolCommand());
  program.addCommand(domainsCommand());
  program.addCommand(previewsCommand());
  program.addCommand(importsCommand());
  program.addCommand(snapshotsCommand());
  program.addCommand(templatesCommand());
  program.addCommand(backupsCommand());
  program.addCommand(tcpCommand());
  program.addCommand(sshCommand());
  program.addCommand(tunnelCommand());
  program.addCommand(connectCommand());
  program.addCommand(psqlCommand());
  program.addCommand(redisCommand());
  program.addCommand(mysqlCommand());
  program.addCommand(execCommand());
  program.addCommand(cpCommand());
  program.addCommand(syncCommand());
  program.addCommand(runCommand());
  program.addCommand(filesCommand());
  program.addCommand(dockerContextCommand());
  program.addCommand(dockerEnvCommand());
  program.addCommand(rootListCommand()); // `krova list` (alias `ls`)
  program.addCommand(rootGetCommand()); // `krova get`
  program.addCommand(regionsCommand());
  program.addCommand(imagesCommand());
  program.addCommand(pricingCommand());
  program.addCommand(webhooksCommand());
  program.addCommand(versionCommand());
  program.addCommand(updateCommand());
  program.addCommand(completionCommand());
  program.addCommand(sandboxCommand());

  applyGlobals(program);

  // Reject a bad `-o` before any command runs, with a one-line error.
  program.hook("preAction", (_root, actionCmd) => {
    parseOutputFormat((actionCmd.optsWithGlobals() as { output?: unknown }).output);
  });

  return program;
}
