import assert from "node:assert/strict";
import { after, before, test } from "node:test";

import { BILLING_REFUSAL_CODES, BillingRefusedError, CubeScopedKeyError, KrovaError } from "@krovacloud/sdk";

import { billingRows, buildCreateBody, createCmd, cubesCommand, describeBilling } from "../src/commands/cubes.js";
import { poolCommand, parsePoolAmount, poolRows, previewRows, setResultLines, usd } from "../src/commands/pool.js";
import { BILLING_HINTS, errorHint } from "../src/lib/hints.js";
import { cube, json, type MockApi, runCli, startMockApi } from "./helpers/mock-api.js";

const POOL = {
  vcpu: 4,
  ramGb: 8,
  diskGb: 80,
  monthlyPriceUsd: 26,
  currentPeriodStart: "2026-12-01T00:00:00.000Z",
  currentPeriodEnd: "2027-01-01T00:00:00.000Z",
  pendingChange: null,
  perCubeMax: { vcpu: 4, ramGb: 8, diskGb: 60 },
};

const billed = (id: string, name: string, extra: Record<string, unknown> = {}) =>
  cube(id, name, { billing: "pool", monthlyPriceUsd: null, paidThrough: null, cancelAtCycleEnd: false, costPerHour: undefined, ...extra });

let api: MockApi;
let seen: { method?: string; url?: string; body?: string; idempotencyKey?: string };

before(async () => {
  api = await startMockApi();
});
after(async () => {
  await api.close();
});

/** Answer each request with `status` and `payload` and record what was asked. */
function reply(status: number, payload: unknown): void {
  seen = {};
  api.on((req, res, body) => {
    seen = {
      method: req.method,
      url: req.url,
      body,
      idempotencyKey: req.headers["idempotency-key"] as string | undefined,
    };
    // A command that names its Cube first lists them to resolve the name.
    if (req.method === "GET" && req.url?.startsWith("/api/v1/spaces/space_1/cubes?")) {
      return json(res, 200, { cubes: [billed("cube_1", "web")], pagination: { totalPages: 1 } });
    }
    json(res, status, payload);
  });
}

// ── command shape ────────────────────────────────────────────────────────────

test("krova pool has show, set, menu, preview and usage", () => {
  const names = poolCommand().commands.map((c) => c.name()).sort();
  assert.deepEqual(names, ["menu", "preview", "set", "show", "usage"]);
  const set = poolCommand().commands.find((c) => c.name() === "set");
  assert.deepEqual(set?.options.map((o) => o.long).sort(), [
    "--cancel",
    "--disk",
    "--idempotency-key",
    "--request-id",
    "--vcpu",
    "--yes",
  ]);
});

test("cubes has cancel, undo-cancel, promote, demote, undo-demote, convert and migrate, each with <cube>", () => {
  for (const name of ["cancel", "undo-cancel", "promote", "demote", "undo-demote", "convert", "migrate"]) {
    const cmd = cubesCommand().commands.find((c) => c.name() === name);
    assert.ok(cmd, `cubes must expose ${name}`);
    assert.equal(cmd.registeredArguments.length, 1, `${name} takes <cube>`);
    assert.ok(cmd.options.some((o) => o.long === "--idempotency-key"), `${name} takes --idempotency-key`);
  }
  const cancel = cubesCommand().commands.find((c) => c.name() === "cancel");
  assert.ok(cancel?.options.some((o) => o.long === "--keep-backup"));
});

test("cubes create takes --billing with pool or monthly only", () => {
  const billing = createCmd().options.find((o) => o.long === "--billing");
  assert.ok(billing);
  assert.deepEqual(billing.argChoices, ["pool", "monthly"]);
});

// ── pure helpers ─────────────────────────────────────────────────────────────

test("buildCreateBody sends billing only when it is given", () => {
  const input = { name: "a", image: "ubuntu-24.04", sshKey: "ssh-ed25519 AAAA", vcpu: "1", ram: "1", disk: "20" };
  assert.equal("billing" in buildCreateBody(input), false);
  assert.equal(buildCreateBody({ ...input, billing: "monthly" }).billing, "monthly");
  assert.equal(buildCreateBody({ ...input, billing: "pool" }).billing, "pool");
});

