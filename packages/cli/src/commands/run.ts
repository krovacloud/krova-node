import { constants as osConstants } from "node:os";

import type { RunJobResult } from "@krovacloud/sdk/ssh";
import { Command } from "commander";

import { loadIdentity } from "../lib/cube-shell.js";
import { printJSON } from "../lib/output.js";
import { resolveCube } from "../lib/resolve.js";
import { getRuntime, makeClient, resolveSpace } from "../lib/runtime.js";
import { parseWaitSeconds } from "../lib/wait.js";
import { parseDuration } from "./cubes.js";

/** Parse repeated `KEY=VALUE` flags. The split is at the first `=`, so a value may be empty or hold `=`. */
export function parseEnvPairs(raws: readonly string[]): Record<string, string> {
  const env = new Map<string, string>();
  for (const raw of raws) {
    const eq = raw.indexOf("=");
    if (eq < 1) throw new Error(`--env must look like KEY=VALUE (got "${raw}")`);
    const name = raw.slice(0, eq);
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(name)) {
      throw new Error(`--env has an invalid variable name: "${name}"`);
    }
    if (env.has(name)) throw new Error(`--env names "${name}" twice`);
    env.set(name, raw.slice(eq + 1));
  }
  return Object.fromEntries(env);
}

function collectOption(value: string, previous: string[] | undefined): string[] {
  return [...(previous ?? []), value];
}

/** Exit status when the connection to the Cube dropped under the command: 255, as `ssh` itself uses for a connection error. */
const CONNECTION_LOST_EXIT = 255;

/** Exit status for the CLI: the command's own code, or 128 plus the signal number as a shell reports it. */
function exitStatus(result: Pick<RunJobResult, "exitCode" | "signal" | "connectionLost">): number {
  if (result.connectionLost) return CONNECTION_LOST_EXIT;
  if (result.exitCode !== null) return result.exitCode;
  if (result.signal) {
    const n = osConstants.signals[`SIG${result.signal.replace(/^SIG/, "")}` as NodeJS.Signals];
    if (n) return 128 + n;
  }
  return 1;
}

const POSITIVE = (flag: string, raw: string | undefined, fallback: number): number => {
  if (raw === undefined) return fallback;
  const n = Number(raw);
  if (!/^\d+$/.test(raw) || !Number.isInteger(n) || n < 1) {
    throw new Error(`${flag} must be a whole number, 1 or more (got "${raw}")`);
  }
  return n;
};

