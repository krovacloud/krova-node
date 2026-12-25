import { type Cube, KrovaError, type UpdateCubeInput } from "@krovacloud/sdk";
import { Command, Option } from "commander";

import {
  type CatalogSource,
  type KeyFiles,
  type PromptIO,
  DEFAULT_RESOURCES,
  PromptAbortError,
  confirmCreate,
  createReadlineIO,
  defaultKeyFiles,
  isInteractive,
  promptCreate,
  summarize,
} from "../lib/create-prompt.js";
import { cubeBillingCommands } from "./cube-billing.js";
import { importCubeCmd } from "./imports.js";
import { parseCubeName, parseSize } from "../lib/cube-input.js";
import { printJSON, printKeyValue, printTable } from "../lib/output.js";
import { resolveCube } from "../lib/resolve.js";
import { confirm, printAborted, shouldConfirm } from "../lib/safety.js";
import { getRuntime, makeClient, resolveSpace } from "../lib/runtime.js";
import { withSpinner } from "../lib/spinner.js";
import {
  DEFAULT_WAIT_TIMEOUT_S,
  type InFlightFailure,
  optionFromCli,
  parseWaitSeconds,
  parseWaitState,
  startWaitProgress,
  waitForCubeState,
} from "../lib/wait.js";

/** Collects a repeatable option's raw values, in the order given. */
function collect(value: string, previous: string[] | undefined): string[] {
  return [...(previous ?? []), value];
}

function listCmd(): Command {
  return new Command("list")
    .aliases(["ls"])
    .description("list Cubes in the space")
    .option("--label <key=value>", LABEL_FILTER_HELP, collect)
    .action(async (opts, cmd: Command) => {
      // Checked before any request so a typo never lists everything.
      const labels = opts.label === undefined ? undefined : parseLabels(opts.label as string[], "--label");
      const rt = getRuntime(cmd);
      const client = makeClient(rt.res);
      const space = await resolveSpace(rt);
      const cubes = await client.cubes.listAll(space, labels ? { labels } : undefined);
      if (rt.json) return printJSON(cubes);
      printTable(
        ["ID", "NAME", "STATE", "BILLING", "VCPU", "RAM(GB)", "DISK(GB)", "IMAGE", "IPV4", "PROTECTED"],
        cubes.map((c) => [
          c.id,
          c.name,
          c.state,
          c.billing ?? "-",
          String(c.resources.vcpu),
          String(c.resources.ramGb),
          String(c.resources.diskGb),
          c.image,
          c.publicIpv4 ?? "—",
          // The ✓ is the only character readable in a terminal at 80-column
          // width; spelling out "yes"/"no" pushes the column past the screen
          // edge on the smallest supported layout. Empty cell when the flag is
          // off — the header column is the cue.
          c.terminationProtection ? "✓" : "",
        ])
      );
    });
}

/** Block until a Cube reaches `target`, with a progress line on a terminal. */
async function waitForCube(
  rt: ReturnType<typeof getRuntime>,
  client: ReturnType<typeof makeClient>,
  space: string,
  id: string,
  cubeRef: string,
  target: string,
  timeoutS: number,
  deadEnds?: readonly string[],
  failure?: InFlightFailure
) {
  const progress = startWaitProgress(cubeRef, target, rt.json);
  try {
    return await waitForCubeState({
      cubeRef,
      target,
      timeoutS,
      deadEnds,
      failure,
      get: () => client.cubes.get(space, id),
      onPoll: progress.update,
    });
  } finally {
    progress.stop();
  }
}

function waitCmd(): Command {
  return new Command("wait")
    .argument("<cube>", "cube name or ID")
    .description("wait until a Cube reaches a state (running by default); exits 1 on a timeout or an error state")
    .option("--state <state>", "state to wait for: pending, booting, running, stopped, paused, stopping, resizing, error or deleted (default running)")
    .option("--timeout <seconds>", `give up after this many seconds (default ${DEFAULT_WAIT_TIMEOUT_S})`)
    .action(async (cubeRef: string, opts, cmd: Command) => {
      const target = parseWaitState(opts.state as string | undefined);
      const timeoutS = parseWaitSeconds(optionFromCli(cmd, "timeout"), "--timeout");
      const rt = getRuntime(cmd);
      const client = makeClient(rt.res);
      const space = await resolveSpace(rt);
      const id = await resolveCube(client, space, cubeRef);
      // A paused Cube does not start by itself.
      const cube = await waitForCube(rt, client, space, id, cubeRef, target, timeoutS, target === "running" ? ["paused"] : undefined);
      if (rt.json) return printJSON(cube);
      process.stdout.write(`Cube ${cube.id} is ${cube.state}\n`);
    });
}

function getCmd(): Command {
  return new Command("get")
    .argument("<cube>", "cube name or ID")
    .description("show a single Cube")
    .action(async (cubeRef: string, _opts, cmd: Command) => {
      const rt = getRuntime(cmd);
      const client = makeClient(rt.res);
      const space = await resolveSpace(rt);
      const id = await resolveCube(client, space, cubeRef);
      const cube = await client.cubes.get(space, id);
      if (rt.json) return printJSON(cube);
      printKeyValue([
        ["ID", cube.id],
        ["Name", cube.name],
        ["State", cube.state],
        ["Image", cube.image],
        ["vCPU", String(cube.resources.vcpu)],
        ["RAM (GB)", String(cube.resources.ramGb)],
        ["Disk (GB)", String(cube.resources.diskGb)],
        ["Public IPv4", cube.publicIpv4 ?? "—"],
        ...billingRows(cube),
        ["Idle timeout", describeIdleTimeout(cube.idleTimeoutMinutes)],
        ["Last active", cube.lastActiveAt ?? "-"],
        ["Deletes at", describeDeleteAt(cube.deleteAt)],
        ["Deletes when stopped", describeDeleteWhenStopped(cube.deleteWhenStopped)],
        ["Labels", describeLabels(cube.labels)],
      ]);
    });
}

/** What happens at the idle timeout; the same three values `cubes create` and `cubes update` accept. */
const IDLE_ACTIONS = ["stop", "delete", "pause"] as const;
type IdleAction = (typeof IDLE_ACTIONS)[number];

/** What `--billing` accepts. `legacy` is never requested: it is only assigned to a space that already bills by the hour. */
const REQUESTABLE_BILLING = ["pool", "monthly"] as const;

const BILLING_HELP =
  "which rail pays for the Cube: pool (a Sandbox drawn from the space's Sandbox Pool, see `krova pool show`) or monthly (a flat monthly price at one of the five sizes in `krova pricing`, charged now; needs billing.manage). Left out, the space decides";