test("parsePoolAmount takes whole numbers including 0 and nothing else", () => {
  assert.equal(parsePoolAmount("--vcpu", "0"), 0);
  assert.equal(parsePoolAmount("--vcpu", "12"), 12);
  for (const bad of ["", "-1", "1.5", "0x10", "1e1", " 5", "four"]) {
    assert.throws(() => parsePoolAmount("--vcpu", bad), /--vcpu must be a whole number of 0 or more/, JSON.stringify(bad));
  }
});

test("usd formats cents", () => {
  assert.equal(usd(26), "$26.00");
  assert.equal(usd(0.5), "$0.50");
});

test("poolRows, previewRows and setResultLines read the pool", () => {
  assert.deepEqual(poolRows({ state: "no_pool", pool: null }).map(([k]) => k), ["State"]);
  const rows = Object.fromEntries(poolRows({ state: "active", pool: { ...POOL, pendingChange: { vcpu: 0, ramGb: 0, diskGb: 0 } } }));
  assert.equal(rows["Price per month"], "$26.00");
  assert.equal(rows["Pending change"], "the pool ends at the end of the period");
  assert.equal(rows["Largest Sandbox Cube"], "4 vCPU, 8 GB RAM, 60 GB disk");

  const preview = Object.fromEntries(
    previewRows({
      kind: "increase",
      target: { vcpu: 6, ramGb: 12, diskGb: 120, monthlyPriceUsd: 39 },
      effective: { vcpu: 6, ramGb: 12, diskGb: 120 },
      pendingChange: null,
      chargeNowUsd: 6.5,
      fullDifferenceUsd: 13,
      nextRenewalUsd: 39,
      daysLeft: 15,
      periodEnd: "2027-01-01T00:00:00.000Z",
    }),
  );
  assert.equal(preview.Change, "increase the pool now");
  assert.equal(preview["Charged now"], "$6.50");

  const lines = setResultLines({
    status: "increased",
    chargedUsd: 6.5,
    fromPlanCreditUsd: 2,
    fromWalletUsd: 4.5,
    pool: POOL,
  });
  assert.deepEqual(lines, [
    "Increased the pool to 4 vCPU, 8 GB RAM, 80 GB disk",
    "Charged $6.50 ($2.00 plan credit, $4.50 balance)",
  ]);
  assert.match(setResultLines({ status: "scheduled", kind: "cancel", effectiveAt: "2027-01-01", pool: POOL })[0] ?? "", /pool ends at 2027-01-01; nothing is deleted/);
});

test("billingRows describes each billing kind and never prints an hourly cost", () => {
  const base = cube("c", "n", { costPerHour: undefined });
  const pool = Object.fromEntries(billingRows({ ...base, billing: "pool" } as never));
  assert.equal(pool.Billing, describeBilling("pool"));
  assert.equal("Cost/hour" in pool, false);
  assert.equal("Monthly price" in pool, false);

  const monthly = Object.fromEntries(
    billingRows({ ...base, billing: "monthly", monthlyPriceUsd: 12, paidThrough: "2027-01-01T00:00:00.000Z", cancelAtCycleEnd: true } as never),
  );
  assert.equal(monthly["Monthly price"], "$12");
  assert.equal(monthly["Paid through"], "2027-01-01T00:00:00.000Z");
  assert.equal(monthly["Cancels at cycle end"], "yes");

  const legacy = Object.fromEntries(billingRows({ ...base, billing: "legacy" } as never));
  assert.equal(legacy.Billing, describeBilling("legacy"));
  assert.equal("Cost/hour" in legacy, false);
  assert.equal(describeBilling(undefined), "-");
});

