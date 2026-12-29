import type { AppUsage, SpendCapState } from "@krovacloud/sdk";
import { Command } from "commander";

import { printJSON, printKeyValue } from "../lib/output.js";
import { getRuntime, makeClient, resolveSpace } from "../lib/runtime.js";
import { confirm, printAborted, shouldConfirm } from "../lib/safety.js";

const money = (value: number | undefined | null): string =>
  value === undefined || value === null ? "—" : `$${Number(value).toFixed(2)}`;

function usageRows(usage: AppUsage): [string, string][] {
  const rows: [string, string][] = [
    ["Period", usage.period ?? usage.month],
    ["Hours so far", String(usage.hoursSoFar)],
    [
      "Sold size",
      `${usage.sold.vcpus} vCPU / ${(usage.sold.ramMb / 1024).toFixed(2)} GB RAM / ${usage.sold.diskGb} GB disk`,
    ],
    [
      "Included",
      `${usage.included.vcpuHours} vCPU-h / ${usage.included.ramGbHours} GB-h RAM / ${usage.included.diskGbHours} GB-h disk`,
    ],
    ["Rates", usage.ratesVersion],
  ];
  if (usage.subtotalOverageUsd !== undefined) {
    rows.push(["Overage subtotal", money(usage.subtotalOverageUsd)]);
  }
  if (usage.baseUsd !== undefined) rows.push(["Base plan", money(usage.baseUsd)]);
  if (usage.estimatedTotalUsd !== undefined) {
    rows.push(["Estimated total", money(usage.estimatedTotalUsd)]);
  }
  if (usage.cap) {
    rows.push(
      ["Usage-based scaling", usage.cap.usageBasedScalingEnabled ? "on" : "off"],
      ["Spend cap", money(usage.cap.spendCapUsd)],
      ["Usage this period", `${money(usage.cap.usageUsedUsd)} (${usage.cap.usedPct}%)`],
      ["Cap state", usage.cap.state],
    );
  } else {
    rows.push(["Money fields", "hidden (the key's member needs billing.view)"]);
  }
  return rows;
}

function capRows(cap: SpendCapState): [string, string][] {
  return [
    ["Usage-based scaling", cap.usageBasedScalingEnabled ? "on" : "off"],
    ["Spend cap", money(cap.spendCapUsd)],
    ["Usage this period", money(cap.usageUsedUsd)],
    ["Cap state", cap.state],
    ["Alerts fired at", (cap.alertsPct ?? []).length ? `${cap.alertsPct.join(", ")}%` : "none yet"],
  ];
}

function printCap(cap: SpendCapState): void {
  printKeyValue(capRows(cap));
  process.stdout.write(
    "\nChange it with `krova cap set <usd>` or `krova scaling on|off` (usage-based scaling and the spend cap are the only size controls; there is no manual resize).\n",
  );
}

export function usageCommand(): Command {
  return new Command("usage")
    .description("show this month's app-platform usage, overage estimate and spend cap")
    .option("--month <YYYY-MM>", "month to report (default: the current month)")
    .action(async (opts, c: Command) => {
      const rt = getRuntime(c);
      const client = makeClient(rt.res);
      const space = await resolveSpace(rt);
      const usage = await client.appPlatform.usage.get(space, {
        ...(typeof opts.month === "string" && opts.month ? { month: opts.month } : {}),
      });
      if (rt.json) return printJSON(usage);
      printKeyValue(usageRows(usage));
    });
}

