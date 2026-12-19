import assert from "node:assert/strict";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { after, before, test } from "node:test";
import {
  BILLING_REFUSAL_CODES,
  BillingRefusedError,
  CubeScopedKeyError,
  isBillingRefusalCode,
  KrovaClient,
  KrovaError,
} from "../src/index.js";

type Handler = (req: IncomingMessage, res: ServerResponse, body: string) => void;

let server: Server;
let baseUrl: string;
let handler: Handler;

before(async () => {
  server = createServer((req, res) => {
    let body = "";
    req.on("data", (chunk) => {
      body += chunk;
    });
    req.on("end", () => handler(req, res, body));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/v1`;
});

after(async () => {
  await new Promise<void>((resolve, reject) =>
    server.close((err) => (err ? reject(err) : resolve())),
  );
});

function json(res: ServerResponse, status: number, payload: unknown): void {
  res.writeHead(status, { "content-type": "application/json" });
  res.end(JSON.stringify(payload));
}

const client = () => new KrovaClient({ apiKey: "kro_test", baseUrl, maxRetries: 0 });

type Seen = { method?: string; url?: string; body?: string; idempotencyKey?: string };

/** Answer every request with `status` and `payload`, and record what was asked. */
function reply(status: number, payload: unknown): () => Seen {
  let seen: Seen = {};
  handler = (req, res, body) => {
    seen = {
      method: req.method,
      url: req.url,
      body,
      idempotencyKey: req.headers["idempotency-key"] as string | undefined,
    };
    json(res, status, payload);
  };
  return () => seen;
}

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

test("pool.get GETs /pool and returns the state and the pool", async () => {
  const seen = reply(200, { state: "active", pool: POOL });
  const result = await client().pool.get("space_1");
  assert.equal(seen().method, "GET");
  assert.equal(seen().url, "/api/v1/spaces/space_1/pool");
  assert.equal(result.state, "active");
  assert.equal(result.pool?.vcpu, 4);
});

test("pool.get returns a null pool for a space that has none", async () => {
  reply(200, { state: "no_pool", pool: null });
  const result = await client().pool.get("space_1");
  assert.equal(result.state, "no_pool");
  assert.equal(result.pool, null);
});

test("pool.set PUTs the size with an Idempotency-Key and returns the result", async () => {
  const seen = reply(200, { status: "purchased", chargedUsd: 26, pool: POOL });
  const result = await client().pool.set(
    "space_1",
    { vcpu: 4, diskGb: 80, requestId: "req-12345678" },
    { idempotencyKey: "idem-1" },
  );
  assert.equal(seen().method, "PUT");
  assert.equal(seen().url, "/api/v1/spaces/space_1/pool");
  assert.equal(seen().idempotencyKey, "idem-1");
  assert.deepEqual(JSON.parse(seen().body ?? ""), {
    vcpu: 4,
    diskGb: 80,
    requestId: "req-12345678",
  });
  assert.equal(result.status, "purchased");
});

test("pool.set with 0 and 0 cancels the pool and returns a scheduled result", async () => {
  const seen = reply(200, {
    status: "scheduled",
    kind: "cancel",
    effectiveAt: "2027-01-01T00:00:00.000Z",
    pool: POOL,
  });
  const result = await client().pool.set("space_1", { vcpu: 0, diskGb: 0 });
  assert.deepEqual(JSON.parse(seen().body ?? ""), { vcpu: 0, diskGb: 0 });
  assert.equal(result.kind, "cancel");
});

test("pool.set throws a BillingRefusedError for a 409 no_plan and keeps the flat fields", async () => {
  reply(409, { error: "The space has no paid plan.", code: "no_plan" });
  await assert.rejects(
    () => client().pool.set("space_1", { vcpu: 2, diskGb: 40 }),
    (err: unknown) => {
      assert.ok(err instanceof BillingRefusedError);
      assert.ok(err instanceof KrovaError);
      assert.equal(err.name, "BillingRefusedError");
      assert.equal(err.status, 409);
      assert.equal(err.code, "no_plan");
      assert.equal(err.message, "The space has no paid plan.");
      assert.deepEqual(err.details, {});
      return true;
    },
  );
});

test("pool.set leaves pool_in_use as a plain KrovaError with its fields on body", async () => {
  reply(409, {
    error: "The space uses more than that.",
    code: "pool_in_use",
    over: { vcpu: 1 },
    cubes: ["cube_1"],
  });
  await assert.rejects(
    () => client().pool.set("space_1", { vcpu: 2, diskGb: 40 }),
    (err: unknown) => {
      assert.ok(err instanceof KrovaError);
      assert.ok(!(err instanceof BillingRefusedError));
      assert.equal(err.code, "pool_in_use");
      assert.deepEqual((err.body as Record<string, unknown>).over, { vcpu: 1 });
      return true;
    },
  );
});

test("pool.set carries a 402 and a 422 as KrovaError codes", async () => {
  reply(402, { error: "No saved card.", code: "no_card" });
  await assert.rejects(
    () => client().pool.set("space_1", { vcpu: 2, diskGb: 40 }),
    (err: unknown) => err instanceof KrovaError && err.status === 402 && err.code === "no_card",
  );
  reply(422, { error: "Not a valid size.", code: "invalid_size" });
  await assert.rejects(
    () => client().pool.set("space_1", { vcpu: 1, diskGb: 1 }),
    (err: unknown) => err instanceof KrovaError && err.status === 422 && err.code === "invalid_size",
  );
});

test("pool.menu GETs /pool/menu", async () => {
  const seen = reply(200, {
    bounds: { vcpu: { min: 2, max: 100 }, diskGb: { min: 40, max: 400 } },
    menu: [
      {
        vcpu: 2,
        ramGb: 4,
        diskGb: 40,
        monthlyPriceUsd: 13,
        perCubeMax: { vcpu: 2, ramGb: 4, diskGb: 40 },
      },
    ],
  });
  const result = await client().pool.menu("space_1");
  assert.equal(seen().method, "GET");
  assert.equal(seen().url, "/api/v1/spaces/space_1/pool/menu");
  assert.equal(result.menu[0]?.monthlyPriceUsd, 13);
  assert.equal(result.bounds.vcpu.max, 100);
});

test("pool.preview POSTs the size to /pool/preview", async () => {
  const seen = reply(200, {
    kind: "increase",
    target: { vcpu: 4, ramGb: 8, diskGb: 80, monthlyPriceUsd: 26 },
    effective: { vcpu: 4, ramGb: 8, diskGb: 80 },
    pendingChange: null,
    chargeNowUsd: 13,
    fullDifferenceUsd: 13,
    nextRenewalUsd: 26,
    daysLeft: 15,
    periodEnd: "2027-01-01T00:00:00.000Z",
  });
  const result = await client().pool.preview("space_1", { vcpu: 4, diskGb: 80 });
  assert.equal(seen().method, "POST");
  assert.equal(seen().url, "/api/v1/spaces/space_1/pool/preview");
  assert.deepEqual(JSON.parse(seen().body ?? ""), { vcpu: 4, diskGb: 80 });
  assert.equal(result.kind, "increase");
  assert.equal(result.chargeNowUsd, 13);
});

test("pool.usage GETs /pool/usage", async () => {
  const seen = reply(200, {
    aliveCubes: 2,
    backupDiskGb: 0,
    diskGb: { used: 40, total: 80 },
    perCubeMax: { vcpu: 4, ramGb: 8, diskGb: 60 },
  });
  const result = await client().pool.usage("space_1");
  assert.equal(seen().url, "/api/v1/spaces/space_1/pool/usage");
  assert.equal(result.aliveCubes, 2);
  assert.equal(result.diskGb.total, 80);
});

test("a pool route 404 pool_not_available before launch is a plain KrovaError", async () => {
  reply(404, { error: "Pools are not available yet.", code: "pool_not_available" });
  await assert.rejects(
    () => client().pool.get("space_1"),
    (err: unknown) =>
      err instanceof KrovaError && err.status === 404 && err.code === "pool_not_available",
  );
});

test("a key limited to one Cube gets a CubeScopedKeyError on the pool routes", async () => {
  reply(403, { error: "This API key is limited to one Cube.", code: "forbidden_cube_scoped_key" });
  await assert.rejects(
    () => client().pool.get("space_1"),
    (err: unknown) => {
      assert.ok(err instanceof CubeScopedKeyError);
      assert.ok(err instanceof KrovaError);
      assert.equal(err.status, 403);
      assert.equal(err.code, "forbidden_cube_scoped_key");
      return true;
    },
  );
});

test("a plain 403 stays a KrovaError and is not a CubeScopedKeyError", async () => {
  reply(403, { error: "Forbidden: missing permission billing.view" });
  await assert.rejects(
    () => client().pool.get("space_1"),
    (err: unknown) => err instanceof KrovaError && !(err instanceof CubeScopedKeyError),
  );
});

test("cubes.cancel POSTs { keepBackup } and returns cancelAt and the Cube", async () => {
  const seen = reply(200, {
    success: true,
    cancelAt: "2027-01-01T00:00:00.000Z",
    keepBackup: true,
    cube: { id: "cube_1", billing: "monthly", cancelAtCycleEnd: true },
  });
  const result = await client().cubes.cancel("space_1", "cube_1", {
    keepBackup: true,
    idempotencyKey: "idem-2",
  });
  assert.equal(seen().method, "POST");
  assert.equal(seen().url, "/api/v1/spaces/space_1/cubes/cube_1/cancel");
  assert.equal(seen().idempotencyKey, "idem-2");
  assert.deepEqual(JSON.parse(seen().body ?? ""), { keepBackup: true });
  assert.equal(result.cancelAt, "2027-01-01T00:00:00.000Z");
  assert.equal(result.keepBackup, true);
});

test("cubes.cancel sends no body when keepBackup is not given", async () => {
  const seen = reply(200, { success: true, cancelAt: "x", keepBackup: false, cube: null });
  await client().cubes.cancel("space_1", "cube_1");
  assert.equal(seen().body, "");
});

test("cubes.cancel surfaces 422 not_monthly and backup_not_available as KrovaError codes", async () => {
  reply(422, { error: "Only a monthly Cube can be canceled.", code: "not_monthly" });
  await assert.rejects(
    () => client().cubes.cancel("space_1", "cube_1"),
    (err: unknown) => err instanceof KrovaError && err.status === 422 && err.code === "not_monthly",
  );
  reply(422, { error: "The plan keeps no backups.", code: "backup_not_available" });
  await assert.rejects(
    () => client().cubes.cancel("space_1", "cube_1", { keepBackup: true }),
    (err: unknown) => err instanceof KrovaError && err.code === "backup_not_available",
  );
});

test("cubes.undoCancel POSTs to /undo-cancel and returns renewsAt", async () => {
  const seen = reply(200, {
    success: true,
    renewsAt: "2027-01-01T00:00:00.000Z",
    cube: { id: "cube_1" },
  });
  const result = await client().cubes.undoCancel("space_1", "cube_1");
  assert.equal(seen().method, "POST");
  assert.equal(seen().url, "/api/v1/spaces/space_1/cubes/cube_1/undo-cancel");
  assert.equal(result.renewsAt, "2027-01-01T00:00:00.000Z");
});

test("cubes.undoCancel throws BillingRefusedError for cycle_ended and cube_in_error", async () => {
  for (const code of ["cycle_ended", "cube_in_error"] as const) {
    reply(409, { error: `refused ${code}`, code });
    await assert.rejects(
      () => client().cubes.undoCancel("space_1", "cube_1"),
      (err: unknown) => err instanceof BillingRefusedError && err.code === code,
    );
  }
  reply(409, { error: "Not set to cancel.", code: "not_cancelled" });
  await assert.rejects(
    () => client().cubes.undoCancel("space_1", "cube_1"),
    (err: unknown) =>
      err instanceof KrovaError && !(err instanceof BillingRefusedError) && err.code === "not_cancelled",
  );
});

test("cubes.promote POSTs to /promote and returns the cycle", async () => {
  const seen = reply(200, {
    billing: "monthly",
    cubeId: "cube_1",
    cycleStartedAt: "2026-12-19T00:00:00.000Z",
    cycleEndsAt: "2027-01-19T00:00:00.000Z",
    monthlyPriceUsd: "12.0000",
  });
  const result = await client().cubes.promote("space_1", "cube_1", { idempotencyKey: "idem-3" });
  assert.equal(seen().method, "POST");
  assert.equal(seen().url, "/api/v1/spaces/space_1/cubes/cube_1/promote");
  assert.equal(seen().idempotencyKey, "idem-3");
  assert.equal(result.billing, "monthly");
  assert.equal(result.monthlyPriceUsd, "12.0000");
});

test("cubes.promote throws BillingRefusedError with details for insufficient_funds", async () => {
  reply(409, {
    error: "The first charge was refused.",
    code: "insufficient_funds",
    priceUsd: 12,
    shortfallUsd: 4.5,
  });
  await assert.rejects(
    () => client().cubes.promote("space_1", "cube_1"),
    (err: unknown) => {
      assert.ok(err instanceof BillingRefusedError);
      assert.equal(err.code, "insufficient_funds");
      assert.deepEqual(err.details, { priceUsd: 12, shortfallUsd: 4.5 });
      return true;
    },
  );
});

test("cubes.demote POSTs to /demote and cubes.undoDemote DELETEs it", async () => {
  let seen = reply(200, { cubeId: "cube_1", demoteAt: "2027-01-01T00:00:00.000Z" });
  const demoted = await client().cubes.demote("space_1", "cube_1");
  assert.equal(seen().method, "POST");
  assert.equal(seen().url, "/api/v1/spaces/space_1/cubes/cube_1/demote");
  assert.equal(demoted.demoteAt, "2027-01-01T00:00:00.000Z");

  seen = reply(200, { cubeId: "cube_1", cleared: false });
  const cleared = await client().cubes.undoDemote("space_1", "cube_1", { idempotencyKey: "idem-4" });
  assert.equal(seen().method, "DELETE");
  assert.equal(seen().url, "/api/v1/spaces/space_1/cubes/cube_1/demote");
  assert.equal(seen().idempotencyKey, "idem-4");
  assert.equal(cleared.cleared, false);
});

test("cubes.demote throws BillingRefusedError for cancel_pending and pool_full", async () => {
  reply(409, { error: "A cancel is pending.", code: "cancel_pending" });
  await assert.rejects(
    () => client().cubes.demote("space_1", "cube_1"),
    (err: unknown) => err instanceof BillingRefusedError && err.code === "cancel_pending",
  );
  reply(409, {
    error: "No room.",
    code: "pool_full",
    resource: "vcpu",
    upsell: { addVcpus: 1, monthlyCents: 700 },
  });
  await assert.rejects(
    () => client().cubes.demote("space_1", "cube_1"),
    (err: unknown) =>
      err instanceof BillingRefusedError &&
      err.code === "pool_full" &&
      err.details.resource === "vcpu" &&
      (err.details.upsell as { addVcpus: number }).addVcpus === 1,
  );
});

test("cubes.convert and cubes.migrate POST to their own routes", async () => {
  let seen = reply(200, { billing: "pool", cubeId: "cube_1" });
  const converted = await client().cubes.convert("space_1", "cube_1");
  assert.equal(seen().method, "POST");
  assert.equal(seen().url, "/api/v1/spaces/space_1/cubes/cube_1/convert");
  assert.equal(converted.billing, "pool");

  seen = reply(200, {
    billing: "monthly",
    cubeId: "cube_1",
    cycleStartedAt: "a",
    cycleEndsAt: "b",
    monthlyPriceUsd: "21.0000",
  });
  const migrated = await client().cubes.migrate("space_1", "cube_1");
  assert.equal(seen().url, "/api/v1/spaces/space_1/cubes/cube_1/migrate");
  assert.equal(migrated.billing, "monthly");
});

test("cubes.convert surfaces the conversion codes as plain KrovaError codes", async () => {
  reply(409, { error: "Auto delete is set.", code: "auto_delete_set" });
  await assert.rejects(
    () => client().cubes.convert("space_1", "cube_1"),
    (err: unknown) =>
      err instanceof KrovaError && !(err instanceof BillingRefusedError) && err.code === "auto_delete_set",
  );
});

test("conversion routes refuse a scoped key with a CubeScopedKeyError", async () => {
  reply(403, { error: "This API key is limited to one Cube.", code: "forbidden_cube_scoped_key" });
  await assert.rejects(
    () => client().cubes.migrate("space_1", "cube_1"),
    (err: unknown) => err instanceof CubeScopedKeyError,
  );
});

test("cubes.create passes billing through and throws BillingRefusedError for pool_full", async () => {
  const seen = reply(409, {
    error: "The pool has no room for this Cube.",
    code: "pool_full",
    resource: "ram",
    short: { vcpus: 1, ramGb: 2, diskGb: 0 },
  });
  await assert.rejects(
    () =>
      client().cubes.create("space_1", {
        name: "web",
        image: "ubuntu-24.04",
        resources: { vcpu: 2, ramGb: 4, diskGb: 40 },
        sshPublicKey: "ssh-ed25519 AAAA",
        billing: "pool",
      }),
    (err: unknown) => {
      assert.ok(err instanceof BillingRefusedError);
      assert.equal(err.code, "pool_full");
      assert.equal(err.details.resource, "ram");
      return true;
    },
  );
  assert.equal(JSON.parse(seen().body ?? "").billing, "pool");
});

test("cubes.create with billing monthly and a size that is not a class keeps invalid_cube_size and its classes", async () => {
  reply(422, {
    error: "A monthly Cube comes in five sizes.",
    code: "invalid_cube_size",
    classes: [{ vcpu: 1, ramGb: 1, diskGb: 20, monthlyPriceUsd: 3 }],
  });
  await assert.rejects(
    () =>
      client().cubes.create("space_1", {
        name: "web",
        image: "ubuntu-24.04",
        resources: { vcpu: 3, ramGb: 3, diskGb: 30 },
        sshPublicKey: "ssh-ed25519 AAAA",
        billing: "monthly",
      }),
    (err: unknown) => {
      assert.ok(err instanceof KrovaError);
      assert.equal(err.status, 422);
      assert.equal(err.code, "invalid_cube_size");
      assert.ok(Array.isArray((err.body as Record<string, unknown>).classes));
      return true;
    },
  );
});

test("every billing refusal code is recognized and a 409 with it is a BillingRefusedError", async () => {
  assert.deepEqual([...BILLING_REFUSAL_CODES].sort(), [
    "cancel_pending",
    "capacity_full",
    "cube_in_error",
    "cycle_ended",
    "insufficient_funds",
    "no_plan",
    "no_pool",
    "period_ended",
    "pool_full",
    "stopped_limit",
  ]);
  for (const code of BILLING_REFUSAL_CODES) {
    assert.equal(isBillingRefusalCode(code), true);
    reply(409, { error: `refused: ${code}`, code, extra: 1 });
    await assert.rejects(
      () => client().cubes.wake("space_1", "cube_1"),
      (err: unknown) => {
        assert.ok(err instanceof BillingRefusedError, code);
        assert.equal(err.code, code);
        assert.deepEqual(err.details, { extra: 1 });
        return true;
      },
    );
  }
  assert.equal(isBillingRefusalCode("pool_in_use"), false);
  assert.equal(isBillingRefusalCode(undefined), false);
});

test("a billing code on a status other than 409 is not a BillingRefusedError", async () => {
  reply(400, { error: "bad", code: "no_plan" });
  await assert.rejects(
    () => client().cubes.wake("space_1", "cube_1"),
    (err: unknown) => err instanceof KrovaError && !(err instanceof BillingRefusedError),
  );
});

test("an X-Error-Code header wins over the body code when classifying a 409", async () => {
  handler = (_req, res) => {
    res.writeHead(409, { "content-type": "application/json", "x-error-code": "no_pool" });
    res.end(JSON.stringify({ error: "No pool.", code: "something_else" }));
  };
  await assert.rejects(
    () => client().cubes.wake("space_1", "cube_1"),
    (err: unknown) => err instanceof BillingRefusedError && err.code === "no_pool",
  );
});

test("delete of a monthly Cube is a plain 409 KrovaError with monthly_cube_no_delete and cycleEndsAt", async () => {
  reply(409, {
    error: "A monthly Cube is canceled, not deleted.",
    code: "monthly_cube_no_delete",
    cycleEndsAt: "2027-01-01T00:00:00.000Z",
  });
  await assert.rejects(
    () => client().cubes.delete("space_1", "cube_1"),
    (err: unknown) => {
      assert.ok(err instanceof KrovaError);
      assert.equal(err.code, "monthly_cube_no_delete");
      assert.equal(
        (err.body as Record<string, unknown>).cycleEndsAt,
        "2027-01-01T00:00:00.000Z",
      );
      return true;
    },
  );
});

test("getSpace reads a null tier, a null plan and a pool", async () => {
  reply(200, {
    id: "space_1",
    name: "main",
    tier: null,
    plan: null,
    pool: POOL,
    createdAt: "2026-01-01T00:00:00.000Z",
    apiKey: null,
  });
  const space = await client().getSpace();
  assert.equal(space.tier, null);
  assert.equal(space.pool?.diskGb, 80);
  space.tier satisfies string | null;
});

test("catalog.pricing reads the pool and the Cube sizes", async () => {
  reply(200, {
    currency: "USD",
    rates: { vcpuPerHour: 0, ramGbPerHour: 0, diskGbPerHour: 0 },
    tiers: [],
    plans: [],
    pool: null,
    cubeSizes: [{ vcpu: 1, ramGb: 1, diskGb: 20, monthlyPriceUsd: 3 }],
    note: "n",
  });
  const pricing = await client().catalog.pricing();
  assert.equal(pricing.pool, null);
  assert.equal(pricing.cubeSizes[0]?.monthlyPriceUsd, 3);
});