test("every billing refusal code has its own hint, and the hint replaces the generic 409 one", () => {
  for (const code of BILLING_REFUSAL_CODES) {
    assert.ok(BILLING_HINTS[code], `no hint for ${code}`);
    const err = new BillingRefusedError("refused", { status: 409, code });
    assert.equal(errorHint(err, "https://krova.cloud"), BILLING_HINTS[code]);
    assert.doesNotMatch(BILLING_HINTS[code], /Try again in a moment/);
  }
  const scoped = new CubeScopedKeyError("limited", { status: 403, code: "forbidden_cube_scoped_key" });
  assert.match(errorHint(scoped, "x") ?? "", /limited to one Cube/);
  // Another 409 keeps the generic hint.
  assert.match(errorHint(new KrovaError("busy", { status: 409, code: "cube_busy" }), "x") ?? "", /conflicting state/);
  // A 409 where waiting changes nothing says what to do instead.
  assert.match(errorHint(new KrovaError("in use", { status: 409, code: "pool_in_use" }), "x") ?? "", /krova pool usage/);
  assert.match(errorHint(new KrovaError("no", { status: 409, code: "monthly_cube_no_delete" }), "x") ?? "", /krova cubes cancel/);
  assert.match(errorHint(new KrovaError("unpaid", { status: 409, code: "monthly_cube_unpaid" }), "x") ?? "", /missed month is paid/);
});

// ── the CLI against a mock API ───────────────────────────────────────────────

test("`krova pool show` prints the pool, and `--json` prints the API body", async () => {
  reply(200, { state: "active", pool: POOL });
  const text = await runCli(api.baseUrl, ["pool", "show"]);
  assert.equal(text.code, 0, text.stderr);
  assert.equal(seen.url, "/api/v1/spaces/space_1/pool");
  assert.match(text.stdout, /State\s+active/);
  assert.match(text.stdout, /Price per month\s+\$26\.00/);
  assert.match(text.stdout, /Largest Sandbox Cube\s+4 vCPU, 8 GB RAM, 60 GB disk/);

  const asJson = await runCli(api.baseUrl, ["pool", "show", "--json"]);
  assert.deepEqual(JSON.parse(asJson.stdout), { state: "active", pool: POOL });
});

test("`krova pool show` says so when the space has no pool", async () => {
  reply(200, { state: "no_pool", pool: null });
  const run = await runCli(api.baseUrl, ["pool", "show"]);
  assert.equal(run.code, 0, run.stderr);
  assert.match(run.stdout, /no pool/);
});

test("`krova pool set` PUTs the size, passes the keys and prints the charge", async () => {
  reply(200, { status: "purchased", chargedUsd: 26, fromWalletUsd: 26, pool: POOL });
  const run = await runCli(api.baseUrl, [
    "pool",
    "set",
    "--vcpu",
    "4",
    "--disk",
    "80",
    "--request-id",
    "req-12345678",
    "--idempotency-key",
    "idem-1",
    "-y",
  ]);
  assert.equal(run.code, 0, run.stderr);
  assert.equal(seen.method, "PUT");
  assert.equal(seen.idempotencyKey, "idem-1");
  assert.deepEqual(JSON.parse(seen.body ?? ""), { vcpu: 4, diskGb: 80, requestId: "req-12345678" });
  assert.match(run.stdout, /Bought a pool of 4 vCPU, 8 GB RAM, 80 GB disk/);
  assert.match(run.stdout, /Charged \$26\.00 \(\$26\.00 balance\)/);
});

test("`krova pool set --cancel` sends 0 and 0", async () => {
  reply(200, { status: "scheduled", kind: "cancel", effectiveAt: "2027-01-01T00:00:00.000Z", pool: POOL });
  const run = await runCli(api.baseUrl, ["pool", "set", "--cancel", "-y"]);
  assert.equal(run.code, 0, run.stderr);
  assert.deepEqual(JSON.parse(seen.body ?? ""), { vcpu: 0, diskGb: 0 });
  assert.match(run.stdout, /The pool ends at 2027-01-01T00:00:00.000Z; nothing is deleted/);
});

test("`krova pool set` checks its flags before any request", async () => {
  reply(200, {});
  for (const args of [["pool", "set"], ["pool", "set", "--vcpu", "4"], ["pool", "set", "--cancel", "--vcpu", "4"], ["pool", "set", "--vcpu", "x", "--disk", "40"]]) {
    seen = {};
    const run = await runCli(api.baseUrl, args);
    assert.equal(run.code, 1, args.join(" "));
    assert.equal(seen.method, undefined, `${args.join(" ")} sent a request`);
  }
});