export function billingCommand(): Command {
  return new Command("billing")
    .description("show current usage, the spend cap and the one-plan pricing summary")
    .option("--month <YYYY-MM>", "month to report (default: the current month)")
    .action(async (opts, c: Command) => {
      const rt = getRuntime(c);
      const client = makeClient(rt.res);
      const space = await resolveSpace(rt);
      const usage = await client.appPlatform.usage.get(space, {
        ...(typeof opts.month === "string" && opts.month ? { month: opts.month } : {}),
      });
      const cap = await client.appPlatform.spendCap.get(space);
      if (rt.json) return printJSON({ usage, spendCap: cap });
      printKeyValue(usageRows(usage));
      process.stdout.write("\nSpend cap\n");
      printKeyValue(capRows(cap));
      process.stdout.write(
        "\nOne plan: $5/month includes 1 vCPU, 2 GB RAM and 10 GB disk. Overage is billed hourly only while usage-based scaling is on and stops at the cap.\n",
      );
    });
}

function parseCapUsd(raw: unknown): number {
  const text = String(raw ?? "").trim();
  const n = Number(text);
  if (!text || !Number.isFinite(n) || n < 0) {
    throw new Error(`cap must be a non-negative USD amount (got "${String(raw)}")`);
  }
  return n;
}

export function capCommand(): Command {
  const cmd = new Command("cap").description(
    "read the spend cap; `krova cap set <usd>` changes it (usage-based scaling and the cap are the only size controls)",
  );
  cmd.action(async (_opts, c: Command) => {
    const rt = getRuntime(c);
    const client = makeClient(rt.res);
    const space = await resolveSpace(rt);
    const cap = await client.appPlatform.spendCap.get(space);
    if (rt.json) return printJSON(cap);
    printCap(cap);
  });

  cmd
    .command("show")
    .description("show the usage-based scaling switch and spend cap")
    .action(async (_opts, c: Command) => {
      const rt = getRuntime(c);
      const client = makeClient(rt.res);
      const space = await resolveSpace(rt);
      const cap = await client.appPlatform.spendCap.get(space);
      if (rt.json) return printJSON(cap);
      printCap(cap);
    });

  cmd
    .command("set")
    .argument("<usd>", "monthly spend cap in USD (0 disables paid overage; max 1000)")
    .option("--idempotency-key <key>", "idempotency key (24h dedupe)")
    .option("-y, --yes", "skip the confirmation prompt")
    .description("set the monthly spend cap (usage-based scaling never bills beyond it)")
    .action(async (usd: string, opts, c: Command) => {
      const amount = parseCapUsd(usd);
      const rt = getRuntime(c);
      const client = makeClient(rt.res);
      const space = await resolveSpace(rt);
      const before = await client.appPlatform.spendCap.get(space);
      if (shouldConfirm(opts)) {
        const ok = await confirm(
          `Set the spend cap from ${money(before.spendCapUsd)} to ${money(amount)}? Usage-based scaling stops at the cap. [y/N] `,
        );
        if (!ok) return printAborted(rt.json);
      }
      const cap = await client.appPlatform.spendCap.set(
        space,
        { spendCapUsd: amount },
        opts.idempotencyKey ? { idempotencyKey: String(opts.idempotencyKey) } : undefined,
      );
      if (rt.json) return printJSON(cap);
      process.stdout.write(`Spend cap set to ${money(cap.spendCapUsd)}\n`);
      printKeyValue(capRows(cap).filter(([k]) => k !== "Spend cap"));
    });

  return cmd;
}

