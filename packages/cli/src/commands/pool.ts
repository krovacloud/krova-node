import type { PoolPreview, PoolState, SetPoolResult } from "@krovacloud/sdk";
import { Command } from "commander";

import { printJSON, printKeyValue, printTable } from "../lib/output.js";
import { getRuntime, makeClient, resolveSpace } from "../lib/runtime.js";
import { confirm, printAborted, shouldConfirm } from "../lib/safety.js";

/** US dollars with cents: `$26.00`. */
export function usd(amount: number): string {
  return `$${amount.toFixed(2)}`;
}

/** `4 vCPU, 8 GB RAM, 80 GB disk`. */
export function describePoolSize(size: { vcpu: number; ramGb: number; diskGb: number }): string {
  return `${size.vcpu} vCPU, ${size.ramGb} GB RAM, ${size.diskGb} GB disk`;
}

/** A whole number of 0 or more (0 is how a pool is canceled), checked here so a typo never reaches the API. */
export function parsePoolAmount(flag: string, raw: string): number {
  if (!/^\d+$/.test(raw)) throw new Error(`${flag} must be a whole number of 0 or more (got "${raw}")`);
  return Number(raw);
}

const STATE_TEXT: Record<PoolState["state"], string> = {
  active: "active",
  exempt: "exempt (this space is not billed for a pool)",
  no_plan: "no paid plan (nothing can be created or bought until the space has one)",
  no_pool: "no pool (the space has a paid plan and has not bought a pool yet)",
};

/** The rows `pool show` prints. Exported for tests. */
export function poolRows(state: PoolState): [string, string][] {
  const rows: [string, string][] = [["State", STATE_TEXT[state.state] ?? state.state]];
  const pool = state.pool;
  if (!pool) return rows;
  rows.push(
    ["vCPU", String(pool.vcpu)],
    ["RAM (GB)", `${pool.ramGb} (2 GB per vCPU)`],
    ["Disk (GB)", String(pool.diskGb)],
    ["Price per month", usd(pool.monthlyPriceUsd)],
    ["Period", `${pool.currentPeriodStart ?? "-"} to ${pool.currentPeriodEnd ?? "-"}`],
    [
      "Pending change",
      pool.pendingChange
        ? pool.pendingChange.vcpu === 0 && pool.pendingChange.diskGb === 0
          ? `the pool ends at the end of the period`
          : `${describePoolSize(pool.pendingChange)} at the end of the period`
        : "none",
    ],
    ["Largest Sandbox Cube", describePoolSize(pool.perCubeMax)],
  );
  return rows;
}

const PREVIEW_TEXT: Record<PoolPreview["kind"], string> = {
  purchase: "buy the first pool",
  increase: "increase the pool now",
  decrease: "decrease the pool at the end of the period",
  mixed: "increase one dimension now and decrease the other at the end of the period",
  cancel: "cancel the pool at the end of the period",
  clear_pending: "clear the change scheduled for the end of the period",
  unchanged: "no change",
};

/** The rows `pool preview` prints. Exported for tests. */
export function previewRows(preview: PoolPreview): [string, string][] {
  const rows: [string, string][] = [
    ["Change", PREVIEW_TEXT[preview.kind] ?? preview.kind],
    ["Target", `${describePoolSize(preview.target)} (${usd(preview.target.monthlyPriceUsd)} a month)`],
    ["Applies now", describePoolSize(preview.effective)],
    ["Charged now", usd(preview.chargeNowUsd)],
    ["Full price difference", usd(preview.fullDifferenceUsd)],
    ["Next renewal charges", usd(preview.nextRenewalUsd)],
  ];
  if (preview.daysLeft !== null) rows.push(["Days left in the period", String(preview.daysLeft)]);
  if (preview.periodEnd !== null) rows.push(["Period ends", preview.periodEnd]);
  if (preview.pendingChange) rows.push(["Then at period end", describePoolSize(preview.pendingChange)]);
  return rows;
}