/** `Billing`, price and cycle rows for `cubes get`. */
export function billingRows(cube: Cube): [string, string][] {
  const rows: [string, string][] = [["Billing", describeBilling(cube.billing)]];
  if (cube.billing === "monthly") {
    rows.push(
      ["Monthly price", cube.monthlyPriceUsd === null || cube.monthlyPriceUsd === undefined ? "-" : `$${cube.monthlyPriceUsd}`],
      ["Paid through", cube.paidThrough ?? "-"],
      ["Cancels at cycle end", cube.cancelAtCycleEnd ? "yes" : "no"],
    );
  }
  return rows;
}

/** What `cubes get` prints for a Cube's `billing`; `-` for a server that does not say. */
export function describeBilling(billing: string | undefined): string {
  if (billing === "pool") return "pool (Sandbox, drawn from the Sandbox Pool)";
  if (billing === "monthly") return "monthly";
  if (billing === "legacy") return "legacy (hourly)";
  return "-";
}

/** The values `cubes create` turns into a request body. All strings, as typed. */
export interface CreateBodyInput {
  name: string;
  /** The image slug. Exactly one of `image` and `snapshotId` is given. */
  image?: string;
  /** Create from this snapshot or template; the Cube takes the snapshot's image. */
  snapshotId?: string;
  sshKey: string;
  vcpu: string;
  ram: string;
  /** Disk in GB. Optional with `snapshotId`: the API then uses the source Cube's disk. */
  disk?: string;
  region?: string;
  userData?: string;
  terminationProtection?: boolean;
  /** Minutes (10 to 10080) or `null` for off; leave out to send nothing. */
  idleTimeoutMinutes?: number | null;
  /** The sandbox shortcut: the Cube deletes itself, with snapshots and the delete backup off. */
  sandbox?: boolean;
  /** Whole minutes (5 to 43200) until Krova deletes the Cube. */
  deleteAfter?: number;
  deleteWhenStopped?: boolean;
  idleAction?: IdleAction;
  /** Only `false` is ever sent; the server default is on. */
  autoSnapshots?: boolean;
  /** Only `false` is ever sent; the server default is on. */
  backupOnDelete?: boolean;
  labels?: Record<string, string>;
  /** Which rail pays for the Cube; leave out to let the space decide. */
  billing?: "pool" | "monthly";
}

/**
 * Build the POST /cubes body. Validates resources client-side so bad input
 * fails with a clear message rather than being coerced to NaN, then JSON null,
 * then a generic server 400.
 */
export function buildCreateBody(input: CreateBodyInput): Record<string, unknown> {
  const posInt = (flag: string, raw: string): number => {
    const n = Number(raw);
    if (!Number.isInteger(n) || n <= 0) {
      throw new Error(`--${flag} must be a positive integer (got "${raw}").`);
    }
    return n;
  };
  if (input.image && input.snapshotId) {
    throw new Error("--image and --from-snapshot cannot be used together: a snapshot carries its own image.");
  }
  if (!input.image && !input.snapshotId) {
    throw new Error("--image is required unless --from-snapshot is given.");
  }
  if (input.disk === undefined && !input.snapshotId) {
    throw new Error("--disk is required unless --from-snapshot is given.");
  }
  const body: Record<string, unknown> = {
    name: input.name,
    ...(input.snapshotId ? { snapshotId: input.snapshotId } : { image: input.image }),
    sshPublicKey: input.sshKey,
    resources: {
      vcpu: posInt("vcpu", input.vcpu),
      ramGb: posInt("ram", input.ram),
      // From a snapshot, no size means "the source Cube's disk"; the API refuses anything smaller.
      ...(input.disk !== undefined ? { diskGb: posInt("disk", input.disk) } : {}),
    },
  };
  if (input.region) body.region = input.region;
  if (input.userData) body.userData = input.userData;
  // Only send the flag when explicitly turned on; the server defaults it
  // to `false`, and an explicit `false` would just be noise on the wire.
  if (input.terminationProtection) body.terminationProtection = true;
  // `null` (--idle-timeout off) is sent on purpose; only `undefined` means "not given".
  if (input.idleTimeoutMinutes !== undefined) body.idleTimeoutMinutes = input.idleTimeoutMinutes;
  // Sandbox options: send only what was asked for, so a plain `create` body is unchanged.
  if (input.sandbox) body.sandbox = true;
  if (input.deleteAfter !== undefined) body.deleteAfter = input.deleteAfter;
  if (input.deleteWhenStopped) body.deleteWhenStopped = true;
  if (input.idleAction !== undefined) body.idleAction = input.idleAction;
  if (input.autoSnapshots === false) body.autoSnapshots = false;
  if (input.backupOnDelete === false) body.backupOnDelete = false;
  if (input.labels && Object.keys(input.labels).length > 0) body.labels = input.labels;
  if (input.billing !== undefined) body.billing = input.billing;
  return body;
}

/** What `cubes create` needs from the outside world; tests swap these. */
export interface CreateDeps {
  /** Whether prompting is allowed (a real terminal, and not --json). */
  interactive: (json: boolean) => boolean;
  makeIO: () => PromptIO;
  keyFiles: () => KeyFiles;
  /** Catalog to list images and regions from; defaults to the API client's. */
  catalog?: (client: ReturnType<typeof makeClient>) => CatalogSource;
  /** Where human messages go; defaults to stdout. */
  stdout?: (text: string) => void;
}

const defaultCreateDeps: CreateDeps = {
  interactive: (json) => isInteractive({ json }),
  makeIO: createReadlineIO,
  keyFiles: defaultKeyFiles,
};

const FROM_SNAPSHOT_HELP =
  "create the Cube from this snapshot or template instead of from an image (see `krova templates list`); the Cube takes the snapshot's image, so not with --image";

// Required on the command line unless the terminal can ask. Order is the order
// commander reports a missing one in.
const REQUIRED_CREATE_FLAGS = [
  ["--name", "name"],
  ["--image", "image"],
  ["--ssh-key", "sshKey"],
] as const;

