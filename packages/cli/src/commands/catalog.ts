import { Command } from "commander";

import { printJSON, printKeyValue, printTable } from "../lib/output.js";
import { getRuntime, makeClient } from "../lib/runtime.js";

function fmtVal(v: unknown): string {
  if (v === null || v === undefined) return "";
  if (typeof v === "object") return JSON.stringify(v);
  return String(v);
}

/** Flatten a top-level object field one level deep into `key.subkey` rows, so
 *  nested objects (e.g. pricing's `rates`) render as readable key/value pairs
 *  instead of a JSON blob. Exported for testing. */
export function flattenRows(entries: [string, unknown][]): [string, string][] {
  const rows: [string, string][] = [];
  for (const [k, v] of entries) {
    if (v && typeof v === "object" && !Array.isArray(v)) {
      for (const [sk, sv] of Object.entries(v as Record<string, unknown>)) {
        rows.push([`${k}.${sk}`, fmtVal(sv)]);
      }
    } else {
      rows.push([k, fmtVal(v)]);
    }
  }
  return rows;
}

/**
 * Render a catalog payload as text. If the payload has an array field, print any
 * scalar/object fields first (as key/value) and then the array as a table —
 * otherwise the non-array fields are silently dropped. This matters for
 * `pricing`, whose per-resource `rates` (the actual hourly prices), `currency`,
 * and `note` sit alongside the `tiers` array. `regions`/`images` have only the
 * array, so their output is unchanged.
 */
function renderCatalog(obj: Record<string, unknown>): void {
  const arrKey = Object.keys(obj).find((k) => Array.isArray(obj[k]));
  if (!arrKey) {
    printKeyValue(flattenRows(Object.entries(obj)));
    return;
  }
  const rest = flattenRows(Object.entries(obj).filter(([k]) => k !== arrKey));
  if (rest.length) printKeyValue(rest);
  const arr = (obj[arrKey] as Record<string, unknown>[]) ?? [];
  const cols = [...new Set(arr.flatMap((o) => Object.keys(o)))];
  printTable(
    cols.map((c) => c.toUpperCase()),
    arr.map((o) => cols.map((c) => fmtVal(o[c])))
  );
}

/**
 * Render `krova pricing`: the paid `plans`, the Sandbox Pool (`pool`) and the five monthly Cube sizes (`cubeSizes`) first, each as its own table instead of a JSON blob. The hourly `rates` and `tiers` come last and are labeled as what they are: the prices of legacy Cubes, which exist only in spaces that already billed by the hour.
 */
export function renderPricing(obj: Record<string, unknown>): void {
  const { tiers, plans, pool, cubeSizes, rates, note, ...rest } = obj as {
    rates?: Record<string, unknown>;
    note?: unknown;
    tiers?: Record<string, unknown>[];
    plans?: { slug: string; name: string; priceUsdPerMonth: number; includedUsageUsdPerMonth: number }[];
    pool?: {
      ramGbPerVcpu: number;
      rates: Record<string, number>;
      bounds: { vcpu: { min: number; max: number }; diskGb: { min: number; max: number } };
      menu: { vcpu: number; ramGb: number; diskGb: number; monthlyPriceUsd: number }[];
    } | null;
    cubeSizes?: { vcpu: number; ramGb: number; diskGb: number; monthlyPriceUsd: number }[];
    [key: string]: unknown;
  };
  const head = flattenRows(Object.entries(rest));
  if (head.length) printKeyValue(head);
  if (plans?.length) {
    process.stdout.write("\nPlans (credit and features, never a pool)\n");
    printTable(
      ["SLUG", "NAME", "PRICE/MONTH", "INCLUDED CREDIT/MONTH"],
      plans.map((p) => [p.slug, p.name, `$${p.priceUsdPerMonth}`, `$${p.includedUsageUsdPerMonth}`]),
    );
  }
  if (pool) {
    process.stdout.write(`\nSandbox Pool (RAM is ${pool.ramGbPerVcpu} GB per vCPU)\n`);
    printKeyValue([
      ["vCPU per month", `$${pool.rates.vcpuPerMonth}`],
      ["RAM GB per month", `$${pool.rates.ramGbPerMonth}`],
      ["Disk GB per month", `$${pool.rates.diskGbPerMonth}`],
      ["vCPU range", `${pool.bounds.vcpu.min} to ${pool.bounds.vcpu.max}`],
      ["Disk range (GB)", `${pool.bounds.diskGb.min} to ${pool.bounds.diskGb.max}`],
    ]);
    printTable(
      ["VCPU", "RAM(GB)", "DISK(GB)", "PRICE/MONTH"],
      pool.menu.map((m) => [String(m.vcpu), String(m.ramGb), String(m.diskGb), `$${m.monthlyPriceUsd}`]),
    );
  }
  if (cubeSizes?.length) {
    process.stdout.write("\nMonthly Cube sizes (krova cubes create --billing monthly)\n");
    printTable(
      ["VCPU", "RAM(GB)", "DISK(GB)", "PRICE/MONTH"],
      cubeSizes.map((s) => [String(s.vcpu), String(s.ramGb), String(s.diskGb), `$${s.monthlyPriceUsd}`]),
    );
  }
  if (rates) {
    process.stdout.write("\nLegacy hourly rates (only for Cubes in spaces that already billed by the hour)\n");
    printKeyValue(flattenRows(Object.entries({ rates })));
  }
  const cols = [...new Set((tiers ?? []).flatMap((o) => Object.keys(o)))];
  if (cols.length) {
    process.stdout.write("\nLegacy hourly volume tiers\n");
    printTable(cols.map((c) => c.toUpperCase()), (tiers ?? []).map((o) => cols.map((c) => fmtVal(o[c]))));
  }
  if (typeof note === "string" && note) process.stdout.write(`\n${note}\n`);
}

function catalogCmd(
  name: string,
  desc: string,
  fetch: (c: ReturnType<typeof makeClient>) => Promise<Record<string, unknown>>,
  render: (obj: Record<string, unknown>) => void = renderCatalog
): Command {
  return new Command(name)
    .description(desc)
    .action(async (_opts, cmd: Command) => {
      const rt = getRuntime(cmd);
      const client = makeClient(rt.res);
      const data = await fetch(client);
      if (rt.json) return printJSON(data);
      render(data);
    });
}

export function regionsCommand(): Command {
  return catalogCmd("regions", "list regions with available capacity", (c) =>
    c.catalog.regions() as Promise<Record<string, unknown>>
  );
}
export function imagesCommand(): Command {
  return catalogCmd("images", "list available OS images", (c) =>
    c.catalog.images() as Promise<Record<string, unknown>>
  );
}
export function pricingCommand(): Command {
  return catalogCmd(
    "pricing",
    "show the paid plans, the Sandbox Pool prices, the monthly Cube sizes and the hourly rates of legacy Cubes",
    (c) => c.catalog.pricing() as Promise<Record<string, unknown>>,
    renderPricing
  );
}