/** The lines `pool set` prints after the change. Exported for tests. */
export function setResultLines(result: SetPoolResult): string[] {
  const lines: string[] = [];
  const pool = result.pool;
  switch (result.status) {
    case "purchased":
      lines.push(`Bought a pool of ${pool ? describePoolSize(pool) : "the requested size"}`);
      break;
    case "increased":
      lines.push(`Increased the pool to ${pool ? describePoolSize(pool) : "the requested size"}`);
      break;
    case "scheduled":
      lines.push(
        result.kind === "cancel"
          ? `The pool ends${result.effectiveAt ? ` at ${result.effectiveAt}` : " at the end of the period"}; nothing is deleted`
          : `The change takes effect${result.effectiveAt ? ` at ${result.effectiveAt}` : " at the end of the period"}`,
      );
      break;
    case "unchanged":
      lines.push("The pool is already that size; nothing changed");
      break;
  }
  if (result.chargedUsd !== undefined && result.chargedUsd > 0) {
    const parts: string[] = [];
    if (result.fromPlanCreditUsd) parts.push(`${usd(result.fromPlanCreditUsd)} plan credit`);
    if (result.fromWalletUsd) parts.push(`${usd(result.fromWalletUsd)} balance`);
    if (result.fromCardUsd) parts.push(`${usd(result.fromCardUsd)} card`);
    lines.push(`Charged ${usd(result.chargedUsd)}${parts.length ? ` (${parts.join(", ")})` : ""}`);
  }
  return lines;
}

function showCmd(): Command {
  return new Command("show")
    .description("show the space's Sandbox Pool: its size, price, period and any change scheduled (needs billing.view)")
    .action(async (_opts, cmd: Command) => {
      const rt = getRuntime(cmd);
      const client = makeClient(rt.res);
      const space = await resolveSpace(rt);
      const state = await client.pool.get(space);
      if (rt.json) return printJSON(state);
      printKeyValue(poolRows(state));
    });
}

function usageCmd(): Command {
  return new Command("usage")
    .description("show what the space's Sandbox Cubes use of the pool, and the largest single Sandbox Cube (needs billing.view)")
    .action(async (_opts, cmd: Command) => {
      const rt = getRuntime(cmd);
      const client = makeClient(rt.res);
      const space = await resolveSpace(rt);
      const usage = await client.pool.usage(space);
      if (rt.json) return printJSON(usage);
      printKeyValue([
        ["vCPU", `${usage.vcpu.used} of ${usage.vcpu.total} in use`],
        ["RAM (GB)", `${usage.ramGb.used} of ${usage.ramGb.total} in use`],
        ["Disk (GB)", `${usage.diskGb.used} of ${usage.diskGb.total} reserved (kept backups: ${usage.backupDiskGb} GB)`],
        ["Sandbox Cubes", `${usage.runningCubes} running, ${usage.aliveCubes} alive`],
        ["Stopped or paused", `${usage.stoppedOrPausedCubes.current} of ${usage.stoppedOrPausedCubes.limit} allowed`],
        ["Largest Sandbox Cube", usage.perCubeMax ? describePoolSize(usage.perCubeMax) : "-"],
      ]);
    });
}

function menuCmd(): Command {
  return new Command("menu")
    .description("list the fixed pool sizes with their monthly price, and the bounds a custom size must stay within (needs billing.view)")
    .action(async (_opts, cmd: Command) => {
      const rt = getRuntime(cmd);
      const client = makeClient(rt.res);
      const space = await resolveSpace(rt);
      const menu = await client.pool.menu(space);
      if (rt.json) return printJSON(menu);
      printTable(
        ["VCPU", "RAM(GB)", "DISK(GB)", "PRICE/MONTH", "LARGEST CUBE"],
        menu.menu.map((m) => [
          String(m.vcpu),
          String(m.ramGb),
          String(m.diskGb),
          usd(m.monthlyPriceUsd),
          describePoolSize(m.perCubeMax),
        ]),
      );
      process.stdout.write(
        `\nA custom size costs the same per resource: ${menu.bounds.vcpu.min} to ${menu.bounds.vcpu.max} vCPU and ${menu.bounds.diskGb.min} to ${menu.bounds.diskGb.max} GB of disk. RAM is 2 GB per vCPU.\n`,
      );
    });
}