export function createCmd(deps: CreateDeps = defaultCreateDeps): Command {
  return new Command("create")
    .description("provision a new Cube (in a terminal, asks for anything you leave out)")
    .option("--name <name>", "cube name")
    .option("--image <slug>", "OS image slug (see `krova images`)")
    .addOption(new Option("--from-snapshot <id>", FROM_SNAPSHOT_HELP).conflicts("image"))
    .option("--ssh-key <key>", "SSH public key written to authorized_keys")
    .option("--vcpu <n>", "number of vCPUs", DEFAULT_RESOURCES.vcpu)
    .option("--ram <gb>", "RAM in GB", DEFAULT_RESOURCES.ram)
    .option("--disk <gb>", "disk size in GB (with --from-snapshot, defaults to the source Cube's disk and cannot be smaller)", DEFAULT_RESOURCES.disk)
    .option("--region <slug>", "region slug (see `krova regions`); 'auto' picks any region with capacity")
    .option("--user-data <script>", "cloud-init script")
    .option("--idempotency-key <key>", "idempotency key (24h dedupe)")
    .option(
      "--termination-protection",
      "turn on termination protection (the cube cannot be deleted until turned off)",
      false
    )
    .option("--idle-timeout <minutes>", IDLE_TIMEOUT_HELP)
    .option("--sandbox", SANDBOX_HELP)
    .option("--delete-after <duration>", DELETE_AFTER_HELP)
    .option("--delete-when-stopped", "delete the Cube when it stops, instead of keeping it stopped (not with termination protection)")
    .addOption(new Option("--idle-action <action>", IDLE_ACTION_HELP).choices(IDLE_ACTIONS))
    .option("--no-auto-snapshots", "turn off automatic snapshots (on by default)")
    .option("--no-backup-on-delete", "keep no backup when Krova deletes the Cube for you (on by default; backups are billed by stored size)")
    .option("--label <key=value>", "attach a label, repeatable (up to 32 per Cube)", collect)
    .addOption(new Option("--billing <kind>", BILLING_HELP).choices(REQUESTABLE_BILLING))
    .option("--wait", "wait until the Cube is running before returning")
    .option("--wait-timeout <seconds>", `with --wait, give up after this many seconds (default ${DEFAULT_WAIT_TIMEOUT_S})`)
    .option("-y, --yes", "skip the confirmation after the prompts")
    .action(async (opts, cmd: Command) => {
      // Checked first so a bad value fails before any prompt or request.
      const waitTimeoutS = parseWaitSeconds(opts.waitTimeout as string | undefined, "--wait-timeout");
      const idleTimeoutMinutes =
        opts.idleTimeout === undefined ? undefined : parseIdleTimeout(opts.idleTimeout);
      const deleteAfter =
        opts.deleteAfter === undefined ? undefined : parseDuration("--delete-after", opts.deleteAfter);
      const labels = opts.label === undefined ? undefined : parseLabels(opts.label as string[], "--label");
      const sandboxOptions: SandboxCreateOptions = {
        sandbox: opts.sandbox,
        deleteAfter,
        deleteWhenStopped: opts.deleteWhenStopped,
        idleAction: opts.idleAction,
        // Negate-only flags: commander makes them `true` unless passed, so only `false` means "given".
        autoSnapshots: opts.autoSnapshots,
        backupOnDelete: opts.backupOnDelete,
        labels,
      };
      // --name, --image and --ssh-key were requiredOption; without a terminal
      // they still are, with commander's own message and exit code.
      // A snapshot carries its own image, so --from-snapshot stands in for --image.
      const missing = REQUIRED_CREATE_FLAGS.filter(
        ([, key]) => opts[key] === undefined && !(key === "image" && opts.fromSnapshot !== undefined)
      );
      const globals = cmd.optsWithGlobals() as { json?: unknown; output?: unknown };
      const wantsJson = Boolean(globals.json) || globals.output === "json";
      const prompting = missing.length > 0 && deps.interactive(wantsJson);
      if (missing.length > 0 && !prompting) {
        const flags = cmd.options.find((o) => o.long === missing[0]?.[0])?.flags;
        cmd.error(`error: required option '${flags}' not specified`, {
          code: "commander.missingMandatoryOptionValue",
        });
      }
      const rt = getRuntime(cmd);
      const client = makeClient(rt.res);
      const space = await resolveSpace(rt);
      const out = deps.stdout ?? ((text: string) => void process.stdout.write(text));
      const build = (v: {
        name: string;
        image?: string;
        snapshotId?: string;
        sshKey: string;
        vcpu: string;
        ram: string;
        disk?: string;
        region?: string;
      }) =>
        buildCreateBody({
          ...v,
          userData: opts.userData,
          billing: opts.billing,
          terminationProtection: opts.terminationProtection,
          idleTimeoutMinutes,
          ...sandboxOptions,
        });
      let body: Record<string, unknown>;
      if (prompting) {
        const io = deps.makeIO();
        try {
          // A resource flag counts as given only when it came from the command line.
          const given = (key: "vcpu" | "ram" | "disk") =>
            cmd.getOptionValueSource(key) === "default" ? undefined : (opts[key] as string);
          const answers = await promptCreate(
            {
              name: opts.name,
              image: opts.image,
              snapshotId: opts.fromSnapshot,
              sshKey: opts.sshKey,
              region: opts.region,
              vcpu: given("vcpu"),
              ram: given("ram"),
              disk: given("disk"),
            },
            {
              io,
              catalog: deps.catalog ? deps.catalog(client) : client.catalog,
              keyFiles: deps.keyFiles(),
            }
          );
          // Build first so a bad flag value fails before the confirmation, not after it.
          body = build(answers);
          if (!opts.yes && !(await confirmCreate(io, summarize(answers)))) {
            out("Aborted.\n");
            return;
          }
        } catch (err) {
          if (!(err instanceof PromptAbortError)) throw err;
          out("\nAborted.\n");
          process.exitCode = 1;
          return;
        } finally {
          io.close();
        }
      } else {
        body = build({
          name: opts.name,
          image: opts.image,
          snapshotId: opts.fromSnapshot,
          sshKey: opts.sshKey,
          vcpu: opts.vcpu,
          ram: opts.ram,
          // From a snapshot the default 10 GB would be refused when the source disk is larger,
          // so a size that was not typed is left for the API to take from the source Cube.
          disk:
            opts.fromSnapshot !== undefined && cmd.getOptionValueSource("disk") === "default"
              ? undefined
              : opts.disk,
          region: opts.region,
        });
      }
      const cube = await withSpinner("Creating cube", { json: rt.json }, () =>
        client.cubes.create(
          space,
          body as never,
          opts.idempotencyKey ? { idempotencyKey: opts.idempotencyKey } : undefined
        )
      );
      if (idleTimeoutMinutes !== undefined && !idleTimeoutApplied(cube.idleTimeoutMinutes, idleTimeoutMinutes)) {
        // An older server ignores the field it does not know and still answers 201.
        process.stderr.write(IDLE_UNSUPPORTED_WARNING);
      }
      if (asksForAutoDelete(sandboxOptions) && cube.sandbox !== true) {
        // An older server ignores fields it does not know and still answers 201, which here would leave a Cube that never deletes itself.
        process.stderr.write(SANDBOX_UNSUPPORTED_WARNING);
      }
      if (!opts.wait) {
        if (rt.json) return printJSON(cube);
        out(`Created cube ${cube.id} (${cube.state})\n`);
        return;
      }
      if (!rt.json) out(`Created cube ${cube.id} (${cube.state})\n`);
      const ready = await waitForCube(rt, client, space, cube.id, cube.id, "running", waitTimeoutS);
      if (rt.json) return printJSON(ready);
      out(`Cube ${ready.id} is running\n`);
    });
}