test("`krova pool menu`, `preview` and `usage` print their tables", async () => {
  reply(200, {
    bounds: { vcpu: { min: 2, max: 100 }, diskGb: { min: 40, max: 400 } },
    menu: [{ vcpu: 2, ramGb: 4, diskGb: 40, monthlyPriceUsd: 13, perCubeMax: { vcpu: 2, ramGb: 4, diskGb: 40 } }],
  });
  const menu = await runCli(api.baseUrl, ["pool", "menu"]);
  assert.equal(menu.code, 0, menu.stderr);
  assert.match(menu.stdout, /PRICE\/MONTH/);
  assert.match(menu.stdout, /\$13\.00/);
  assert.match(menu.stdout, /2 to 100 vCPU and 40 to 400 GB of disk/);

  reply(200, {
    kind: "purchase",
    target: { vcpu: 4, ramGb: 8, diskGb: 80, monthlyPriceUsd: 26 },
    effective: { vcpu: 4, ramGb: 8, diskGb: 80 },
    pendingChange: null,
    chargeNowUsd: 26,
    fullDifferenceUsd: 26,
    nextRenewalUsd: 26,
    daysLeft: null,
    periodEnd: null,
  });
  const preview = await runCli(api.baseUrl, ["pool", "preview", "--vcpu", "4", "--disk", "80"]);
  assert.equal(preview.code, 0, preview.stderr);
  assert.equal(seen.method, "POST");
  assert.equal(seen.url, "/api/v1/spaces/space_1/pool/preview");
  assert.deepEqual(JSON.parse(seen.body ?? ""), { vcpu: 4, diskGb: 80 });
  assert.match(preview.stdout, /Charged now\s+\$26\.00/);

  reply(200, {
    aliveCubes: 2,
    backupDiskGb: 5,
    diskGb: { used: 45, total: 80 },
    perCubeMax: { vcpu: 4, ramGb: 8, diskGb: 60 },
    ramGb: { used: 2, total: 8 },
    runningCubes: 1,
    stoppedOrPausedCubes: { current: 1, limit: 5 },
    vcpu: { used: 1, total: 4 },
  });
  const usage = await runCli(api.baseUrl, ["pool", "usage"]);
  assert.equal(usage.code, 0, usage.stderr);
  assert.match(usage.stdout, /vCPU\s+1 of 4 in use/);
  assert.match(usage.stdout, /Stopped or paused\s+1 of 5 allowed/);
});

test("a pool refusal prints the API message and the hint for its code", async () => {
  reply(409, { error: "This space has a paid plan and no pool.", code: "no_pool" });
  const run = await runCli(api.baseUrl, ["cubes", "create", "--name", "a", "--image", "ubuntu-24.04", "--ssh-key", "ssh-ed25519 AAAA", "--vcpu", "1", "--ram", "1", "--disk", "20", "--billing", "pool"]);
  assert.equal(run.code, 1);
  assert.deepEqual(JSON.parse(seen.body ?? "").billing, "pool");
  assert.match(run.stderr, /Error: This space has a paid plan and no pool\./);
  assert.match(run.stderr, /krova pool set --vcpu <n> --disk <gb>/);
  assert.doesNotMatch(run.stderr, /Try again in a moment/);
});

test("--json keeps a billing refusal as plain text on stderr, with no hint", async () => {
  reply(409, { error: "Pool full.", code: "pool_full" });
  const run = await runCli(api.baseUrl, ["cubes", "wake", "web", "--json"]);
  assert.equal(run.code, 1);
  assert.equal(run.stderr, "Error: Pool full.\n");
});

test("`krova cubes cancel` POSTs keepBackup and prints when it ends", async () => {
  reply(200, { success: true, cancelAt: "2027-01-01T00:00:00.000Z", keepBackup: true, cube: null });
  const run = await runCli(api.baseUrl, ["cubes", "cancel", "web", "--keep-backup", "--idempotency-key", "idem-2", "-y"]);
  assert.equal(run.code, 0, run.stderr);
  assert.equal(seen.method, "POST");
  assert.equal(seen.url, "/api/v1/spaces/space_1/cubes/cube_1/cancel");
  assert.equal(seen.idempotencyKey, "idem-2");
  assert.deepEqual(JSON.parse(seen.body ?? ""), { keepBackup: true });
  assert.match(run.stdout, /Cube cube_1 is set to cancel at 2027-01-01T00:00:00.000Z/);
  assert.match(run.stdout, /A backup of its disk is kept/);
  assert.match(run.stdout, /krova cubes undo-cancel cube_1/);
});