export function runCommand(): Command {
  return new Command("run")
    .argument("<command...>", "command to run on the Cube (after --)")
    .description(
      "run a command on a throwaway Cube and exit with its exit code: creates a sandbox, syncs the current folder to it (see `krova sync`), runs the command in that folder with its output streamed, copies --pull paths back, and deletes the Cube, also on failure and on Ctrl-C. The Cube also deletes itself after --delete-after, even if this process dies."
    )
    .option("--cube <cube>", "run on this existing Cube instead of creating one (needs --identity; the Cube is never deleted; a paused one is resumed and left running)")
    .option("--image <slug>", "OS image slug for the new Cube (see `krova images`)")
    .option("--from-snapshot <id>", "create the new Cube from this snapshot or template instead of an image")
    .option("--name <name>", "name for the new Cube (default job-<random>)")
    .option("--vcpu <n>", "number of vCPUs (default 1)")
    .option("--ram <gb>", "RAM in GB (default 1)")
    .option("--disk <gb>", "disk size in GB (default 10)")
    .option("--region <slug>", "region slug (see `krova regions`); 'auto' picks any region with capacity")
    .option("--delete-after <duration>", "safety net: Krova deletes the new Cube this long from now, 5m to 30d (default 2h)")
    .option("--keep", "leave the new Cube running when the command ends (it still deletes itself at the --delete-after deadline)")
    .option("--pull <path...>", "copy these files or folders, named relative to the Cube folder, back into the current folder when the command ends, pass or fail (put it last before --)")
    .option("--dir <path>", "folder on the Cube to sync to and run in, absolute or relative to the login directory (default krova-job)")
    .option("--exclude <pattern>", "leave out files matching this glob when syncing, repeatable", collectOption)
    .option("--env <KEY=VALUE>", "environment variable for the command, repeatable", collectOption)
    .option("-i, --identity <file>", "SSH private key file: logs in to --cube, or becomes the new Cube's key (default: a key made for this run)")
    .option("--wait-timeout <seconds>", "give up if the Cube is not running and reachable over SSH after this many seconds (default 300)")
    .option("--run-timeout <seconds>", "stop the command after this many seconds (default: no limit)")
    .action(async (command: string[], opts, cmd: Command) => {
      if (!command.some((w) => w.trim())) {
        throw new Error("run needs a command to run, e.g. krova run --image ubuntu-24.04 -- npm test");
      }
      if (opts.cube && (opts.image || opts.fromSnapshot)) {
        throw new Error("--cube runs on an existing Cube, so it cannot be combined with --image or --from-snapshot");
      }
      if (opts.cube && !opts.identity) {
        throw new Error("--cube needs --identity <file>: the private key that logs in to that Cube");
      }
      if (!opts.cube && !opts.image && !opts.fromSnapshot) {
        throw new Error("run needs --image <slug> (see `krova images`), --from-snapshot <id> or --cube <cube>");
      }
      if (opts.image && opts.fromSnapshot) {
        throw new Error("--image and --from-snapshot cannot be used together: a snapshot carries its own image");
      }
      const deleteAfterMinutes = opts.deleteAfter === undefined ? undefined : parseDuration("--delete-after", opts.deleteAfter);
      const env = parseEnvPairs((opts.env as string[] | undefined) ?? []);
      const waitTimeoutMs = opts.waitTimeout === undefined ? undefined : parseWaitSeconds(opts.waitTimeout, "--wait-timeout") * 1000;
      const runTimeoutMs = opts.runTimeout === undefined ? undefined : parseWaitSeconds(opts.runTimeout, "--run-timeout") * 1000;
      const vcpu = POSITIVE("--vcpu", opts.vcpu, 1);
      const ramGb = POSITIVE("--ram", opts.ram, 1);
      const diskGb = opts.disk === undefined ? undefined : POSITIVE("--disk", opts.disk, 10);
      const key = opts.identity ? loadIdentity(opts.identity as string) : undefined;

      const rt = getRuntime(cmd);
      const client = makeClient(rt.res);
      const space = await resolveSpace(rt);
      const cubeId = opts.cube ? await resolveCube(client, space, opts.cube as string) : undefined;
      const { runJob, RunJobError } = await import("@krovacloud/sdk/ssh");

      const note = (m: string) => {
        if (!rt.json) process.stderr.write(`krova: ${m}\n`);
      };

      // First Ctrl-C asks the job to stop and clean up; a second one leaves at once.
      const abort = new AbortController();
      let interrupts = 0;
      const onSigint = () => {
        if (++interrupts > 1) process.exit(130);
        // An existing Cube (--cube) is never deleted, so only say "deleting" when this run made one.
        note(`interrupted: stopping${cubeId ? "" : " and deleting the Cube"} (Ctrl-C again to leave now)`);
        abort.abort();
      };
      process.on("SIGINT", onSigint);
      process.on("SIGTERM", onSigint);

      try {
        const result = await runJob(
          client,
          {
            spaceId: space,
            ...(cubeId ? { cubeId } : {}),
            ...(opts.image ? { image: opts.image as string } : {}),
            ...(opts.fromSnapshot ? { snapshotId: opts.fromSnapshot as string } : {}),
            ...(opts.name ? { name: opts.name as string } : {}),
            vcpu,
            ramGb,
            ...(diskGb !== undefined ? { diskGb } : {}),
            ...(opts.region ? { region: opts.region as string } : {}),
            ...(deleteAfterMinutes !== undefined ? { deleteAfterMinutes } : {}),
            localDir: process.cwd(),
            ...(opts.dir ? { remotePath: opts.dir as string } : {}),
            exclude: (opts.exclude as string[] | undefined) ?? [],
            ...(key !== undefined
              ? { privateKey: key.privateKey, ...(key.passphrase === undefined ? {} : { passphrase: key.passphrase }) }
              : {}),
          },
          command,
          {
            pull: (opts.pull as string[] | undefined) ?? [],
            keep: Boolean(opts.keep),
            env,
            ...(runTimeoutMs !== undefined ? { timeoutMs: runTimeoutMs } : {}),
            ...(waitTimeoutMs !== undefined ? { waitTimeoutMs } : {}),
            signal: abort.signal,
            ...(rt.json
              ? {}
              : {
                  onStdout: (c: string) => void process.stdout.write(c),
                  onStderr: (c: string) => void process.stderr.write(c),
                }),
            onStatus: note,
          },
        );

        if (rt.json) printJSON(result);
        if (result.connectionLost) {
          process.stderr.write(
            `Error: lost the connection to Cube ${result.cubeId} while the command was running, so the job was cut off.${result.deleted ? "" : " The command may still be running on the Cube."}\n`
          );
        }
        if (result.deleted) note(`Cube ${result.cubeId} deleted`);
        if (result.pullError) process.stderr.write(`Error: could not copy the results back: ${result.pullError}\n`);
        if (result.kept) {
          note(`Cube ${result.cubeId} kept${result.deleteAt ? `; Krova deletes it at ${result.deleteAt}` : ""}. Delete it with: krova cubes delete ${result.cubeId}`);
        }
        if (result.deleteError) {
          process.stderr.write(
            `Warning: Cube ${result.cubeId} was NOT deleted (${result.deleteError}). It keeps billing until ${result.deleteAt ?? "you delete it"}: krova cubes delete ${result.cubeId}\n`
          );
        }
        const status = exitStatus(result);
        process.exitCode = status === 0 && result.pullError ? 1 : status;
      } catch (err) {
        if (err instanceof RunJobError) {
          if (err.deleteError) {
            process.stderr.write(
              `Warning: Cube ${err.cubeId} was NOT deleted (${err.deleteError}). Delete it with: krova cubes delete ${err.cubeId}\n`
            );
          }
          if (err.aborted) {
            note(
              !err.cubeId
                ? "stopped"
                : cubeId
                  ? `stopped; Cube ${err.cubeId} was left as it is`
                  : err.deleted
                    ? `Cube ${err.cubeId} deleted`
                    : `Cube ${err.cubeId} was not deleted`,
            );
            process.exitCode = 130;
            return;
          }
          if (err.cubeId && err.deleted) note(`Cube ${err.cubeId} deleted`);
        }
        throw err;
      } finally {
        process.off("SIGINT", onSigint);
        process.off("SIGTERM", onSigint);
      }
    });
}