/** The flags `power-off` and `wake` hand to the SDK. */
interface ActionOptions {
  idempotencyKey?: string;
  force?: boolean;
}

function actionCmd(
  name: string,
  past: string,
  fn: (
    c: ReturnType<typeof makeClient>["cubes"],
    space: string,
    id: string,
    opts: ActionOptions,
  ) => Promise<unknown>,
  description = `${name} a Cube`,
  addFlags: (cmd: Command) => Command = (cmd) => cmd,
): Command {
  return addFlags(
    new Command(name)
      .argument("<cube>", "cube name or ID")
      .option("--idempotency-key <key>", "idempotency key (24h dedupe)"),
  )
    .description(description)
    .action(async (cubeRef: string, opts, cmd: Command) => {
      const rt = getRuntime(cmd);
      const client = makeClient(rt.res);
      const space = await resolveSpace(rt);
      const id = await resolveCube(client, space, cubeRef);
      await fn(client.cubes, space, id, {
        ...(opts.idempotencyKey ? { idempotencyKey: opts.idempotencyKey as string } : {}),
        ...(opts.force ? { force: true } : {}),
      });
      if (rt.json) return printJSON({ id, result: past });
      process.stdout.write(`${past} cube ${id}\n`);
    });
}

function deleteCmd(): Command {
  return new Command("delete")
    .argument("<cube>", "cube name or ID")
    .option("-y, --yes", "skip the confirmation prompt")
    .option("--idempotency-key <key>", "idempotency key (24h dedupe)")
    .description("delete a Cube (permanent)")
    .action(async (cubeRef: string, opts, cmd: Command) => {
      const rt = getRuntime(cmd);
      const client = makeClient(rt.res);
      const space = await resolveSpace(rt);
      const id = await resolveCube(client, space, cubeRef);
      if (shouldConfirm(opts)) {
        const ok = await confirm(
          `Delete cube ${cubeRef}${cubeRef === id ? "" : ` (${id})`}? This is permanent and cannot be undone. [y/N] `,
        );
        if (!ok) return printAborted(rt.json);
      }
      await client.cubes.delete(space, id, opts.idempotencyKey ? { idempotencyKey: opts.idempotencyKey as string } : undefined);
      if (rt.json) return printJSON({ id, result: "Deleting" });
      process.stdout.write(`Deleting cube ${id}\n`);
    });
}

function restartCmd(): Command {
  return new Command("restart")
    .argument("<cube>", "cube name or ID")
    .option("--idempotency-key <key>", "idempotency key (24h dedupe)")
    .description("restart a Cube (cold restart — picks up a refreshed kernel)")
    .action(async (cubeRef: string, opts, cmd: Command) => {
      const rt = getRuntime(cmd);
      const client = makeClient(rt.res);
      const space = await resolveSpace(rt);
      const id = await resolveCube(client, space, cubeRef);
      await client.cubes.restart(space, id, opts.idempotencyKey ? { idempotencyKey: opts.idempotencyKey as string } : undefined);
      if (rt.json) return printJSON({ id, result: "Restarting" });
      // Say COLD explicitly. A `reboot` from inside the Cube looks equivalent
      // but cannot change the kernel — Firecracker treats a guest reboot as a
      // shutdown and the kernel comes from the host.
      process.stdout.write(
        `Restarting cube ${id} (cold restart — disk state is preserved)\n`,
      );
    });
}

const PAUSE_DESCRIPTION =
  "pause a running Cube with its memory: CPU and RAM are freed (a Sandbox gives them back to the pool; its disk and the memory file still count against it, and a monthly Cube keeps its monthly price), and `krova cubes resume` carries on where it left off (open connections reset). Not in a space with no plan, not above 32 GB of RAM, and a pause lasts at most 7 days. `krova cubes get` shows the state";

const RESUME_DESCRIPTION =
  "resume a paused Cube where it left off. If the server has no room the API answers 503 and the Cube stays paused; if the memory cannot be loaded the Cube ends stopped, and `krova cubes wake` boots it fresh";

/** `cubes pause` and `cubes resume`: queue the action, and with `--wait` follow the Cube to its new state. */
function pauseResumeCmd(kind: "pause" | "resume"): Command {
  const pausing = kind === "pause";
  const verb = pausing ? "Pausing" : "Resuming";
  const target = pausing ? "paused" : "running";
  return new Command(kind)
    .argument("<cube>", "cube name or ID")
    .option("--idempotency-key <key>", "idempotency key (24h dedupe)")
    .option("--wait", `wait until the Cube is ${target} before returning`)
    .option("--wait-timeout <seconds>", `with --wait, give up after this many seconds (default ${DEFAULT_WAIT_TIMEOUT_S})`)
    .description(pausing ? PAUSE_DESCRIPTION : RESUME_DESCRIPTION)
    .action(async (cubeRef: string, opts, cmd: Command) => {
      // Checked first so a bad value fails before any request.
      const waitTimeoutS = parseWaitSeconds(opts.waitTimeout as string | undefined, "--wait-timeout");
      const rt = getRuntime(cmd);
      const client = makeClient(rt.res);
      const space = await resolveSpace(rt);
      const id = await resolveCube(client, space, cubeRef);
      const idem = opts.idempotencyKey ? { idempotencyKey: opts.idempotencyKey as string } : undefined;
      const answer = await (pausing ? client.cubes.pause(space, id, idem) : client.cubes.resume(space, id, idem));
      if (!opts.wait) {
        if (rt.json) return printJSON({ id, result: verb });
        process.stdout.write(`${verb} cube ${id}\n`);
        return;
      }
      if (!rt.json) process.stdout.write(`${verb} cube ${id}\n`);
      // The API claims the Cube before it answers, so a Cube that is back where it started after
      // that has refused the action: a failed pause reads `running` again (or `stopped` when it
      // never finishes and is force-stopped), a refused resume `paused` again. Before the claim shows, `running` or
      // `paused` is just where the Cube still is, so the failure counts only once the Cube was seen
      // doing the action (the answer's own `operation`, or a look).
      const operation = pausing ? "pausing" : "resuming";
      const failure: InFlightFailure = {
        operation,
        states: pausing ? ["running", "stopped"] : ["paused"],
        message: (state) =>
          pausing
            ? state === "stopped"
              ? `the pause did not happen: cube ${cubeRef} ended stopped (Krova stops a pause that never finishes; its disk is kept)`
              : `the pause did not happen: cube ${cubeRef} is running again (the pause failed and the Cube was left running; try again)`
            : `the resume did not happen: cube ${cubeRef} is paused again (its memory is kept; try again)`,
        seen: answer.cube?.operation === operation,
      };
      // A resume that cannot load the memory leaves the Cube stopped: stop waiting there.
      const cube = await waitForCube(rt, client, space, id, cubeRef, target, waitTimeoutS, pausing ? undefined : ["stopped"], failure);
      if (rt.json) return printJSON(cube);
      process.stdout.write(`Cube ${cube.id} is ${cube.state}\n`);
    });
}