function previewCmd(): Command {
  return new Command("preview")
    .description("price a pool size without changing anything: what it charges now, at the end of the period and at the next renewal (needs billing.view)")
    .requiredOption("--vcpu <n>", "vCPU in the pool (whole number; 0 with --disk 0 prices a cancel)")
    .requiredOption("--disk <gb>", "GB of disk in the pool (whole number)")
    .action(async (opts, cmd: Command) => {
      const size = {
        vcpu: parsePoolAmount("--vcpu", opts.vcpu),
        diskGb: parsePoolAmount("--disk", opts.disk),
      };
      const rt = getRuntime(cmd);
      const client = makeClient(rt.res);
      const space = await resolveSpace(rt);
      const preview = await client.pool.preview(space, size);
      if (rt.json) return printJSON(preview);
      printKeyValue(previewRows(preview));
    });
}

function setCmd(): Command {
  return new Command("set")
    .description(
      "buy the first pool or resize it. An increase is charged now for the difference prorated to the day; a decrease takes effect at the end of the period and is refused while the space uses more than the new size. Needs billing.manage",
    )
    .option("--vcpu <n>", "vCPU in the pool (whole number; RAM is 2 GB per vCPU)")
    .option("--disk <gb>", "GB of disk in the pool (whole number)")
    .option("--cancel", "cancel the pool at the end of the period (the same as --vcpu 0 --disk 0); nothing is deleted")
    .option("--request-id <id>", "8 to 64 characters; the same id never charges an increase twice")
    .option("--idempotency-key <key>", "idempotency key (24h dedupe)")
    .option("-y, --yes", "skip the confirmation prompt")
    .action(async (opts, cmd: Command) => {
      if (opts.cancel && (opts.vcpu !== undefined || opts.disk !== undefined)) {
        throw new Error("--cancel cannot be used with --vcpu or --disk");
      }
      if (!opts.cancel && (opts.vcpu === undefined || opts.disk === undefined)) {
        throw new Error("give --vcpu and --disk, or --cancel");
      }
      const size = opts.cancel
        ? { vcpu: 0, diskGb: 0 }
        : { vcpu: parsePoolAmount("--vcpu", opts.vcpu), diskGb: parsePoolAmount("--disk", opts.disk) };
      const rt = getRuntime(cmd);
      const client = makeClient(rt.res);
      const space = await resolveSpace(rt);

      // Money moves, so a person at a terminal sees the price first. Scripts and pipes proceed, and -y skips it.
      if (shouldConfirm(opts)) {
        const preview = await client.pool.preview(space, size);
        process.stderr.write(`${previewRows(preview).map(([k, v]) => `${k}: ${v}`).join("\n")}\n`);
        const ok = await confirm("Apply this change? [y/N] ");
        if (!ok) return printAborted(rt.json);
      }

      const result = await client.pool.set(
        space,
        { ...size, ...(opts.requestId ? { requestId: opts.requestId as string } : {}) },
        opts.idempotencyKey ? { idempotencyKey: opts.idempotencyKey as string } : undefined,
      );
      if (rt.json) return printJSON(result);
      process.stdout.write(`${setResultLines(result).join("\n")}\n`);
    });
}

export function poolCommand(): Command {
  const pool = new Command("pool").description(
    "manage the space's Sandbox Pool: vCPU and disk bought for the whole space and shared by its Sandbox Cubes (billing pool). A plan gives credit and features, never a pool",
  );
  pool.addCommand(showCmd());
  pool.addCommand(setCmd());
  pool.addCommand(menuCmd());
  pool.addCommand(previewCmd());
  pool.addCommand(usageCmd());
  return pool;
}
