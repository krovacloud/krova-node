import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { after, before, test } from "node:test";

import { cubesCommand } from "../src/commands/cubes.js";
import { importsCommand } from "../src/commands/imports.js";
import { readCubeManifest, uploadParts, waitForImport } from "../src/lib/cube-archive.js";
import { manifestEntry, manifestFor, writeCubeFile } from "./helpers/cube-file.js";
import { cube, json, type MockApi, runCli, startMockApi } from "./helpers/mock-api.js";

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
let failPart: number | undefined;
let omitEtag: boolean;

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
      if (failPart === n) return json(res, 500, { error: "storage down" });
      uploaded.set(n, raw);
      res.writeHead(200, omitEtag ? {} : { etag: `"etag-${n}"` });
      return res.end();
    }

    record();
    if (req.method === "POST" && path === "/api/v1/spaces/space_1/cubes/imports") {
      const { fileSizeBytes } = JSON.parse(body) as { fileSizeBytes: number };
      const parts = Array.from({ length: Math.ceil(fileSizeBytes / CHUNK) }, (_, i) => ({
        partNumber: i + 1,
        url: `${origin}/upload/${i + 1}`,
      }));
      return json(res, 201, { importId: "imp_1", uploadId: "up_1", key: "k", chunkSizeBytes: CHUNK, parts, expiresAt: "2026-12-04T13:00:00.000Z" });
    }
    if (req.method === "POST" && path === "/api/v1/spaces/space_1/cubes/imports/imp_1/complete") {
      return json(res, 200, { importId: "imp_1", cubeId: "cube_new", status: "provisioning" });
    }
    if (req.method === "GET" && path === "/api/v1/spaces/space_1/cubes/imports/imp_1") {
      const status = importStatuses.length > 1 ? (importStatuses.shift() as string) : (importStatuses[0] ?? "complete");
      return json(res, 200, {
        import: { id: "imp_1", name: "web-backup", status, cubeId: "cube_new", error: importError, createdAt: "2026-12-04T12:00:00.000Z", updatedAt: "2026-12-04T12:00:01.000Z", completedAt: null },
      });
    }
    if (req.method === "DELETE" && path === "/api/v1/spaces/space_1/cubes/imports/imp_1") return json(res, 200, { success: true });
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
  failPart = undefined;
  omitEtag = false;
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
  assert.ok(requested().includes("DELETE /api/v1/spaces/space_1/cubes/imports/imp_1"), "the import is cancelled so no upload is left behind");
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
  assert.match(run.stdout, /Cancelled import imp_1/);
  assert.deepEqual(requested(), ["DELETE /api/v1/spaces/space_1/cubes/imports/imp_1"]);
});