function sshPortCmd(): Command {
  return new Command("ssh-port")
    .argument("<cube>", "cube name or ID")
    .requiredOption(
      "--port <n>",
      "the port INSIDE the Cube that sshd listens on (default 22)",
    )
    .description("change the in-Cube port that SSH is forwarded to (not the host port)")
    .action(async (cubeRef: string, opts, cmd: Command) => {
      const rt = getRuntime(cmd);
      const client = makeClient(rt.res);
      const space = await resolveSpace(rt);
      const id = await resolveCube(client, space, cubeRef);
      const cubePort = Number(opts.port);
      if (!Number.isInteger(cubePort) || cubePort < 1 || cubePort > 65535) {
        throw new Error("--port must be an integer between 1 and 65535");
      }
      await client.cubes.setSshPort(space, id, cubePort);
      if (rt.json) return printJSON({ id, cubePort });
      // Be explicit about WHICH side changed. The host port is assigned by
      // Krova and is not affected by this call, so pointing this at a port
      // nothing is listening on inside the Cube silently breaks SSH access.
      process.stdout.write(
        `Cube ${id}: SSH now forwarded to in-Cube port ${cubePort}.\n` +
          (cubePort === 22
            ? ""
            : `Warning: sshd inside the Cube must be listening on ${cubePort}, ` +
              "or SSH will stop working. The default is 22.\n"),
      );
    });
}

function renameCmd(): Command {
  return new Command("rename")
    .argument("<cube>", "cube name or ID")
    .argument("<new-name>", "the new name (1 to 64 printable characters)")
    .description("rename a Cube (names do not have to be unique; a running Cube's hostname changes on its next cold restart)")
    .action(async (cubeRef: string, rawName: string, _opts, cmd: Command) => {
      const newName = parseCubeName(rawName);
      const rt = getRuntime(cmd);
      const client = makeClient(rt.res);
      const space = await resolveSpace(rt);
      const id = await resolveCube(client, space, cubeRef);
      const cube = await client.cubes.rename(space, id, newName);
      if (rt.json) return printJSON(cube);
      process.stdout.write(`Renamed cube ${id} to ${cube.name}\n`);
    });
}

const IDLE_TIMEOUT_HELP =
  'power the Cube off after this many minutes without activity (10 to 10080), or "off" (needs a server with the idle-timeout feature)';

const IDLE_UNSUPPORTED_WARNING =
  "Warning: this server did not report the requested idle timeout for the Cube, so --idle-timeout was probably ignored. It needs a server with the idle-timeout feature.\n";

/**
 * Parse `--idle-timeout`: whole minutes from 10 to 10080 (7 days), or `off`
 * (sent as `null`). Plain decimal digits only, so 1e2, 0x10 and " 20" fail.
 */
export function parseIdleTimeout(raw: string): number | null {
  if (raw === "off") return null;
  const n = Number(raw);
  if (!/^\d+$/.test(raw) || !Number.isSafeInteger(n) || n < 10 || n > 10080) {
    throw new Error('--idle-timeout must be a whole number of minutes from 10 to 10080, or "off"');
  }
  return n;
}

/**
 * Did the server apply the requested timeout? A present field must equal the request. An absent field means
 * the server omitted it (an older server, or a null it left out): that only counts as applied for `off`.
 */
export function idleTimeoutApplied(
  returned: number | null | undefined,
  requested: number | null,
): boolean {
  return returned === undefined ? requested === null : returned === requested;
}

/** `off` for a Cube with no timeout, `N min` for one with a timeout, `-` when the server does not say. */
export function describeIdleTimeout(minutes: number | null | undefined): string {
  if (minutes === undefined) return "-";
  return minutes === null ? "off" : `${minutes} min`;
}

const SANDBOX_HELP =
  "make this a disposable Cube: it deletes itself after 24 hours, with automatic snapshots and the delete backup off (other flags win over the shortcut)";

const DELETE_AFTER_HELP =
  "delete the Cube this long from now: 5m to 30d, written like 90m, 24h or 7d (not with termination protection)";

const IDLE_ACTION_HELP =
  'what happens at the idle timeout: "stop" powers the Cube off (the default), "delete" deletes it, "pause" pauses it with its memory so it can resume where it left off (both need --idle-timeout; pause is not available in a space with no plan)';

const LABEL_FILTER_HELP =
  "only Cubes with this label, as key=value; repeat to add terms (up to 10, all must match exactly)";

const SANDBOX_UNSUPPORTED_WARNING =
  "Warning: this server did not report the Cube as deleting itself, so the sandbox options were probably ignored and the Cube is permanent. It needs a server with the sandbox options.\n";

/** The sandbox flags of `cubes create`, after parsing. */
type SandboxCreateOptions = Pick<
  CreateBodyInput,
  "sandbox" | "deleteAfter" | "deleteWhenStopped" | "idleAction" | "autoSnapshots" | "backupOnDelete" | "labels"
>;

/** Did this create ask for any way for the Cube to delete itself? */
function asksForAutoDelete(o: SandboxCreateOptions): boolean {
  return (
    o.sandbox === true ||
    o.deleteAfter !== undefined ||
    o.deleteWhenStopped === true ||
    o.idleAction === "delete"
  );
}

const DURATION_UNIT_MINUTES = { m: 1, h: 60, d: 1440 } as const;
const DELETE_AFTER_MIN_MINUTES = 5;
const DELETE_AFTER_MAX_MINUTES = 43_200;