test("`krova cubes undo-cancel`, `promote`, `demote`, `undo-demote`, `convert` and `migrate` call their routes", async () => {
  const cases: { args: string[]; method: string; url: string; payload: unknown; out: RegExp }[] = [
    { args: ["undo-cancel", "web"], method: "POST", url: "undo-cancel", payload: { success: true, renewsAt: "2027-01-01T00:00:00.000Z", cube: null }, out: /Cancel undone for cube cube_1; it renews at 2027-01-01/ },
    { args: ["promote", "web", "-y"], method: "POST", url: "promote", payload: { billing: "monthly", cubeId: "cube_1", cycleStartedAt: "a", cycleEndsAt: "b", monthlyPriceUsd: "12.0000" }, out: /now billed monthly at \$12\.00 a month/ },
    { args: ["demote", "web"], method: "POST", url: "demote", payload: { cubeId: "cube_1", demoteAt: "2027-01-01T00:00:00.000Z" }, out: /moves into the pool at 2027-01-01/ },
    { args: ["undo-demote", "web"], method: "DELETE", url: "demote", payload: { cubeId: "cube_1", cleared: false }, out: /No demote was scheduled/ },
    { args: ["convert", "web", "-y"], method: "POST", url: "convert", payload: { billing: "pool", cubeId: "cube_1" }, out: /now a Sandbox Cube, billed from the pool/ },
    { args: ["migrate", "web", "-y"], method: "POST", url: "migrate", payload: { billing: "monthly", cubeId: "cube_1", cycleStartedAt: "a", cycleEndsAt: "b", monthlyPriceUsd: "21.0000" }, out: /now billed monthly at \$21\.00 a month/ },
  ];
  for (const c of cases) {
    reply(200, c.payload);
    const run = await runCli(api.baseUrl, ["cubes", ...c.args]);
    assert.equal(run.code, 0, `${c.args.join(" ")}: ${run.stderr}`);
    assert.equal(seen.method, c.method, c.args.join(" "));
    assert.equal(seen.url, `/api/v1/spaces/space_1/cubes/cube_1/${c.url}`, c.args.join(" "));
    assert.match(run.stdout, c.out, c.args.join(" "));
    const asJson = await runCli(api.baseUrl, ["cubes", ...c.args, "--json"]);
    assert.deepEqual(JSON.parse(asJson.stdout), c.payload, `${c.args.join(" ")} --json`);
  }
});

test("a refused cancel says why: not_monthly is a 422, cancel_pending a billing 409 with its hint", async () => {
  reply(422, { error: "Only a monthly Cube can be canceled.", code: "not_monthly" });
  const notMonthly = await runCli(api.baseUrl, ["cubes", "cancel", "web", "-y"]);
  assert.equal(notMonthly.code, 1);
  assert.match(notMonthly.stderr, /Only a monthly Cube can be canceled\./);

  reply(409, { error: "A cancel is already pending.", code: "cancel_pending" });
  const pending = await runCli(api.baseUrl, ["cubes", "demote", "web"]);
  assert.equal(pending.code, 1);
  assert.match(pending.stderr, /krova cubes undo-cancel <cube>/);
});

test("`krova cubes create --billing monthly` sends the field", async () => {
  reply(201, { cube: billed("cube_9", "m", { billing: "monthly", monthlyPriceUsd: 6, paidThrough: "2027-01-19T00:00:00.000Z" }) });
  const run = await runCli(api.baseUrl, ["cubes", "create", "--name", "m", "--image", "ubuntu-24.04", "--ssh-key", "ssh-ed25519 AAAA", "--vcpu", "1", "--ram", "2", "--disk", "40", "--billing", "monthly"]);
  assert.equal(run.code, 0, run.stderr);
  assert.equal(JSON.parse(seen.body ?? "").billing, "monthly");
});

test("`--billing legacy` is refused before any request", async () => {
  reply(201, {});
  const run = await runCli(api.baseUrl, ["cubes", "create", "--name", "m", "--image", "ubuntu-24.04", "--ssh-key", "ssh-ed25519 AAAA", "--billing", "legacy"]);
  assert.notEqual(run.code, 0);
  assert.equal(seen.method, undefined);
  assert.match(run.stderr, /Allowed choices are pool, monthly/);
});

