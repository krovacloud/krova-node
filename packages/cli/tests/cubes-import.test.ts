import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { after, before, test } from "node:test";

import { cubesCommand } from "../src/commands/cubes.js";
import { importsCommand } from "../src/commands/imports.js";
import { readCubeManifest, uploadParts, waitForImport } from "../src/lib/cube-archive.js";
import { manifestEntry, manifestFor, tarHeader, writeCubeFile } from "./helpers/cube-file.js";
import { cube, json, type MockApi, runCli, startCli, startMockApi } from "./helpers/mock-api.js";

const CHUNK = 1024 * 1024;
const SIZE = 2.5 * CHUNK;

// ── The .cube format: a plain tar whose first entry is manifest.json ────────

test("readCubeManifest reads the config out of the first tar entry", () => {
  const file = writeCubeFile(SIZE);
  const manifest = readCubeManifest(file);
  assert.equal(manifest.config.vcpus, 2);
  assert.equal(manifest.config.ramMb, 2048);
  assert.equal(manifest.config.diskLimitGb, 20);
  assert.equal(manifest.config.imageId, "ubuntu-24.04");
  assert.equal(manifest.source.cubeName, "web-backup");
});

test("readCubeManifest refuses a file that is not a .cube, saying why", () => {
  const dir = join(writeCubeFile(10), "..");
  const write = (name: string, bytes: Buffer) => {
    const path = join(dir, name);
    writeFileSync(path, bytes);
    return path;
  };
  assert.throws(() => readCubeManifest(write("tiny", Buffer.alloc(100))), /too small to be a \.cube archive/);
  assert.throws(() => readCubeManifest(write("zeros", Buffer.alloc(2048))), /first entry to be "manifest\.json"/);
  assert.throws(
    () => readCubeManifest(write("other", Buffer.concat([manifestEntry({}, "rootfs.ext4.zst"), Buffer.alloc(2048)]))),
    /first entry to be "manifest\.json", got "rootfs\.ext4\.zst"/,
  );
  const noMagic = manifestEntry(manifestFor());
  noMagic.fill(0, 257, 263);
  assert.throws(() => readCubeManifest(write("nomagic", noMagic)), /not a USTAR tar archive/);
  assert.throws(
    () => readCubeManifest(write("badjson", Buffer.concat([manifestEntry("{nope"), Buffer.alloc(1024)]))),
    /manifest\.json is not valid JSON/,
  );
  assert.throws(
    () => readCubeManifest(write("nocfg", Buffer.concat([manifestEntry({ format: "krova-cube-v1" }), Buffer.alloc(1024)]))),
    /missing one or more required fields/,
  );
  assert.throws(
    () => readCubeManifest(write("v2", Buffer.concat([manifestEntry(manifestFor({ format: "krova-cube-v2" })), Buffer.alloc(1024)]))),
    /unsupported \.cube format "krova-cube-v2"/,
  );
  assert.throws(() => readCubeManifest(join(dir, "does-not-exist.cube")), /cannot read/);
});

// ── waitForImport ───────────────────────────────────────────────────────────

test("waitForImport polls until the import is complete", async () => {
  const seen = ["provisioning", "provisioning", "complete"];
  const result = await waitForImport({
    get: async () => ({ id: "imp_1", status: seen.shift() ?? "complete", cubeId: "cube_1", error: null }),
    timeoutS: 60,
    sleep: async () => {},
  });
  assert.equal(result.status, "complete");
  assert.deepEqual(seen, []);
});

test("waitForImport fails with the import's own error when it failed or expired", async () => {
  await assert.rejects(
    () =>
      waitForImport({
        get: async () => ({ id: "imp_1", status: "failed", cubeId: null, error: "rootfs checksum mismatch" }),
        timeoutS: 60,
        sleep: async () => {},
      }),
    /import imp_1 failed: rootfs checksum mismatch/,
  );
  await assert.rejects(
    () =>
      waitForImport({
        get: async () => ({ id: "imp_1", status: "expired", cubeId: null, error: null }),
        timeoutS: 60,
        sleep: async () => {},
      }),
    /import imp_1 expired/,
  );
});

test("waitForImport gives up after the timeout and names the last status", async () => {
  let t = 0;
  await assert.rejects(
    () =>
      waitForImport({
        get: async () => ({ id: "imp_1", status: "provisioning", cubeId: "cube_1", error: null }),
        timeoutS: 10,
        sleep: async (ms) => {
          t += ms;
        },
        now: () => t,
      }),
    /timed out after 10s waiting for import imp_1 \(last status: provisioning\)/,
  );
});

// ── uploadParts ─────────────────────────────────────────────────────────────

const twoParts = [
  { partNumber: 1, url: "https://storage.example/1" },
  { partNumber: 2, url: "https://storage.example/2" },
];

test("uploadParts retries a part the storage answered 5xx, then succeeds", async () => {
  const file = writeCubeFile(SIZE);
  const attempts = new Map<string, number>();
  const fetchImpl = (async (url: string) => {
    const n = (attempts.get(url) ?? 0) + 1;
    attempts.set(url, n);
    return n < 3 && url.endsWith("/1") ? new Response("", { status: 503 }) : new Response("", { status: 200, headers: { etag: `"e${url.slice(-1)}"` } });
  }) as unknown as typeof fetch;
  const parts = await uploadParts({ file, fileSize: 2 * CHUNK, parts: twoParts, chunkSizeBytes: CHUNK, fetchImpl, sleep: async () => {} });
  assert.deepEqual(parts, [
    { partNumber: 1, etag: "e1" },
    { partNumber: 2, etag: "e2" },
  ]);
  assert.equal(attempts.get("https://storage.example/1"), 3);
});