/**
 * Parse a duration such as `5m`, `24h` or `7d` into whole minutes, and check it
 * is the 5 minutes to 30 days a Cube's delete deadline allows. Plain decimal
 * digits and one lowercase unit only, so `1e2h`, `1.5h`, ` 1h` and `24 h` fail.
 */
export function parseDuration(flag: string, raw: string): number {
  const match = /^(\d+)([mhd])$/.exec(raw);
  const minutes = match ? Number(match[1]) * DURATION_UNIT_MINUTES[match[2] as "m" | "h" | "d"] : Number.NaN;
  if (
    !Number.isSafeInteger(minutes) ||
    minutes < DELETE_AFTER_MIN_MINUTES ||
    minutes > DELETE_AFTER_MAX_MINUTES
  ) {
    throw new Error(`${flag} must be a duration from 5m to 30d, like 90m, 24h or 7d (got "${raw}")`);
  }
  return minutes;
}

/**
 * Parse repeated `key=value` flags into a label map. The split is at the first
 * `=`, so a value may be empty (`team=`). Whether a key or value is allowed is
 * the server's call; here only the shape is checked, plus a key given twice with
 * different values, which would otherwise silently keep the last one.
 */
export function parseLabels(raws: string[], flag: string): Record<string, string> {
  // A Map, then Object.fromEntries: assigning `labels["__proto__"] = v` on a plain object sets the prototype, and the pair would vanish from the request instead of reaching the server's key check.
  const labels = new Map<string, string>();
  for (const raw of raws) {
    const eq = raw.indexOf("=");
    if (eq < 1) throw new Error(`${flag} must look like key=value (got "${raw}")`);
    const key = raw.slice(0, eq);
    const value = raw.slice(eq + 1);
    if (labels.has(key) && labels.get(key) !== value) {
      throw new Error(`${flag} names "${key}" twice with different values`);
    }
    labels.set(key, value);
  }
  return Object.fromEntries(labels);
}

/** `-` for a Cube with no deadline or a server that does not say, else the UTC timestamp. */
export function describeDeleteAt(deleteAt: string | null | undefined): string {
  return deleteAt ?? "-";
}

/** `yes` when a stop deletes the Cube, `no` when it does not, `-` when the server does not say. */
export function describeDeleteWhenStopped(value: boolean | undefined): string {
  return value === undefined ? "-" : value ? "yes" : "no";
}

/** `key=value` pairs in key order, `-` when there are none or the server does not say. */
export function describeLabels(labels: Record<string, string> | undefined): string {
  const pairs = Object.entries(labels ?? {}).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  return pairs.length === 0 ? "-" : pairs.map(([k, v]) => `${k}=${v}`).join(", ");
}

function extendCmd(): Command {
  return new Command("extend")
    .argument("<cube>", "cube name or ID")
    .argument("<duration>", "5m to 30d, like 90m, 24h or 7d")
    .description(
      "move a Cube's delete deadline later, to this long from now (it replaces the old deadline, it does not add to it). Refuses a Cube with no deadline and a deadline that would be earlier; `krova cubes update --delete-after` sets or shortens one",
    )
    .action(async (cubeRef: string, rawDuration: string, _opts, cmd: Command) => {
      const minutes = parseDuration("<duration>", rawDuration);
      const rt = getRuntime(cmd);
      const client = makeClient(rt.res);
      const space = await resolveSpace(rt);
      const id = await resolveCube(client, space, cubeRef);
      // Reads the Cube first and sends nothing when it has no deadline or the new one is earlier (ExtendRefusedError).
      const cube = await client.cubes.extendDeleteAfter(space, id, minutes);
      // A 200 with no deadline means the server ignored the field; never report an extension that did not happen.
      if (cube.deleteAt === undefined || cube.deleteAt === null) {
        throw new Error("the server did not set a deadline (it needs a server with the sandbox options)");
      }
      if (rt.json) return printJSON(cube);
      process.stdout.write(`Cube ${id} will be deleted at ${cube.deleteAt}\n`);
    });
}

/**
 * Parse `--delete-after` on `cubes update`: a duration like `90m`, `24h` or `7d`
 * (5 minutes to 30 days), or `off` (sent as `null`) to remove the deadline.
 */
export function parseDeleteAfterUpdate(raw: string): number | null {
  return raw === "off" ? null : parseDuration("--delete-after", raw);
}