test("`krova cubes get` shows the billing rows, and the monthly price and cycle for a monthly Cube", async () => {
  reply(200, { cube: billed("cube_1", "web", { billing: "monthly", monthlyPriceUsd: 12, paidThrough: "2027-01-01T00:00:00.000Z", cancelAtCycleEnd: true }) });
  const run = await runCli(api.baseUrl, ["cubes", "get", "cube_1"]);
  assert.equal(run.code, 0, run.stderr);
  assert.match(run.stdout, /Billing\s+monthly/);
  assert.match(run.stdout, /Monthly price\s+\$12/);
  assert.match(run.stdout, /Paid through\s+2027-01-01/);
  assert.match(run.stdout, /Cancels at cycle end\s+yes/);
  assert.doesNotMatch(run.stdout, /Cost\/hour/);
});

test("`krova cubes list` has a BILLING column", async () => {
  api.on((_req, res) => json(res, 200, { cubes: [billed("cube_1", "web")], pagination: { totalPages: 1 } }));
  const run = await runCli(api.baseUrl, ["cubes", "list"]);
  assert.equal(run.code, 0, run.stderr);
  assert.match(run.stdout, /STATE\s+BILLING\s+VCPU/);
  assert.match(run.stdout, /running\s+pool\s+2/);
});

test("`krova pricing` prints the plans, the pool and the monthly sizes", async () => {
  reply(200, {
    currency: "USD",
    rates: { vcpuPerHour: 0.01, ramGbPerHour: 0.005, diskGbPerHour: 0.0001 },
    tiers: [{ minVcpus: 1, maxVcpus: 4, multiplier: 1, label: "Standard" }],
    plans: [{ slug: "cube_lite", name: "Lite", priceUsdPerMonth: 5, includedUsageUsdPerMonth: 6, limits: {} }],
    pool: {
      ramGbPerVcpu: 2,
      rates: { vcpuPerMonth: 5, ramGbPerMonth: 1, diskGbPerMonth: 0.1 },
      bounds: { vcpu: { min: 2, max: 100 }, diskGb: { min: 40, max: 400 } },
      perCubeMaxCap: { vcpu: 16, ramGb: 32, diskGb: 60 },
      menu: [{ vcpu: 2, ramGb: 4, diskGb: 40, monthlyPriceUsd: 13, perCubeMax: { vcpu: 2, ramGb: 4, diskGb: 40 } }],
    },
    cubeSizes: [{ vcpu: 1, ramGb: 1, diskGb: 20, monthlyPriceUsd: 3 }],
    note: "n",
  });
  const run = await runCli(api.baseUrl, ["pricing"]);
  assert.equal(run.code, 0, run.stderr);
  assert.match(run.stdout, /Plans \(credit and features, never a pool\)/);
  assert.match(run.stdout, /cube_lite\s+Lite\s+\$5\s+\$6/);
  assert.match(run.stdout, /Sandbox Pool \(RAM is 2 GB per vCPU\)/);
  assert.match(run.stdout, /Monthly Cube sizes/);
  assert.doesNotMatch(run.stdout, /\{"slug"/);
  // The hourly rates are last and say they are for legacy Cubes only.
  assert.match(run.stdout, /Legacy hourly rates \(only for Cubes in spaces that already billed by the hour\)/);
  assert.match(run.stdout, /rates\.vcpuPerHour\s+0\.01/);
  assert.ok(run.stdout.indexOf("Plans (credit") < run.stdout.indexOf("Legacy hourly rates"), "plans come before the legacy rates");
});

test("`krova pricing` with no pool and no sizes still prints", async () => {
  reply(200, {
    currency: "USD",
    rates: { vcpuPerHour: 0.01, ramGbPerHour: 0.005, diskGbPerHour: 0.0001 },
    tiers: [],
    plans: [],
    pool: null,
    cubeSizes: [],
    note: "n",
  });
  const run = await runCli(api.baseUrl, ["pricing"]);
  assert.equal(run.code, 0, run.stderr);
  assert.match(run.stdout, /currency\s+USD/);
  assert.doesNotMatch(run.stdout, /Sandbox Pool/);
});