test("uploadParts does not retry a 403 (an expired URL) and stops at the first failed part", async () => {
  const file = writeCubeFile(SIZE);
  let calls = 0;
  const fetchImpl = (async () => {
    calls += 1;
    return new Response("", { status: 403 });
  }) as unknown as typeof fetch;
  await assert.rejects(
    () => uploadParts({ file, fileSize: 2 * CHUNK, parts: twoParts, chunkSizeBytes: CHUNK, parallelism: 1, fetchImpl, sleep: async () => {} }),
    /part 1 failed: HTTP 403/,
  );
  assert.equal(calls, 1);
});

test("uploadParts gives up after three tries on a part that keeps failing", async () => {
  const file = writeCubeFile(SIZE);
  let calls = 0;
  const fetchImpl = (async () => {
    calls += 1;
    throw new TypeError("fetch failed");
  }) as unknown as typeof fetch;
  await assert.rejects(
    () => uploadParts({ file, fileSize: CHUNK, parts: [twoParts[0] as (typeof twoParts)[number]], chunkSizeBytes: CHUNK, fetchImpl, sleep: async () => {} }),
    /part 1 failed: fetch failed/,
  );
  assert.equal(calls, 3);
});

// ── Flag surface ────────────────────────────────────────────────────────────

test("cubes import and imports get/cancel exist, with the flags the parity manifest names", () => {
  const imp = cubesCommand().commands.find((c) => c.name() === "import");
  assert.ok(imp, "cubes must expose `import`");
  assert.equal(imp.registeredArguments.length, 1, "<file>");
  const longs = new Set(imp.options.map((o) => o.long));
  for (const flag of ["--name", "--ssh-key", "--keep-ssh-keys", "--region", "--vcpu", "--ram", "--disk", "--image", "--user-data", "--wait", "--wait-timeout"]) {
    assert.ok(longs.has(flag), `cubes import is missing ${flag}`);
  }
  const names = importsCommand().commands.map((c) => c.name()).sort();
  assert.deepEqual(names, ["cancel", "get"]);
});

// ── End to end against a mock API ───────────────────────────────────────────

let api: MockApi;
let origin: string;
let calls: { method?: string; url?: string; body: unknown }[];
let uploaded: Map<number, Buffer>;
let importStatuses: string[];
let importError: string | null;
/** The cubeId GET .../imports/{id} reports, and the HTTP status it answers with (any non-200 has no import in it). */
let importCubeId: string | null;
let importGetHttp: number;
let failPart: number | undefined;
let omitEtag: boolean;
/** What POST .../complete answers with, one status per call (the last one repeats), and what DELETE .../imports/{id} answers with. */
let completeStatuses: number[];
let cancelStatus: number;
/** A Retry-After header sent with every non-200 answer from complete. */
let completeRetryAfter: string | undefined;
/** How long DELETE .../imports/{id} takes to answer. */
let cancelDelayMs: number;
/** When set, a PUT of a part is held open (never answered) and this is called once the first one arrives. */
let holdParts: (() => void) | undefined;
/** When set, the PUT of this part number is held open until the callback's `release` is called. */
let holdPart: { partNumber: number; onHeld: (release: () => void) => void } | undefined;

before(async () => {
  api = await startMockApi();
  origin = api.baseUrl.replace(/\/api\/v1$/, "");
  api.on((req, res, body, raw) => {
    const url = new URL(req.url ?? "", "http://x");
    const path = url.pathname;
    const record = () => calls.push({ method: req.method, url: path, body: body && req.method !== "PUT" ? JSON.parse(body) : undefined });

    const part = /^\/upload\/(\d+)$/.exec(path);
    if (req.method === "PUT" && part) {
      const n = Number(part[1]);
      calls.push({ method: "PUT", url: path, body: undefined });
      // The presigned URL carries its own signature; the API key must never be sent to the storage host.
      if (req.headers["x-api-key"] || req.headers.authorization) return json(res, 400, { error: "credentials sent to storage" });
      if (holdParts) return holdParts();
      if (holdPart?.partNumber === n) {
        return holdPart.onHeld(() => {
          uploaded.set(n, raw);
          res.writeHead(200, { etag: `"etag-${n}"` });
          res.end();
        });
      }
      if (failPart === n) return json(res, 500, { error: "storage down" });
      uploaded.set(n, raw);
      res.writeHead(200, omitEtag ? {} : { etag: `"etag-${n}"` });
      return res.end();
    }

    record();
    if (req.method === "GET" && path === "/api/v1/images") {
      // What the complete handler accepts as `config.imageId`: the catalog's image ids.
      return json(res, 200, { images: ["ubuntu-24.04", "debian-12"].map((id) => ({ id, name: id, version: "x", description: "x", defaultUser: "ubuntu" })) });
    }
    if (req.method === "POST" && path === "/api/v1/spaces/space_1/cubes/imports") {
      const { fileSizeBytes } = JSON.parse(body) as { fileSizeBytes: number };
      const parts = Array.from({ length: Math.ceil(fileSizeBytes / CHUNK) }, (_, i) => ({
        partNumber: i + 1,
        url: `${origin}/upload/${i + 1}`,
      }));
      return json(res, 201, { importId: "imp_1", uploadId: "up_1", key: "k", chunkSizeBytes: CHUNK, parts, expiresAt: "2026-12-04T13:00:00.000Z" });
    }
    if (req.method === "POST" && path === "/api/v1/spaces/space_1/cubes/imports/imp_1/complete") {
      const status = completeStatuses.length > 1 ? (completeStatuses.shift() as number) : (completeStatuses[0] ?? 200);
      // 0 stands for a dropped connection: the request arrived and no answer ever comes back.
      if (status === 0) return void req.socket.destroy();
      if (status !== 200) {
        res.writeHead(status, { "content-type": "application/json", ...(completeRetryAfter ? { "retry-after": completeRetryAfter } : {}) });
        return res.end(JSON.stringify({ error: status === 400 ? "config.imageId must be one of: ubuntu-24.04" : `complete says ${status}` }));
      }
      return json(res, 200, { importId: "imp_1", cubeId: "cube_new", status: "provisioning" });
    }
    if (req.method === "GET" && path === "/api/v1/spaces/space_1/cubes/imports/imp_1") {
      if (importGetHttp !== 200) return json(res, importGetHttp, { error: `get says ${importGetHttp}` });
      const status = importStatuses.length > 1 ? (importStatuses.shift() as string) : (importStatuses[0] ?? "complete");
      return json(res, 200, {
        import: { id: "imp_1", name: "web-backup", status, cubeId: importCubeId, error: importError, createdAt: "2026-12-04T12:00:00.000Z", updatedAt: "2026-12-04T12:00:01.000Z", completedAt: null },
      });
    }
    if (req.method === "DELETE" && path === "/api/v1/spaces/space_1/cubes/imports/imp_1") {
      const answer = () =>
        cancelStatus === 200 ? json(res, 200, { success: true }) : json(res, cancelStatus, { error: "Cannot cancel import in status 'finalizing'" });
      return cancelDelayMs > 0 ? void setTimeout(answer, cancelDelayMs) : answer();
    }
    if (req.method === "GET" && path === "/api/v1/spaces/space_1/cubes/cube_new") {
      return json(res, 200, { cube: cube("cube_new", "web-backup", { state: "running" }) });
    }
    json(res, 404, { error: `unexpected ${req.method} ${path}` });
  });
});

