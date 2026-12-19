import type { KrovaClient } from "@krovacloud/sdk";
import { Command } from "commander";

import { printJSON } from "../lib/output.js";
import { resolveCube } from "../lib/resolve.js";
import { getRuntime, makeClient, resolveSpace } from "../lib/runtime.js";
import { confirm, printAborted, shouldConfirm } from "../lib/safety.js";

type Rt = ReturnType<typeof getRuntime>;

interface ActionContext {
  client: KrovaClient;
  space: string;
  id: string;
  idem: { idempotencyKey: string } | undefined;
  opts: Record<string, unknown>;
  rt: Rt;
}

interface BillingAction {
  name: string;
  description: string;
  /** The question asked before a person at a terminal; omit for an action that moves no money and deletes nothing. */
  question?: (cubeLabel: string) => string;
  addFlags?: (cmd: Command) => Command;
  /** Run the call and return the result the JSON output prints. */
  run: (ctx: ActionContext) => Promise<unknown>;
  /** The human lines printed after a success. */
  lines: (result: any, id: string) => string[];
}

function billingActionCmd(action: BillingAction): Command {
  const base = new Command(action.name)
    .argument("<cube>", "cube name or ID")
    .option("--idempotency-key <key>", "idempotency key (24h dedupe)");
  if (action.question) base.option("-y, --yes", "skip the confirmation prompt");
  return (action.addFlags ? action.addFlags(base) : base)
    .description(action.description)
    .action(async (cubeRef: string, opts, cmd: Command) => {
      const rt = getRuntime(cmd);
      const client = makeClient(rt.res);
      const space = await resolveSpace(rt);
      const id = await resolveCube(client, space, cubeRef);
      if (action.question && shouldConfirm(opts)) {
        const label = `${cubeRef}${cubeRef === id ? "" : ` (${id})`}`;
        if (!(await confirm(`${action.question(label)} [y/N] `))) return printAborted(rt.json);
      }
      const idem = opts.idempotencyKey ? { idempotencyKey: opts.idempotencyKey as string } : undefined;
      const result = await action.run({ client, space, id, idem, opts, rt });
      if (rt.json) return printJSON(result);
      process.stdout.write(`${action.lines(result, id).join("\n")}\n`);
    });
}

const usdText = (value: string | number): string => `$${Number(value).toFixed(2)}`;

const ACTIONS: BillingAction[] = [
  {
    name: "cancel",
    description:
      "cancel a monthly Cube at the end of the month it already paid for: it keeps running until then, is deleted then and is not renewed. Nothing is charged or refunded. Undo it with `krova cubes undo-cancel` before then. A monthly Cube cannot be deleted any other way. Needs billing.manage",
    question: (cube) =>
      `Cancel monthly cube ${cube}? It runs to the end of its paid month and is then deleted.`,
    addFlags: (cmd) =>
      cmd.option(
        "--keep-backup",
        "keep a backup of the Cube's disk when it is deleted (refused if the plan keeps no backups of deleted Cubes)",
      ),
    run: ({ client, space, id, idem, opts }) =>
      client.cubes.cancel(space, id, {
        ...(opts.keepBackup ? { keepBackup: true } : {}),
        ...idem,
      }),
    lines: (r, id) => [
      `Cube ${id} is set to cancel at ${r.cancelAt}; it keeps running until then`,
      ...(r.keepBackup ? ["A backup of its disk is kept when it is deleted"] : []),
      `Undo it before then with: krova cubes undo-cancel ${id}`,
    ],
  },
  {
    name: "undo-cancel",
    description:
      "take back a scheduled cancel of a monthly Cube, so it renews at the end of its paid month. Possible until the Cube is deleted at the end of the month. Needs billing.manage",
    run: ({ client, space, id, idem }) => client.cubes.undoCancel(space, id, idem),
    lines: (r, id) => [`Cancel undone for cube ${id}; it renews at ${r.renewsAt}`],
  },
  {
    name: "promote",
    description:
      "turn a Sandbox Cube into a monthly Cube: it leaves the pool at once and the full monthly price of its size is charged now (plan credit, then the balance, then the saved card). Refused while the Cube has an auto-delete option set. Needs cube.manage and billing.manage",
    question: (cube) =>
      `Move sandbox cube ${cube} out of the pool to a monthly Cube? The full monthly price is charged now.`,
    run: ({ client, space, id, idem }) => client.cubes.promote(space, id, idem),
    lines: (r, id) => [
      `Cube ${id} is now billed monthly at ${usdText(r.monthlyPriceUsd)} a month`,
      `Cycle: ${r.cycleStartedAt} to ${r.cycleEndsAt}`,
    ],
  },
  {
    name: "demote",
    description:
      "move a monthly Cube into the pool when its paid month ends, with no refund. Refused now if the Cube is over the largest Sandbox Cube or the pool has no room, and checked again at the end of the month. Undo it with `krova cubes undo-demote`. Needs cube.manage and billing.manage",
    run: ({ client, space, id, idem }) => client.cubes.demote(space, id, idem),
    lines: (r, id) => [
      `Cube ${id} moves into the pool at ${r.demoteAt}`,
      `Undo it before then with: krova cubes undo-demote ${id}`,
    ],
  },
  {
    name: "undo-demote",
    description:
      "clear a demote asked for earlier, any time before the paid month ends. Does nothing when none is scheduled. Needs cube.manage and billing.manage",
    run: ({ client, space, id, idem }) => client.cubes.undoDemote(space, id, idem),
    lines: (r, id) => [
      r.cleared ? `Cleared the scheduled demote of cube ${id}` : `No demote was scheduled for cube ${id}`,
    ],
  },
  {
    name: "convert",
    description:
      "move a legacy (hourly) Cube into the pool: one final hourly charge to the second, then no further charge. Refused if the Cube is over the largest Sandbox Cube or the pool has no room. Needs cube.manage and billing.manage",
    question: (cube) => `Move legacy cube ${cube} into the pool? It is charged by the hour one last time.`,
    run: ({ client, space, id, idem }) => client.cubes.convert(space, id, idem),
    lines: (_r, id) => [`Cube ${id} is now a Sandbox Cube, billed from the pool`],
  },
  {
    name: "migrate",
    description:
      "move a legacy (hourly) Cube to monthly billing at its exact size: one final hourly charge to the second, then the flat monthly price (floor of the hourly price x 730 x the tier multiplier) charged now. Needs cube.manage and billing.manage",
    question: (cube) =>
      `Move legacy cube ${cube} to monthly billing? The first month is charged now.`,
    run: ({ client, space, id, idem }) => client.cubes.migrate(space, id, idem),
    lines: (r, id) => [
      `Cube ${id} is now billed monthly at ${usdText(r.monthlyPriceUsd)} a month`,
      `Cycle: ${r.cycleStartedAt} to ${r.cycleEndsAt}`,
    ],
  },
];

/** The `krova cubes` subcommands for the monthly and pool billing of a Cube. */
export function cubeBillingCommands(): Command[] {
  return ACTIONS.map(billingActionCmd);
}