function updateCmd(): Command {
  return new Command("update")
    .argument("<cube>", "cube name or ID")
    .option("--name <name>", "new name (1 to 64 printable characters)")
    .option("--idle-timeout <minutes>", IDLE_TIMEOUT_HELP)
    .option(
      "--delete-after <duration>",
      'set the delete deadline to this long from now (5m to 30d, like 90m, 24h or 7d; adds one to a Cube with none and can shorten one), or "off" to remove it',
    )
    .option("--sandbox", "turn the sandbox shortcut on: a 24-hour deadline from now, with automatic snapshots and the delete backup off")
    .option("--no-sandbox", "make the Cube permanent: removes the auto-delete and turns automatic snapshots and the delete backup back on")
    .option("--delete-when-stopped", "delete the Cube when it stops, instead of keeping it stopped (not with termination protection)")
    .option("--no-delete-when-stopped", "keep the Cube when it stops")
    .addOption(new Option("--idle-action <action>", IDLE_ACTION_HELP).choices(IDLE_ACTIONS))
    .option("--auto-snapshots", "turn automatic snapshots on")
    .option("--no-auto-snapshots", "turn automatic snapshots off")
    .option("--backup-on-delete", "keep a backup when Krova deletes the Cube for you")
    .option("--no-backup-on-delete", "keep no backup when Krova deletes the Cube for you")
    .option("--termination-protection", "turn on termination protection (the Cube cannot be deleted until turned off)")
    .option("--no-termination-protection", "turn off termination protection")
    .option("--label <key=value>", "set a label, repeatable (up to 32). The labels you give REPLACE all of the Cube's labels", collect)
    .option("--clear-labels", "remove every label")
    .description(
      "change a Cube's settings in one request: name, idle auto-stop, termination protection and every sandbox option. Only the flags you pass are sent; `resize` and `extend` cover the rest",
    )
    .action(async (cubeRef: string, opts, cmd: Command) => {
      // Only a flag typed on the command line is sent: an unset negatable flag
      // must not become a field.
      const given = (key: string) => cmd.getOptionValueSource(key) === "cli";
      if (given("label") && given("clearLabels")) {
        throw new Error("--clear-labels cannot be used with --label (--label already replaces all labels)");
      }
      // Every value is checked before any request.
      const body: UpdateCubeInput = {};
      if (given("name")) body.name = parseCubeName(opts.name as string);
      if (given("idleTimeout")) body.idleTimeoutMinutes = parseIdleTimeout(opts.idleTimeout as string);
      if (given("deleteAfter")) body.deleteAfter = parseDeleteAfterUpdate(opts.deleteAfter as string);
      if (given("sandbox")) body.sandbox = opts.sandbox as boolean;
      if (given("deleteWhenStopped")) body.deleteWhenStopped = opts.deleteWhenStopped as boolean;
      if (given("idleAction")) body.idleAction = opts.idleAction as IdleAction;
      if (given("autoSnapshots")) body.autoSnapshots = opts.autoSnapshots as boolean;
      if (given("backupOnDelete")) body.backupOnDelete = opts.backupOnDelete as boolean;
      if (given("terminationProtection")) body.terminationProtection = opts.terminationProtection as boolean;
      if (given("label")) body.labels = parseLabels(opts.label as string[], "--label");
      if (given("clearLabels")) body.labels = {};
      if (Object.keys(body).length === 0) {
        throw new Error(
          "nothing to update: pass at least one of --name, --idle-timeout, --delete-after, --sandbox, --delete-when-stopped, --idle-action, --auto-snapshots, --backup-on-delete, --termination-protection, --label or --clear-labels",
        );
      }
      const minutes = body.idleTimeoutMinutes;
      const deleteAfter = body.deleteAfter;
      const rt = getRuntime(cmd);
      const client = makeClient(rt.res);
      const space = await resolveSpace(rt);
      const id = await resolveCube(client, space, cubeRef);
      // One PATCH for every field: the API validates every field before it applies any, so a refusal leaves the Cube as it was.
      const cube = await client.cubes.patch(space, id, body);
      const messages: string[] = [];
      // A 200 that does not carry the new value means the server ignored the field; never report a change that did not happen.
      if (minutes !== undefined) {
        if (!idleTimeoutApplied(cube.idleTimeoutMinutes, minutes)) {
          throw new Error(
            cube.idleTimeoutMinutes === undefined
              ? "the server did not apply --idle-timeout (it needs a server with the idle-timeout feature)"
              : `the server kept the idle timeout at ${describeIdleTimeout(cube.idleTimeoutMinutes)}`
          );
        }
        messages.push(
          minutes === null
            ? `Turned off idle auto-stop for cube ${id}`
            : `Set idle auto-stop for cube ${id} to ${minutes} min`,
        );
      }
      if (deleteAfter !== undefined) {
        if (cube.deleteAt === undefined) {
          throw new Error("the server did not apply --delete-after (it needs a server with the sandbox options)");
        }
        if ((deleteAfter === null) !== (cube.deleteAt === null)) {
          throw new Error(
            deleteAfter === null
              ? `the server kept the delete deadline at ${cube.deleteAt}`
              : "the server did not set a deadline",
          );
        }
        messages.push(
          deleteAfter === null
            ? `Removed the delete deadline for cube ${id}`
            : `Cube ${id} will be deleted at ${cube.deleteAt}`,
        );
      }
      messages.push(...appliedUpdateMessages(body, cube, id));
      if (rt.json) return printJSON(cube);
      process.stdout.write(`${messages.join("\n")}\n`);
    });
}

/** The fields `cubes update` checks one by one: the flag to name, a label for the message, and how to say the new value. */
const UPDATE_CHECKS = [
  { key: "sandbox", flag: "--sandbox", label: "sandbox" },
  { key: "deleteWhenStopped", flag: "--delete-when-stopped", label: "delete when stopped" },
  { key: "idleAction", flag: "--idle-action", label: "idle action" },
  { key: "autoSnapshots", flag: "--auto-snapshots", label: "automatic snapshots" },
  { key: "backupOnDelete", flag: "--backup-on-delete", label: "backup on delete" },
  { key: "terminationProtection", flag: "--termination-protection", label: "termination protection" },
] as const;

const sameLabels = (a: Record<string, string>, b: Record<string, string>): boolean => {
  const ka = Object.keys(a);
  return ka.length === Object.keys(b).length && ka.every((k) => Object.hasOwn(b, k) && b[k] === a[k]);
};

/**
 * A 200 that does not carry the new value means the server ignored the field, so
 * never report a change that did not happen. Returns one message per field of
 * `body` that `cubes update` has no message for already (idle timeout and delete
 * deadline are checked at the call site); throws on the first field the server
 * did not apply.
 */
function appliedUpdateMessages(body: UpdateCubeInput, cube: Cube, id: string): string[] {
  const messages: string[] = [];
  if (body.name !== undefined) {
    if (cube.name !== body.name) throw new Error(`the server did not apply --name (the Cube is still named "${cube.name}")`);
    messages.push(`Renamed cube ${id} to ${cube.name}`);
  }
  for (const { key, flag, label } of UPDATE_CHECKS) {
    const want = body[key];
    if (want === undefined) continue;
    const got = cube[key];
    if (got === undefined) {
      throw new Error(`the server did not apply ${flag} (it needs a server with the sandbox options)`);
    }
    if (got !== want) throw new Error(`the server did not apply ${flag} (${label} is still ${String(got)})`);
    messages.push(`Set ${label} for cube ${id} to ${String(want)}`);
  }
  if (body.labels !== undefined) {
    if (cube.labels === undefined) {
      throw new Error("the server did not apply --label (it needs a server with the sandbox options)");
    }
    if (!sameLabels(body.labels, cube.labels)) {
      throw new Error(`the server did not apply --label (the labels are still ${describeLabels(cube.labels)})`);
    }
    messages.push(
      Object.keys(body.labels).length === 0 ? `Removed every label from cube ${id}` : `Set labels for cube ${id} to ${describeLabels(cube.labels)}`,
    );
  }
  return messages;
}

// Moved to lib/cube-input.ts so `cubes import` can share them; re-exported so the names exported from here keep working.
export { parseCubeName, parseSize };

const RESIZE_DIMENSIONS = [
  { key: "vcpu", label: "vCPU", unit: "" },
  { key: "ramGb", label: "RAM", unit: " GB" },
  { key: "diskGb", label: "Disk", unit: " GB" },
] as const;

function describeSize(size: { vcpu: number; ramGb: number; diskGb: number }): string {
  return `${size.vcpu} vCPU, ${size.ramGb} GB RAM, ${size.diskGb} GB disk`;
}