after(() => api.close());

const reset = () => {
  calls = [];
  uploaded = new Map();
  importStatuses = ["complete"];
  importError = null;
  importCubeId = "cube_new";
  importGetHttp = 200;
  failPart = undefined;
  omitEtag = false;
  completeStatuses = [200];
  completeRetryAfter = undefined;
  cancelStatus = 200;
  cancelDelayMs = 0;
  holdParts = undefined;
  holdPart = undefined;
};

const KEY = "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAItest user@host";
const body = (method: string, suffix: string) =>
  calls.find((c) => c.method === method && c.url === `/api/v1/spaces/space_1/cubes/imports${suffix}`)?.body as Record<string, unknown> | undefined;
const requested = () => calls.map((c) => `${c.method} ${c.url}`);

test("`cubes import` starts the import, uploads every part, completes it, and prints the Cube", async () => {
  reset();
  const file = writeCubeFile(SIZE);
  const run = await runCli(api.baseUrl, ["cubes", "import", file, "--ssh-key", KEY, "--json"]);
  assert.equal(run.code, 0, run.stderr);

  // Initiate: the name comes from the archive, the size from the file, and an
  // override is sent only when it differs from what the archive says.
  assert.deepEqual(body("POST", ""), {
    name: "web-backup",
    fileSizeBytes: SIZE,
    sshKeyMode: "replace",
    sshPublicKey: KEY,
    expectedConfig: { vcpus: 2, ramMb: 2048, diskLimitGb: 20 },
  });

  // Upload: three parts, each the right slice of the file.
  const bytes = readFileSync(file);
  assert.deepEqual([...uploaded.keys()].sort(), [1, 2, 3]);
  for (const [n, part] of uploaded) {
    assert.ok(part.equals(bytes.subarray((n - 1) * CHUNK, Math.min(n * CHUNK, bytes.length))), `part ${n} is the wrong slice`);
  }

  // Complete: the ETags with their quotes removed, in part order, and the config from the archive.
  assert.deepEqual(body("POST", "/imp_1/complete"), {
    parts: [
      { partNumber: 1, etag: "etag-1" },
      { partNumber: 2, etag: "etag-2" },
      { partNumber: 3, etag: "etag-3" },
    ],
    config: { vcpus: 2, ramMb: 2048, diskLimitGb: 20, imageId: "ubuntu-24.04", userData: null },
  });

  const out = JSON.parse(run.stdout);
  assert.equal(out.importId, "imp_1");
  assert.equal(out.cubeId, "cube_new");
  assert.equal(out.status, "provisioning");
});

test("`cubes import` without --wait says the Cube is provisioning and how to follow it", async () => {
  reset();
  const run = await runCli(api.baseUrl, ["cubes", "import", writeCubeFile(SIZE), "--ssh-key", KEY]);
  assert.equal(run.code, 0, run.stderr);
  assert.match(run.stdout, /Import imp_1 started: cube cube_new is provisioning/);
  assert.match(run.stdout, /krova imports get imp_1/);
  assert.ok(!requested().includes("GET /api/v1/spaces/space_1/cubes/imports/imp_1"), "no polling without --wait");
});

test("`cubes import` overrides: --name, --vcpu, --ram, --disk, --region, --image and --user-data", async () => {
  reset();
  const run = await runCli(api.baseUrl, [
    "cubes", "import", writeCubeFile(SIZE), "--ssh-key", KEY, "--name", "restored", "--vcpu", "4", "--ram", "8", "--disk", "40",
    "--region", "eu-west", "--image", "debian-12", "--user-data", "echo hi", "--json",
  ]);
  assert.equal(run.code, 0, run.stderr);
  assert.deepEqual(body("POST", ""), {
    name: "restored",
    fileSizeBytes: SIZE,
    sshKeyMode: "replace",
    sshPublicKey: KEY,
    region: "eu-west",
    vcpusOverride: 4,
    ramMbOverride: 8192,
    diskGbOverride: 40,
    userData: "echo hi",
    expectedConfig: { vcpus: 2, ramMb: 2048, diskLimitGb: 20 },
  });
  assert.deepEqual(body("POST", "/imp_1/complete")?.config, {
    vcpus: 4,
    ramMb: 8192,
    diskLimitGb: 40,
    imageId: "debian-12",
    userData: "echo hi",
  });
});

