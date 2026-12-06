import { Command } from "commander";

import { prepareDockerHost, runDocker, type PreparedDockerHost } from "../lib/docker-host.js";
import { printJSON } from "../lib/output.js";
import { getRuntime } from "../lib/runtime.js";

const IDENTITY = ["-i, --identity <file>", "SSH private key file for the entry (default: KROVA_SSH_KEY_FILE, else ssh picks one)"] as const;
const ALIAS = ["--alias <name>", "host alias in the ssh config entry and the url (default: krova-<cube id>)"] as const;
const ADD_INCLUDE = [
  "--add-include",
  "add an Include line for the saved entries to the top of ~/.ssh/config (a backup of the original is kept); without it, nothing in ~/.ssh is touched",
] as const;

/** What to tell the user when the entries are saved but ssh does not read them yet. */
function includeNote(p: PreparedDockerHost): string | undefined {
  if (p.include.status !== "not-added") return undefined;
  return (
    `note: ssh does not read ${p.files.configFile} yet. Add this line at the top of ~/.ssh/config, above any Host line, or run again with --add-include:\n` +
    `  ${p.include.line}\n`
  );
}

/** `krova docker-env` and `krova docker-context` — run the local `docker` against a Cube's Docker engine over SSH. */
export function dockerEnvCommand(): Command {
  return new Command("docker-env")
    .argument("<cube>", "cube name or ID")
    .description(
      "print the DOCKER_HOST line that points docker at a Cube's engine over SSH, for `eval \"$(krova docker-env <cube>)\"`. Saves the ssh entry and the Cube's pinned host keys under the config directory; bind mounts and paths then resolve on the Cube, not on this machine."
    )
    .option(...IDENTITY)
    .option(...ALIAS)
    .option(...ADD_INCLUDE)
    .action(async (cubeRef: string, opts, cmd: Command) => {
      const rt = getRuntime(cmd);
      const prepared = await prepareDockerHost(cmd, cubeRef, {
        identity: opts.identity as string | undefined,
        alias: opts.alias as string | undefined,
        addInclude: Boolean(opts.addInclude),
      });
      const note = includeNote(prepared);
      if (note) process.stderr.write(note);
      if (rt.json) {
        return printJSON({
          alias: prepared.host.alias,
          url: prepared.host.url,
          env: prepared.host.env,
          configFile: prepared.files.configFile,
          knownHostsFile: prepared.files.knownHostsFile,
          include: prepared.include,
        });
      }
      process.stdout.write(`export ${prepared.host.env}\n`);
    });
}

export function dockerContextCommand(): Command {
  return new Command("docker-context")
    .argument("<cube>", "cube name or ID")
    .description(
      "create (or update) a docker context that runs docker against a Cube's engine over SSH. The default context is not changed: use it with `docker --context <name> ...` or `docker context use <name>`."
    )
    .option("--name <name>", "context name (default: the alias, krova-<cube id>)")
    .option(...IDENTITY)
    .option(...ALIAS)
    .option(...ADD_INCLUDE)
    .action(async (cubeRef: string, opts, cmd: Command) => {
      const rt = getRuntime(cmd);
      const prepared = await prepareDockerHost(cmd, cubeRef, {
        identity: opts.identity as string | undefined,
        alias: opts.alias as string | undefined,
        addInclude: Boolean(opts.addInclude),
      });
      const name = (opts.name as string | undefined) ?? prepared.host.alias;
      if (name.startsWith("-")) throw new Error("the context name must not start with '-'");
      const dockerFlags = ["--docker", `host=${prepared.host.url}`];
      const exists = (await runDocker(["context", "inspect", name])).code === 0;
      const done = exists
        ? await runDocker(["context", "update", name, ...dockerFlags])
        : await runDocker(["context", "create", name, ...dockerFlags, "--description", `Krova Cube ${cubeRef}`]);
      if (done.code !== 0) {
        throw new Error(`docker context ${exists ? "update" : "create"} failed: ${done.stderr.trim() || `exit code ${done.code}`}`);
      }
      const note = includeNote(prepared);
      if (note) process.stderr.write(note);
      if (rt.json) {
        return printJSON({
          context: name,
          result: exists ? "updated" : "created",
          url: prepared.host.url,
          include: prepared.include,
        });
      }
      process.stdout.write(
        `${exists ? "Updated" : "Created"} docker context ${name} (${prepared.host.url}).\n` +
          `Use it once:   docker --context ${name} ps\n` +
          `Switch to it:  docker context use ${name}   (back: docker context use default)\n`
      );
    });
}