function resizeCmd(): Command {
  return new Command("resize")
    .argument("<cube>", "cube name or ID")
    .option("--vcpu <n>", "new vCPU count")
    .option("--ram <gb>", "new RAM in whole GB (1 GB steps)")
    .option("--disk <gb>", "new disk in GB (disk can only grow)")
    .option("-y, --yes", "skip the confirmation prompt")
    .option("--idempotency-key <key>", "idempotency key (24h dedupe)")
    .description(
      "change a Cube's vCPU, RAM and/or disk; the API says whether it is applied live or restarts the Cube. A Sandbox must fit in the pool; a monthly Cube moves between its five sizes, and a bigger size charges the price difference now (needs billing.manage)",
    )
    .action(async (cubeRef: string, opts, cmd: Command) => {
      const resources: { vcpu?: number; ramGb?: number; diskGb?: number } = {};
      if (opts.vcpu !== undefined) resources.vcpu = parseSize("--vcpu", opts.vcpu, true);
      if (opts.ram !== undefined) resources.ramGb = parseSize("--ram", opts.ram, false);
      if (opts.disk !== undefined) resources.diskGb = parseSize("--disk", opts.disk, true);
      if (Object.keys(resources).length === 0) {
        throw new Error("give at least one of --vcpu, --ram or --disk");
      }

      const rt = getRuntime(cmd);
      const client = makeClient(rt.res);
      const space = await resolveSpace(rt);
      const id = await resolveCube(client, space, cubeRef);

      // The API only says whether a resize is live or restarts the Cube AFTER it
      // queues the job, so the question cannot name the outcome: it states the
      // change and that some changes restart. Only a person at a terminal is
      // asked; scripts and pipes proceed, and -y skips it.
      if (shouldConfirm(opts)) {
        const current = (await client.cubes.get(space, id)).resources;
        const target = { ...current, ...resources };
        const ok = await confirm(
          `Resize cube ${cubeRef}${cubeRef === id ? "" : ` (${id})`} from ${describeSize(current)} to ${describeSize(target)}? A RAM decrease, or a vCPU change on a Cube that cannot hotplug, restarts the Cube. [y/N] `,
        );
        if (!ok) return printAborted(rt.json);
      }

      let result: Awaited<ReturnType<typeof client.cubes.resize>>;
      try {
        result = await client.cubes.resize(
          space,
          id,
          resources,
          opts.idempotencyKey ? { idempotencyKey: opts.idempotencyKey as string } : undefined,
        );
      } catch (err) {
        // The host, not the request, is out of room: retrying the same size
        // will not help, so say what will.
        if (
          err instanceof KrovaError &&
          err.status === 400 &&
          err.code === "insufficient_host_capacity"
        ) {
          Object.assign(err, {
            hint: "The server this Cube runs on has no room for that size. Try a smaller size, or contact support.",
          });
        }
        throw err;
      }

      if (rt.json) return printJSON({ id, ...result });
      process.stdout.write(
        result.state === "scheduled"
          ? `Resize scheduled for cube ${id}: it takes effect at the end of the paid cycle (${result.scheduledFor})\n`
          : `Resize queued for cube ${id} (job ${result.jobId})\n`,
      );
      for (const { key, label, unit } of RESIZE_DIMENSIONS) {
        const from = result.previous[key];
        const to = result.requested[key];
        process.stdout.write(
          `  ${label}: ${from === to ? `${to}${unit} (unchanged)` : `${from}${unit} -> ${to}${unit}`}\n`,
        );
      }
      process.stdout.write(
        result.requiresRestart
          ? "The Cube restarts to apply this change.\n"
          : "Applied live: the Cube does not restart.\n",
      );
      process.stdout.write(`The Cube keeps its current size until the change is applied. Check with: krova cubes get ${id}\n`);
    });
}

/**
 * Toggle a Cube's termination-protection flag. Shared by `protect` and
 * `unprotect`; only the boolean `enabled` differs.
 */
function setProtectionCmd(name: string, enabled: boolean, past: string): Command {
  return new Command(name)
    .argument("<cube>", "cube name or ID")
    .description(
      enabled
        ? "turn on termination protection (idempotent — no-op if already on; the cube cannot be deleted until turned off)"
        : "turn off termination protection (idempotent — no-op if already off)",
    )
    .action(async (cubeRef: string, _opts, cmd: Command) => {
      const rt = getRuntime(cmd);
      const client = makeClient(rt.res);
      const space = await resolveSpace(rt);
      const id = await resolveCube(client, space, cubeRef);
      // The SDK call is idempotent: re-protecting a protected cube or
      // unprotecting an unprotected one is a no-op on the server. The CLI
      // surfaces the latest audit fields in `--json` for callers that want to
      // see who last changed the flag.
      const cube = await client.cubes.setTerminationProtection(space, id, enabled);
      if (rt.json) return printJSON(cube);
      process.stdout.write(`${past} cube ${id}\n`);
    });
}

export function cubesCommand(): Command {
  const cubes = new Command("cubes").description("manage Cubes (Firecracker microVMs)");
  cubes.addCommand(listCmd());
  cubes.addCommand(getCmd());
  cubes.addCommand(waitCmd());
  cubes.addCommand(createCmd());
  cubes.addCommand(
    actionCmd(
      "power-off",
      "Powering off",
      (c, s, id, o) => c.powerOff(s, id, o),
      "power off a Cube (keeps the disk). If the Cube has deleteWhenStopped on, powering it off deletes it and its disk: check `krova cubes get` first",
      (cmd) =>
        cmd.option(
          "--force",
          "kill the Cube's process at once instead of asking the guest to shut down (about 30 seconds): the guest cannot unmount its disk, so the next start may run a filesystem check",
        ),
    ),
  );
  cubes.addCommand(actionCmd("wake", "Starting", (c, s, id, o) => c.wake(s, id, o)));
  cubes.addCommand(deleteCmd());
  cubes.addCommand(restartCmd());
  cubes.addCommand(pauseResumeCmd("pause"));
  cubes.addCommand(pauseResumeCmd("resume"));
  cubes.addCommand(sshPortCmd());
  cubes.addCommand(updateCmd());
  cubes.addCommand(renameCmd());
  cubes.addCommand(extendCmd());
  cubes.addCommand(importCubeCmd());
  cubes.addCommand(resizeCmd());
  cubes.addCommand(setProtectionCmd("protect", true, "Protected"));
  cubes.addCommand(setProtectionCmd("unprotect", false, "Unprotected"));
  for (const cmd of cubeBillingCommands()) cubes.addCommand(cmd);
  return cubes;
}

// `list` and `get` are also mounted at the root (parity with the Go CLI).
export const rootListCommand = listCmd;
export const rootGetCommand = getCmd;