test("`cubes import --keep-ssh-keys` sends sshKeyMode keep and no key", async () => {
  reset();
  const run = await runCli(api.baseUrl, ["cubes", "import", writeCubeFile(SIZE), "--keep-ssh-keys", "--json"]);
  assert.equal(run.code, 0, run.stderr);
  const initiate = body("POST", "") ?? {};
  assert.equal(initiate.sshKeyMode, "keep");
  assert.equal("sshPublicKey" in initiate, false);
});

test("`cubes import` refuses bad input before any request", async () => {
  reset();
  const file = writeCubeFile(SIZE);
  const cases: [string[], RegExp][] = [
    [[file], /pass --ssh-key <public key>, or --keep-ssh-keys/],
    [[file, "--ssh-key", KEY, "--keep-ssh-keys"], /--ssh-key and --keep-ssh-keys cannot be used together/],
    [[file, "--ssh-key", KEY, "--disk", "10"], /--disk cannot be smaller than the archive's disk size \(20 GB\)/],
    [[file, "--ssh-key", KEY, "--vcpu", "1.5"], /--vcpu must be a positive whole number/],
    [[file, "--ssh-key", KEY, "--name", "   "], /1 to 64 printable characters/],
    [[file, "--ssh-key", KEY, "--wait-timeout", "0"], /--wait-timeout must be a whole number of seconds/],
    [[join(file, "..", "missing.cube"), "--ssh-key", KEY], /cannot read/],
    [[writeCubeFile(SIZE, manifestFor({ source: { platform: "krova-cloud", cubeId: "c", cubeName: "n".repeat(100), spaceId: "s" } })), "--ssh-key", KEY], /pass --name/],
  ];
  for (const [args, message] of cases) {
    const run = await runCli(api.baseUrl, ["cubes", "import", ...args]);
    assert.equal(run.code, 1, args.join(" "));
    assert.match(run.stderr, message);
  }
  assert.deepEqual(calls, []);
});

test("`cubes import` cancels the import and exits 1 when a part cannot be uploaded", async () => {
  reset();
  failPart = 2;
  const run = await runCli(api.baseUrl, ["cubes", "import", writeCubeFile(SIZE), "--ssh-key", KEY]);
  assert.equal(run.code, 1);
  assert.match(run.stderr, /part 2 failed: HTTP 500/);
  assert.ok(requested().includes("DELETE /api/v1/spaces/space_1/cubes/imports/imp_1"), "the import is canceled so no upload is left behind");
  assert.ok(!requested().some((r) => r.endsWith("/complete")), "an incomplete upload is never completed");
});

test("`cubes import` cancels the import when the storage answers without an ETag", async () => {
  reset();
  omitEtag = true;
  const run = await runCli(api.baseUrl, ["cubes", "import", writeCubeFile(SIZE), "--ssh-key", KEY]);
  assert.equal(run.code, 1);
  assert.match(run.stderr, /part \d returned no ETag header/);
  assert.ok(requested().includes("DELETE /api/v1/spaces/space_1/cubes/imports/imp_1"));
});

test("`cubes import --wait` waits for the import and then for the Cube to run", async () => {
  reset();
  importStatuses = ["complete"];
  const run = await runCli(api.baseUrl, ["cubes", "import", writeCubeFile(SIZE), "--ssh-key", KEY, "--wait"]);
  assert.equal(run.code, 0, run.stderr);
  assert.match(run.stdout, /Cube cube_new is running \(imported as web-backup\)/);
  assert.ok(requested().includes("GET /api/v1/spaces/space_1/cubes/imports/imp_1"));
  assert.ok(requested().includes("GET /api/v1/spaces/space_1/cubes/cube_new"));
});

test("`cubes import --wait` exits 1 with the import's error when provisioning fails", async () => {
  reset();
  importStatuses = ["failed"];
  importError = "rootfs checksum mismatch";
  const run = await runCli(api.baseUrl, ["cubes", "import", writeCubeFile(SIZE), "--ssh-key", KEY, "--wait"]);
  assert.equal(run.code, 1);
  assert.match(run.stderr, /import imp_1 failed: rootfs checksum mismatch/);
});

test("`krova imports get` shows the import, and --json prints it", async () => {
  reset();
  importStatuses = ["provisioning"];
  const table = await runCli(api.baseUrl, ["imports", "get", "imp_1"]);
  assert.equal(table.code, 0, table.stderr);
  assert.match(table.stdout, /Status\s+provisioning/);
  assert.match(table.stdout, /Cube\s+cube_new/);
  const asJson = await runCli(api.baseUrl, ["imports", "get", "imp_1", "--json"]);
  assert.equal(JSON.parse(asJson.stdout).status, "provisioning");
});

test("`krova imports cancel` cancels an upload", async () => {
  reset();
  const run = await runCli(api.baseUrl, ["imports", "cancel", "imp_1"]);
  assert.equal(run.code, 0, run.stderr);
  assert.match(run.stdout, /Canceled import imp_1/);
  assert.deepEqual(requested(), ["DELETE /api/v1/spaces/space_1/cubes/imports/imp_1"]);
  const asJson = await runCli(api.baseUrl, ["imports", "cancel", "imp_1", "--json"]);
  assert.deepEqual(JSON.parse(asJson.stdout), { id: "imp_1", result: "canceled" });
  const help = importsCommand().commands.find((c) => c.name() === "cancel")?.description() ?? "";
  assert.doesNotMatch(help, /cancelled/i);
});

// ── Refused before the upload: what `complete` would reject ─────────────────

const uploadStarted = () => requested().some((r) => r === "POST /api/v1/spaces/space_1/cubes/imports" || r.startsWith("PUT "));

test("`cubes import` warns about an image the catalog does not list, and carries on", async () => {
  reset();
  const file = writeCubeFile(SIZE, manifestFor({ config: { ...manifestFor().config, imageId: "ubuntu-18.04" } }));
  const run = await runCli(api.baseUrl, ["cubes", "import", file, "--ssh-key", KEY, "--json"]);
  assert.equal(run.code, 0, run.stderr);
  assert.match(run.stderr, /warning: image "ubuntu-18\.04" is not in the image list/);
  assert.match(run.stderr, /krova images/);
  assert.equal((body("POST", "/imp_1/complete")?.config as { imageId: string }).imageId, "ubuntu-18.04", "the archive's image is still sent");
});

test("`cubes import --image` with an image the catalog does not list also warns and carries on", async () => {
  reset();
  const run = await runCli(api.baseUrl, ["cubes", "import", writeCubeFile(SIZE), "--ssh-key", KEY, "--image", "custom-os", "--json"]);
  assert.equal(run.code, 0, run.stderr);
  assert.match(run.stderr, /warning: --image "custom-os" is not in the image list/);
  assert.equal((body("POST", "/imp_1/complete")?.config as { imageId: string }).imageId, "custom-os");
});

test("`cubes import` says nothing about the image when the catalog lists it", async () => {
  reset();
  const run = await runCli(api.baseUrl, ["cubes", "import", writeCubeFile(SIZE), "--ssh-key", KEY, "--json"]);
  assert.equal(run.code, 0, run.stderr);
  assert.doesNotMatch(run.stderr, /warning/);
});

test("`cubes import --image` with an offered image gets past the check", async () => {
  reset();
  const file = writeCubeFile(SIZE, manifestFor({ config: { ...manifestFor().config, imageId: "ubuntu-18.04" } }));
  const run = await runCli(api.baseUrl, ["cubes", "import", file, "--ssh-key", KEY, "--image", "debian-12", "--json"]);
  assert.equal(run.code, 0, run.stderr);
  assert.equal((body("POST", "/imp_1/complete")?.config as { imageId: string }).imageId, "debian-12");
});

test("`cubes import` refuses a vCPU, RAM or disk the platform does not accept, from the archive or a flag", async () => {
  reset();
  const config = manifestFor().config;
  const bad = (overrides: Record<string, unknown>) => writeCubeFile(SIZE, manifestFor({ config: { ...config, ...overrides } }));
  const cases: [string[], RegExp][] = [
    [[bad({ vcpus: 64 })], /the archive's vCPU count \(64\) is outside 1 to 32.*--vcpu/],
    [[bad({ ramMb: 1500 })], /the archive's RAM \(1500 MB\) is not a whole number of GB from 1 to 128.*--ram/],
    [[bad({ diskLimitGb: 7 })], /the archive's disk \(7 GB\) is not a multiple of 5 GB from 5 to 64000.*--disk/],
    [[writeCubeFile(SIZE), "--vcpu", "33"], /--vcpu must be from 1 to 32/],
    [[writeCubeFile(SIZE), "--ram", "129"], /--ram must be a whole number of GB from 1 to 128/],
    [[writeCubeFile(SIZE), "--disk", "22"], /--disk must be a multiple of 5 GB from 5 to 64000/],
  ];
  for (const [args, message] of cases) {
    const run = await runCli(api.baseUrl, ["cubes", "import", ...args, "--ssh-key", KEY]);
    assert.equal(run.code, 1, args.join(" "));
    assert.match(run.stderr, message);
  }
  assert.equal(uploadStarted(), false);
});

test("`cubes import` accepts an archive vCPU that a flag then brings into range", async () => {
  reset();
  const file = writeCubeFile(SIZE, manifestFor({ config: { ...manifestFor().config, vcpus: 64 } }));
  const run = await runCli(api.baseUrl, ["cubes", "import", file, "--ssh-key", KEY, "--vcpu", "8", "--json"]);
  assert.equal(run.code, 0, run.stderr);
  assert.equal(body("POST", "")?.vcpusOverride, 8);
});

// ── When complete fails, the import is left alone ───────────────────────────
// A complete refused before the API claims the import (a 400 for the body, size or image, a 403 for verification or
// abuse, a 429 for the mutation rate limit) leaves it `uploading`, and a refusal after the claim already marks it
// failed, so the CLI cannot promise the import stays open and a DELETE would only answer 409 for a failed one.

const completes = () => requested().filter((r) => r.endsWith("/complete")).length;
const cancels = () => requested().filter((r) => r.startsWith("DELETE ")).length;

test("`cubes import` shows complete's refusal and the import id, and sends no cancel", async () => {
  reset();
  completeStatuses = [400];
  const run = await runCli(api.baseUrl, ["cubes", "import", writeCubeFile(SIZE), "--ssh-key", KEY]);
  assert.equal(run.code, 1);
  assert.match(run.stderr, /config\.imageId must be one of/);
  assert.match(run.stderr, /import imp_1/);
  assert.match(run.stderr, /will not run the finish step again/);
  assert.match(run.stderr, /start a new `krova cubes import`/);
  assert.match(run.stderr, /clears an import that is never completed/);
  assert.doesNotMatch(run.stderr, /stays open/, "the server fails the import after the claim, so it cannot be promised open");
  assert.equal(cancels(), 0, "the upload is not canceled by the CLI");
  assert.equal(completes(), 1, "a 400 is not retried");
});

test("`cubes import` retries complete after a 429 and succeeds", async () => {
  reset();
  completeStatuses = [429, 200];
  completeRetryAfter = "0";
  const run = await runCli(api.baseUrl, ["cubes", "import", writeCubeFile(SIZE), "--ssh-key", KEY, "--json"]);
  assert.equal(run.code, 0, run.stderr);
  assert.equal(completes(), 2);
  assert.equal(JSON.parse(run.stdout).cubeId, "cube_new");
  assert.equal(cancels(), 0);
});

test("`cubes import` retries complete after a 500 and succeeds", async () => {
  reset();
  completeStatuses = [500, 200];
  const run = await runCli(api.baseUrl, ["cubes", "import", writeCubeFile(SIZE), "--ssh-key", KEY, "--json"]);
  assert.equal(run.code, 0, run.stderr);
  assert.equal(completes(), 2);
  assert.equal(cancels(), 0);
});

test("`cubes import` gives up after three tries of complete, with the import id, and sends no cancel", async () => {
  reset();
  completeStatuses = [502];
  completeRetryAfter = "0";
  importStatuses = ["failed"];
  importError = "CompleteMultipartUpload failed: boom";
  const run = await runCli(api.baseUrl, ["cubes", "import", writeCubeFile(SIZE), "--ssh-key", KEY]);
  assert.equal(run.code, 1);
  assert.equal(completes(), 3, "three tries in total, not three per layer");
  assert.match(run.stderr, /complete says 502/);
  assert.match(run.stderr, /import imp_1/);
  assert.equal(cancels(), 0);
});

// ── Three 5xx answers, or a dropped connection: the import may have worked ──
// An edge timeout can cut off every try of a finish step that went through, so the CLI reads the import before it
// says anything, the same as for a 409. Starting over is advised only for an import that failed or expired.

test("`cubes import` treats three 502s as success when the import is provisioning", async () => {
  reset();
  completeStatuses = [502];
  completeRetryAfter = "0";
  importStatuses = ["provisioning"];
  const run = await runCli(api.baseUrl, ["cubes", "import", writeCubeFile(SIZE), "--ssh-key", KEY, "--json"]);
  assert.equal(run.code, 0, run.stderr);
  assert.deepEqual(JSON.parse(run.stdout), { importId: "imp_1", cubeId: "cube_new", status: "provisioning" });
  assert.equal(completes(), 3);
  assert.equal(gets(), 1);
  assert.doesNotMatch(run.stderr, /(?<!not )start a new/);
  assert.equal(cancels(), 0);
});

test("`cubes import` reports three 502s without advice to start over when the import is still uploading", async () => {
  reset();
  completeStatuses = [502];
  completeRetryAfter = "0";
  importStatuses = ["uploading"];
  const run = await runCli(api.baseUrl, ["cubes", "import", writeCubeFile(SIZE), "--ssh-key", KEY]);
  assert.equal(run.code, 1);
  assert.equal(completes(), 3);
  assert.match(run.stderr, /complete says 502/);
  assert.match(run.stderr, /Import imp_1 is uploading/);
  assert.match(run.stderr, /krova imports get imp_1/);
  assert.doesNotMatch(run.stderr, /(?<!not )start a new/, "no advice to start a new import");
  assert.equal(cancels(), 0);
});

test("`cubes import` reports three 502s with the server's reason, and advises a new import, when the import failed", async () => {
  reset();
  completeStatuses = [502];
  completeRetryAfter = "0";
  importStatuses = ["expired"];
  importError = "Upload window elapsed";
  const run = await runCli(api.baseUrl, ["cubes", "import", writeCubeFile(SIZE), "--ssh-key", KEY]);
  assert.equal(run.code, 1);
  assert.match(run.stderr, /import imp_1 expired: Upload window elapsed/);
  assert.match(run.stderr, /To import the file, start a new `krova cubes import`/);
});

test("`cubes import` reads the import after a dropped connection, and continues when it is provisioning", async () => {
  reset();
  completeStatuses = [0];
  importStatuses = ["provisioning"];
  const run = await runCli(api.baseUrl, ["cubes", "import", writeCubeFile(SIZE), "--ssh-key", KEY, "--json"]);
  assert.equal(run.code, 0, run.stderr);
  assert.equal(JSON.parse(run.stdout).cubeId, "cube_new");
  assert.equal(completes(), 1, "a dropped connection is not retried");
  assert.equal(gets(), 1);
});

test("`cubes import` reports a dropped connection without advice to start over when the import is finalizing", async () => {
  reset();
  completeStatuses = [0];
  importStatuses = ["finalizing"];
  const run = await runCli(api.baseUrl, ["cubes", "import", writeCubeFile(SIZE), "--ssh-key", KEY]);
  assert.equal(run.code, 1);
  assert.match(run.stderr, /Import imp_1 is finalizing/);
  assert.match(run.stderr, /krova imports get imp_1/);
  assert.doesNotMatch(run.stderr, /(?<!not )start a new/, "no advice to start a new import");
});

test("`cubes import` does not read the import after a 400 from complete", async () => {
  reset();
  completeStatuses = [400];
  const run = await runCli(api.baseUrl, ["cubes", "import", writeCubeFile(SIZE), "--ssh-key", KEY]);
  assert.equal(run.code, 1);
  assert.equal(gets(), 0);
});

// ── A 409 from complete: the import may have worked ─────────────────────────
// The API claims the import, then assembles the parts before it answers. When an edge timeout (502, 524) cuts that
// answer off, the retry meets a claimed import and gets 409 "Import is not in uploading state" even though the
// import went through. The CLI asks the import for its real status instead of telling the user to start over, which
// would make a second Cube and bill twice.

const gets = () => requested().filter((r) => r === "GET /api/v1/spaces/space_1/cubes/imports/imp_1").length;

for (const status of ["provisioning", "complete"]) {
  test(`\`cubes import\` treats a 409 after a 502 as success when the import is ${status}`, async () => {
    reset();
    completeStatuses = [502, 409];
    completeRetryAfter = "0";
    importStatuses = [status];
    const run = await runCli(api.baseUrl, ["cubes", "import", writeCubeFile(SIZE), "--ssh-key", KEY, "--json"]);
    assert.equal(run.code, 0, run.stderr);
    assert.deepEqual(JSON.parse(run.stdout), { importId: "imp_1", cubeId: "cube_new", status });
    assert.equal(completes(), 2, "a 409 is not retried");
    assert.equal(gets(), 1);
    assert.doesNotMatch(run.stderr, /(?<!not )start a new/, "no advice to start a new import");
    assert.equal(cancels(), 0);
  });
}

test("`cubes import` without --wait prints the Cube and how to follow it after a 409 on a provisioning import", async () => {
  reset();
  completeStatuses = [409];
  importStatuses = ["provisioning"];
  const run = await runCli(api.baseUrl, ["cubes", "import", writeCubeFile(SIZE), "--ssh-key", KEY]);
  assert.equal(run.code, 0, run.stderr);
  assert.match(run.stdout, /Import imp_1 started: cube cube_new is provisioning/);
  assert.match(run.stdout, /krova imports get imp_1/);
});

test("`cubes import --wait` goes on to wait for the import and the Cube after a 409 on a provisioning import", async () => {
  reset();
  completeStatuses = [502, 409];
  completeRetryAfter = "0";
  importStatuses = ["provisioning", "complete"];
  const run = await runCli(api.baseUrl, ["cubes", "import", writeCubeFile(SIZE), "--ssh-key", KEY, "--wait", "--json"]);
  assert.equal(run.code, 0, run.stderr);
  assert.equal(JSON.parse(run.stdout).status, "complete");
  assert.equal(JSON.parse(run.stdout).cubeId, "cube_new");
  assert.ok(requested().includes("GET /api/v1/spaces/space_1/cubes/cube_new"), "the Cube is waited for");
  assert.equal(completes(), 2);
});

test("`cubes import` reports a failed import after a 409 with the server's error, and does not tell the user to keep waiting", async () => {
  reset();
  completeStatuses = [502, 409];
  completeRetryAfter = "0";
  importStatuses = ["failed"];
  importError = "CompleteMultipartUpload failed: boom";
  const run = await runCli(api.baseUrl, ["cubes", "import", writeCubeFile(SIZE), "--ssh-key", KEY]);
  assert.equal(run.code, 1);
  assert.match(run.stderr, /import imp_1 failed: CompleteMultipartUpload failed: boom/);
  assert.doesNotMatch(run.stderr, /may have finished|still running|is provisioning/);
  assert.equal(completes(), 2);
  assert.equal(cancels(), 0);
});

test("`cubes import` reports an expired import after a 409", async () => {
  reset();
  completeStatuses = [409];
  importStatuses = ["expired"];
  importError = "Upload window elapsed";
  const run = await runCli(api.baseUrl, ["cubes", "import", writeCubeFile(SIZE), "--ssh-key", KEY]);
  assert.equal(run.code, 1);
  assert.match(run.stderr, /import imp_1 expired: Upload window elapsed/);
});

test("`cubes import` never says to start a new import when a 409 leaves the import still finalizing", async () => {
  reset();
  completeStatuses = [502, 409];
  completeRetryAfter = "0";
  importStatuses = ["finalizing"];
  const run = await runCli(api.baseUrl, ["cubes", "import", writeCubeFile(SIZE), "--ssh-key", KEY]);
  assert.equal(run.code, 1);
  assert.match(run.stderr, /Import imp_1 is finalizing/);
  assert.match(run.stderr, /krova imports get imp_1/);
  assert.doesNotMatch(run.stderr, /(?<!not )start a new/, "no advice to start a new import");
  assert.equal(cancels(), 0);
});

test("`cubes import` never says to start a new import when a 409 cannot be checked", async () => {
  reset();
  completeStatuses = [409];
  importGetHttp = 500;
  const run = await runCli(api.baseUrl, ["cubes", "import", writeCubeFile(SIZE), "--ssh-key", KEY]);
  assert.equal(run.code, 1);
  assert.match(run.stderr, /Import is not in uploading state|complete says 409/);
  assert.match(run.stderr, /import imp_1/);
  assert.match(run.stderr, /krova imports get imp_1/);
  assert.doesNotMatch(run.stderr, /(?<!not )start a new/, "no advice to start a new import");
});

test("`cubes import` stops with the import id when a provisioning import has no Cube yet", async () => {
  reset();
  completeStatuses = [409];
  importStatuses = ["provisioning"];
  importCubeId = null;
  const run = await runCli(api.baseUrl, ["cubes", "import", writeCubeFile(SIZE), "--ssh-key", KEY]);
  assert.equal(run.code, 1);
  assert.match(run.stderr, /Import imp_1 is provisioning/);
  assert.doesNotMatch(run.stderr, /(?<!not )start a new/, "no advice to start a new import");
});

// ── Ctrl-C during the upload ────────────────────────────────────────────────

test("`cubes import` cancels the import and exits 130 on SIGINT during the upload", async () => {
  reset();
  let partArrived!: () => void;
  const arrived = new Promise<void>((r) => {
    partArrived = r;
  });
  holdParts = partArrived;
  const { child, done } = startCli(api.baseUrl, ["cubes", "import", writeCubeFile(SIZE), "--ssh-key", KEY]);
  await arrived;
  child.kill("SIGINT");
  const run = await done;
  assert.equal(run.code, 130, run.stderr);
  assert.ok(requested().includes("DELETE /api/v1/spaces/space_1/cubes/imports/imp_1"), "the import is canceled before the CLI exits");
  assert.ok(!requested().some((r) => r.endsWith("/complete")));
  assert.match(run.stderr, /Interrupted/);
});

test("`cubes import` never calls complete when Ctrl-C arrives while the last part is in flight", async () => {
  reset();
  // Part 3 is the last one. It is held open, Ctrl-C arrives, and then the storage answers it anyway,
  // while the cancel is still slow. The upload then looks finished, but complete must not be sent.
  cancelDelayMs = 800;
  let release!: () => void;
  const held = new Promise<void>((resolve) => {
    holdPart = {
      partNumber: 3,
      onHeld: (r) => {
        release = r;
        resolve();
      },
    };
  });
  const { child, done } = startCli(api.baseUrl, ["cubes", "import", writeCubeFile(SIZE), "--ssh-key", KEY]);
  await held;
  child.kill("SIGINT");
  await new Promise((r) => setTimeout(r, 150));
  release();
  const run = await done;
  assert.equal(run.code, 130, run.stderr);
  assert.equal(completes(), 0, "complete is never sent after Ctrl-C");
  assert.equal(cancels(), 1);
  assert.match(run.stderr, /Interrupted/);
});

// ── Text from the archive never reaches the terminal raw ────────────────────

const ESC = "\u001b";

test("text taken from an archive is shown escaped, never as raw control characters", async () => {
  reset();
  const dir = join(writeCubeFile(10), "..");
  const write = (name: string, bytes: Buffer) => {
    const path = join(dir, name);
    writeFileSync(path, bytes);
    return path;
  };
  const messageOf = (fn: () => unknown): string => {
    try {
      fn();
    } catch (err) {
      return (err as Error).message;
    }
    return "";
  };
  const entryName = messageOf(() => readCubeManifest(write("name", Buffer.concat([manifestEntry({}, `${ESC}[2Jevil`), Buffer.alloc(2048)]))));
  const format = messageOf(() => readCubeManifest(write("format", Buffer.concat([manifestEntry(manifestFor({ format: `${ESC}[31mv9` })), Buffer.alloc(1024)]))));
  const badJson = messageOf(() => readCubeManifest(write("json", Buffer.concat([manifestEntry(`{"a":"${ESC}[31m`), Buffer.alloc(1024)]))));
  for (const message of [entryName, format, badJson]) {
    assert.ok(message.length > 0);
    assert.equal(message.includes(ESC), false, JSON.stringify(message));
  }
  assert.match(entryName, /\\u001b\[2Jevil/);

  const file = writeCubeFile(SIZE, manifestFor({ source: { platform: "krova-cloud", cubeId: "c", cubeName: `${ESC}[31m${"n".repeat(100)}`, spaceId: "s" } }));
  const run = await runCli(api.baseUrl, ["cubes", "import", file, "--ssh-key", KEY]);
  assert.equal(run.code, 1);
  assert.match(run.stderr, /pass --name/);
  assert.equal(run.stderr.includes(ESC), false, JSON.stringify(run.stderr));

  const image = writeCubeFile(SIZE, manifestFor({ config: { ...manifestFor().config, imageId: `${ESC}[31mevil` } }));
  const warned = await runCli(api.baseUrl, ["cubes", "import", image, "--ssh-key", KEY, "--json"]);
  assert.equal(warned.code, 0, warned.stderr);
  assert.match(warned.stderr, /warning: image .*\\u001b\[31mevil.* is not in the image list/);
  assert.equal(warned.stderr.includes(ESC), false, JSON.stringify(warned.stderr));
});

// ── readCubeManifest: a truncated manifest and an oversized size field ──────

test("readCubeManifest refuses a manifest the file ends in the middle of", () => {
  const body = Buffer.from(JSON.stringify(manifestFor()), "utf8");
  // The header says the manifest is 5000 bytes; the file has the header and only 100 of them.
  const path = join(join(writeCubeFile(10), ".."), "truncated.cube");
  writeFileSync(path, Buffer.concat([tarHeader("manifest.json", 5000), body.subarray(0, 100)]));
  assert.throws(() => readCubeManifest(path), /is truncated: manifest\.json runs past the end of the file/);
});

test("readCubeManifest refuses a size field over 64 KB and one that is not a size", () => {
  const dir = join(writeCubeFile(10), "..");
  const over = join(dir, "over.cube");
  writeFileSync(over, Buffer.concat([tarHeader("manifest.json", 64 * 1024 + 1), Buffer.alloc(80 * 1024)]));
  assert.throws(() => readCubeManifest(over), /manifest\.json is 65537 bytes; the most allowed is 65536/);
  const zero = join(dir, "zero.cube");
  writeFileSync(zero, Buffer.concat([tarHeader("manifest.json", 0), Buffer.alloc(2048)]));
  assert.throws(() => readCubeManifest(zero), /invalid manifest\.json size in the tar header/);
});

// ── uploadParts: a part that hangs ──────────────────────────────────────────

test("uploadParts gives up on a part that never answers, per attempt, and says it timed out", async () => {
  const file = writeCubeFile(SIZE);
  let calls = 0;
  const signals: (AbortSignal | undefined)[] = [];
  const fetchImpl = ((_url: string, init?: RequestInit) =>
    new Promise((_resolve, reject) => {
      calls += 1;
      signals.push(init?.signal ?? undefined);
      init?.signal?.addEventListener("abort", () => reject(init.signal?.reason));
    })) as unknown as typeof fetch;
  await assert.rejects(
    () => uploadParts({ file, fileSize: CHUNK, parts: [twoParts[0] as (typeof twoParts)[number]], chunkSizeBytes: CHUNK, fetchImpl, sleep: async () => {}, partTimeoutMs: 30 }),
    /part 1 failed: no answer after 0\.03s/,
  );
  assert.equal(calls, 3, "each attempt has its own timeout and is retried");
  assert.ok(signals.every((s) => s !== undefined));
});