export function scalingCommand(): Command {
  const cmd = new Command("scaling")
    .description(
      "show usage-based scaling (auto-scaling); `krova scaling on|off` toggles it and the spend cap caps it. There is no manual resize, upgrade, downgrade or pause on the app platform.",
    );
  cmd.action(async (_opts, c: Command) => {
    const rt = getRuntime(c);
    const client = makeClient(rt.res);
    const space = await resolveSpace(rt);
    const [capacity, cap] = await Promise.all([
      client.appPlatform.capacity.get(space),
      client.appPlatform.spendCap.get(space),
    ]);
    if (rt.json) {
      return printJSON({
        autoScale: capacity.autoScale,
        current: capacity.current,
        included: capacity.included,
        autoScaled: capacity.autoScaled,
        estimate: capacity.estimate,
        spendCap: cap,
      });
    }
    printKeyValue([
      ["Usage-based scaling", capacity.autoScale.enabled ? "on" : "off"],
      ["Auto-scale state", capacity.autoScale.state],
      ["Limited by cap", capacity.autoScale.limitedByCap ? "yes" : "no"],
      [
        "Current size",
        `${capacity.current.vcpus} vCPU / ${(capacity.current.ramMb / 1024).toFixed(2)} GB RAM / ${capacity.current.diskGb} GB disk`,
      ],
      [
        "Included",
        `${capacity.included.vcpus} vCPU / ${(capacity.included.ramMb / 1024).toFixed(2)} GB RAM / ${capacity.included.diskGb} GB disk`,
      ],
      [
        "Auto-scaled beyond included",
        `${capacity.autoScaled.vcpus} vCPU / ${(capacity.autoScaled.ramMb / 1024).toFixed(2)} GB RAM / ${capacity.autoScaled.diskGb} GB disk`,
      ],
      ["Spend cap", money(cap.spendCapUsd)],
      ["Cap state", cap.state],
      ["Estimate", `${money(capacity.estimate.monthUsd)}/month at the current size`],
    ]);
    process.stdout.write(
      "\nSize changes are automatic. Use `krova scaling on --cap <usd>` or `krova cap set <usd>`; manual resize/upgrade/downgrade/pause are not offered on the app platform.\n",
    );
  });

  cmd
    .command("on")
    .option("--cap <usd>", "also set the monthly spend cap in USD")
    .option("--idempotency-key <key>", "idempotency key (24h dedupe)")
    .option("-y, --yes", "skip the confirmation prompt")
    .description("turn usage-based scaling on (the Cube can grow up to the spend cap and add usage charges)")
    .action(async (opts, c: Command) => {
      const capUsd = opts.cap !== undefined ? parseCapUsd(opts.cap) : undefined;
      const rt = getRuntime(c);
      const client = makeClient(rt.res);
      const space = await resolveSpace(rt);
      if (shouldConfirm(opts)) {
        const ok = await confirm(
          `Turn usage-based scaling on${capUsd !== undefined ? ` with a ${money(capUsd)} spend cap` : ""}? The Cube can grow and add usage charges up to the cap. [y/N] `,
        );
        if (!ok) return printAborted(rt.json);
      }
      const cap = await client.appPlatform.usageScaling.set(
        space,
        { enabled: true, ...(capUsd !== undefined ? { spendCapUsd: capUsd } : {}) },
        opts.idempotencyKey ? { idempotencyKey: String(opts.idempotencyKey) } : undefined,
      );
      if (rt.json) return printJSON(cap);
      process.stdout.write(`Usage-based scaling is on. Spend cap: ${money(cap.spendCapUsd)}\n`);
      printKeyValue(capRows(cap).filter(([k]) => k !== "Usage-based scaling" && k !== "Spend cap"));
    });

  cmd
    .command("off")
    .option("--idempotency-key <key>", "idempotency key (24h dedupe)")
    .option("-y, --yes", "skip the confirmation prompt")
    .description("turn usage-based scaling off (the Cube stays at its current size)")
    .action(async (opts, c: Command) => {
      const rt = getRuntime(c);
      const client = makeClient(rt.res);
      const space = await resolveSpace(rt);
      if (shouldConfirm(opts)) {
        const ok = await confirm("Turn usage-based scaling off? The Cube will not auto-scale until it is on again. [y/N] ");
        if (!ok) return printAborted(rt.json);
      }
      const cap = await client.appPlatform.usageScaling.set(
        space,
        { enabled: false },
        opts.idempotencyKey ? { idempotencyKey: String(opts.idempotencyKey) } : undefined,
      );
      if (rt.json) return printJSON(cap);
      process.stdout.write(`Usage-based scaling is off. Spend cap remains ${money(cap.spendCapUsd)}\n`);
    });

  return cmd;
}
