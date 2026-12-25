import { spawn } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import ssh2 from "ssh2";
import { KrovaClient } from "../../src/client.js";
import { freshKeyPair } from "./keys.js";
import type { RealSshd } from "./real-sshd.js";

const { Server: SshServer } = ssh2;

/** A Cube as this fixture's API keeps it. */
export interface FakeCube {
  id: string;
  name: string;
  state: string;
  operation: string | null;
  labels: Record<string, string>;
  image: string;
  resources: { vcpu: number; ramGb: number; diskGb: number };
  sshUser: string;
  lastError: { code: string; message: string } | null;
  deleteAt: string | null;
  createdAt: string;
  terminationProtection: boolean;
  deleteWhenStopped: boolean;
}

/** A snapshot as this fixture's API keeps it. */
export interface FakeSnapshot {
  id: string;
  cubeId: string;
  name: string;
  /** `pending` or `creating` until `snapshotPolls` list calls have passed, then `complete`; or `failed`. */
  status: string;
  isTemplate: boolean;
  labels: Record<string, string>;
  createdAt: string;
  completedAt: string | null;
}

export interface RecordedRequest {
  method: string;
  url: string;
  headers: Record<string, string | string[] | undefined>;
  body: string;
}

export interface SandboxFixture {
  client: KrovaClient;
  spaceId: string;
  /** Every API request, with its headers and body, in order. */
  requests: RecordedRequest[];
  /** Every Cube the fake API holds. */
  cubes: Map<string, FakeCube>;
  /** The private key the fake Cube's sshd accepts, and its public line. */
  privateKey: string;
  publicKey: string;
  /** The HOME every command runs with. */
  home: string;
  /** Every exec command line the fake sshd received, in order. */
  commands: string[];
  /** How many GETs a new Cube answers `pending` for before it reports `running`. */
  bootPolls: number;
  /** When set, the next create answers this status instead of making a Cube. */
  failCreateWith?: { status: number; error: string };
  /** When set, the next create runs this (it may add a Cube, as another run's create would) and answers 422 idempotency_key_reused, once. */
  reuseOnce?: () => void;
  /** How many GETs of a Cube answer 500 before it answers normally (the read-back after a create is the first GET). */
  failGet: number;
  /** After this many GETs of a Cube, the Cube is gone: the next GETs answer 404 (as a Cube deleted while it boots). */
  failGet404After?: number;
  /** Runs right after a create made a Cube, before the answer (another tool touching the new Cube). */
  afterCreate?: (cube: FakeCube) => void;
  /** Make the fake sshd refuse every connection until this is cleared. */
  refuseSsh: boolean;
  /** Answer the Cube list with every Cube, whatever the label filter says, as an API that matches loosely would. */
  ignoreLabelFilter: boolean;
  /** Answer the SSH info with a host key the fake sshd does not present. */
  wrongHostKey: boolean;
  /** Answer a delete with a server error. */
  failDelete: boolean;
  /** What `POST .../resume` answers instead of resuming. */
  resumeRefusal: { status: number; body: Record<string, unknown> } | undefined;
  /** The state a resume ends in. */
  resumeEnds: "running" | "paused" | "stopped";
  /** Answer a label update with a server error. */
  failRelabel: boolean;
  /** The createdAt a new Cube reports, instead of the current time: a clock that is not the client's. */
  createdAtOverride?: string;
  /** How many GETs of the SSH info answer an empty host key list, as for a Cube whose keys are not captured yet. */
  emptyHostKeys: number;
  /** Every snapshot the fake API holds. A snapshot goes with its Cube, as in the real API. */
  snapshots: Map<string, FakeSnapshot>;
  /** How many snapshot list calls answer `creating` before the snapshot is `complete`. Default 1. */
  snapshotPolls: number;
  /** Make the next snapshot end as `failed`. */
  snapshotFails: boolean;
  /** Answer a Cube delete with 409 (a snapshot is in flight) this many times before it works. */
  deleteConflicts: number;
  /** Answer the PATCH that marks a snapshot a template with a server error. */
  failTemplatePatch: boolean;
  /** Answer the PATCH that clears a Cube's deadline (deleteAfter null) with a server error. */
  failClearTtl: boolean;
  /** Behave like an API that has no snapshot labels: no `labels` on a snapshot, the `label` filter ignored, labels in a PATCH dropped. */
  noSnapshotLabels: boolean;
  /** Answer the templates list with this status instead of the list. */
  failTemplatesList?: { status: number; error: string };
  /** Answer a snapshot create with this status. */
  failSnapshotCreate?: { status: number; error: string };
  /** Answer a Cube create that carries `snapshotId` with this status. */
  failCreateFromSnapshot?: { status: number; error: string };
  /** The plan's manual snapshots per Cube, as the pricing list shows it. Default 5. */
  manualSnapshotLimit: number | null;
  /** Wipe the Cube's `~/.krova` and `.profile` when a Cube is made from an image, as a new disk would be. Off by default: every Cube here shares one HOME. */
  freshDisks: boolean;
  /** Add a Cube without going through POST, as if made earlier. */
  addCube(patch: Partial<FakeCube> & { name: string }): FakeCube;
  close(): Promise<void>;
}

function readBody(req: IncomingMessage): Promise<string> {
  return new Promise((resolve) => {
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
  });
}

function send(res: ServerResponse, status: number, payload: unknown): void {
  res.writeHead(status, { "content-type": "application/json" });
  res.end(JSON.stringify(payload));
}

/** The Cube as the API shows it. */
const wire = (c: FakeCube) => ({
  ...c,
  publicIpv4: null,
  costPerHour: 0.01,
  idleTimeoutMinutes: null,
  lastActiveAt: null,
  deleteAfter: null,
  idleAction: "stop",
  autoSnapshots: true,
  backupOnDelete: true,
  sandbox: false,
  updatedAt: c.createdAt,
});

/**
 * A fake Krova API (Cube list, create, get, delete, wake, power-off, SSH info) and a fake
 * Cube's sshd in one: an in-process ssh2 server that runs each `exec` with a real `/bin/sh`
 * with `HOME` set to a temp folder, so a test can look at the files `sandbox up` leaves there.
 */
export async function startSandboxFixture(options: { sshd?: RealSshd } = {}): Promise<SandboxFixture> {
  const hostPair = freshKeyPair().pair;
  const { pair: clientPair, parsed } = freshKeyPair();
  const allowedKey = Array.isArray(parsed) ? (parsed[0] as (typeof parsed)[0]) : parsed;
  const home = mkdtempSync(join(tmpdir(), "krova-sbx-home-"));
  const commands: string[] = [];
  const connections = new Set<{ end(): void }>();

  const fixture = {
    refuseSsh: false,
    emptyHostKeys: 0,
    ignoreLabelFilter: false,
    wrongHostKey: false,
    failDelete: false,
    resumeRefusal: undefined,
    resumeEnds: "running",
    failRelabel: false,
    failGet: 0,
    snapshotPolls: 1,
    snapshotFails: false,
    deleteConflicts: 0,
    failTemplatePatch: false,
    failClearTtl: false,
    noSnapshotLabels: false,
    manualSnapshotLimit: 5,
    freshDisks: false,
  } as SandboxFixture;
  const strangerHostKey = freshKeyPair().pair.public.trim().split(/\s+/)[1] as string;

  const sshServer = new SshServer({ hostKeys: [hostPair.private] }, (conn) => {
    connections.add(conn);
    conn.on("close", () => connections.delete(conn));
    conn.on("error", () => {});
    conn.on("authentication", (ctx) => {
      if (fixture.refuseSsh) return ctx.reject();
      if (ctx.method !== "publickey" || ctx.key.algo !== allowedKey.type) return ctx.reject();
      if (!ctx.key.data.equals(allowedKey.getPublicSSH())) return ctx.reject();
      if (ctx.signature && allowedKey.verify(ctx.blob as Buffer, ctx.signature, ctx.hashAlgo) !== true) return ctx.reject();
      ctx.accept();
    });
    conn.on("ready", () => {
      conn.on("session", (accept) => {
        const session = accept();
        let child: ReturnType<typeof spawn> | undefined;
        const killGroup = (signal: NodeJS.Signals) => {
          if (child?.pid === undefined) return;
          try {
            process.kill(-child.pid, signal);
          } catch {
            // already gone
          }
        };
        session.on("eof", () => {
          (session as unknown as { _ending: boolean })._ending = false;
        });
        session.on("signal", (acceptSignal, _reject, info) => {
          acceptSignal?.();
          killGroup(`SIG${info.name}` as NodeJS.Signals);
        });
        session.on("exec", (acceptExec, _reject, info) => {
          commands.push(info.command);
          const stream = acceptExec();
          child = spawn("/bin/sh", ["-c", info.command], {
            stdio: "pipe",
            detached: true,
            cwd: home,
            env: { ...process.env, HOME: home, SHELL: "/bin/sh" },
          });
          child.stdout?.pipe(stream, { end: false });
          child.stderr?.pipe(stream.stderr, { end: false });
          stream.pipe(child.stdin as NodeJS.WritableStream);
          child.stdin?.on("error", () => {});
          child.on("close", (code, signal) => {
            if (signal) stream.exit(signal.replace(/^SIG/, ""));
            else stream.exit(code ?? 1);
            stream.end();
          });
          stream.on("close", () => killGroup("SIGKILL"));
        });
      });
    });
  });
  await new Promise<void>((resolve) => sshServer.listen(0, "127.0.0.1", resolve));
  const sshPort = (sshServer.address() as AddressInfo).port;

  const spaceId = "space_1";
  const requests: RecordedRequest[] = [];
  const cubes = new Map<string, FakeCube>();
  const polls = new Map<string, number>();
  const idempotent = new Map<string, { body: string; cube: FakeCube }>();
  const canonicalize = (value: unknown): unknown => {
    if (Array.isArray(value)) return value.map(canonicalize);
    if (value !== null && typeof value === "object") {
      return Object.fromEntries(
        Object.entries(value as Record<string, unknown>)
          .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
          .map(([k, v]) => [k, canonicalize(v)]),
      );
    }
    return value;
  };
  let counter = 0;
  /** GETs of a Cube, for failGet404After. */
  let gets = 0;
  const snapPolls = new Map<string, number>();
  let snapCounter = 0;
  const homeDir = home;

  const addCube = (patch: Partial<FakeCube> & { name: string }): FakeCube => {
    counter += 1;
    const cube: FakeCube = {
      id: `cube_${counter}`,
      state: "running",
      operation: null,
      labels: {},
      image: "ubuntu-24.04",
      resources: { vcpu: 2, ramGb: 4, diskGb: 20 },
      sshUser: "ubuntu",
      lastError: null,
      deleteAt: null,
      createdAt: "2026-12-06T00:00:00.000Z",
      terminationProtection: false,
      deleteWhenStopped: false,
      ...patch,
    };
    cubes.set(cube.id, cube);
    return cube;
  };

  const base = `/api/v1/spaces/${spaceId}`;
  const api: Server = createServer((req, res) => {
    void (async () => {
      const body = await readBody(req);
      const url = req.url ?? "";
      requests.push({ method: req.method ?? "", url, headers: req.headers, body });
      const u = new URL(url, "http://x");
      const path = u.pathname;
      if (req.method === "GET" && path === `${base}/cubes`) {
        const want = u.searchParams.getAll("label").map((t) => t.split(/=(.*)/s).slice(0, 2) as [string, string]);
        const list = [...cubes.values()].filter((c) => fixture.ignoreLabelFilter || want.every(([k, v]) => c.labels[k] === v));
        return send(res, 200, { cubes: list.map(wire), pagination: { page: 1, limit: 100, total: list.length, totalPages: 1 } });
      }
      if (req.method === "GET" && path === "/api/v1/space") return send(res, 200, { id: spaceId, name: "Personal", tier: "cube_lite", createdAt: "2026-01-01T00:00:00Z", plan: null });
      if (req.method === "GET" && path === "/api/v1/pricing") {
        return send(res, 200, {
          currency: "USD",
          plans: [{ slug: "cube_lite", name: "Lite", limits: { maxManualSnapshotsPerCube: fixture.manualSnapshotLimit } }],
          tiers: [],
        });
      }
      const snapshotWire = (s: FakeSnapshot) => {
        const src = cubes.get(s.cubeId);
        const out: Record<string, unknown> = { ...s, spaceId, sourceCubeId: s.cubeId, sizeBytes: 1024, kind: "manual", image: src?.image };
        if (fixture.noSnapshotLabels) delete out.labels;
        return out;
      };
      const alive = (s: FakeSnapshot) => {
        const c = cubes.get(s.cubeId);
        return c !== undefined && c.operation !== "deleting";
      };
      if (req.method === "GET" && path === `${base}/templates`) {
        if (fixture.failTemplatesList) return send(res, fixture.failTemplatesList.status, { error: fixture.failTemplatesList.error });
        const want = fixture.noSnapshotLabels ? [] : u.searchParams.getAll("label").map((t) => t.split(/=(.*)/s).slice(0, 2) as [string, string]);
        const list = [...fixture.snapshots.values()]
          .filter((s) => s.isTemplate && alive(s) && want.every(([k, v]) => s.labels[k] === v))
          .sort((a, b) => b.createdAt.localeCompare(a.createdAt));
        return send(res, 200, { templates: list.map(snapshotWire) });
      }
      const sm = /^\/api\/v1\/spaces\/[^/]+\/cubes\/([^/]+)\/snapshots(?:\/([^/]+))?$/.exec(path);
      if (sm) {
        const owner = cubes.get(sm[1] as string);
        if (!owner) return send(res, 404, { error: "Cube not found" });
        const snapId = sm[2];
        if (req.method === "GET" && snapId === undefined) {
          const mine = [...fixture.snapshots.values()].filter((s) => s.cubeId === owner.id);
          for (const s of mine) {
            if (s.status === "creating" || s.status === "pending") {
              const n = (snapPolls.get(s.id) ?? 0) + 1;
              snapPolls.set(s.id, n);
              if (n > fixture.snapshotPolls) {
                s.status = fixture.snapshotFails ? "failed" : "complete";
                s.completedAt = s.status === "complete" ? new Date().toISOString() : null;
              }
            }
          }
          return send(res, 200, { snapshots: mine.map(snapshotWire) });
        }
        if (req.method === "POST" && snapId === undefined) {
          if (fixture.failSnapshotCreate) return send(res, fixture.failSnapshotCreate.status, { error: fixture.failSnapshotCreate.error });
          const input = body ? (JSON.parse(body) as { name?: string }) : {};
          snapCounter += 1;
          const snap: FakeSnapshot = {
            id: `snap_${snapCounter}`,
            cubeId: owner.id,
            name: input.name ?? "snapshot",
            status: "creating",
            isTemplate: false,
            labels: {},
            createdAt: new Date().toISOString(),
            completedAt: null,
          };
          fixture.snapshots.set(snap.id, snap);
          return send(res, 201, { snapshot: snapshotWire(snap) });
        }
        const snap = snapId === undefined ? undefined : fixture.snapshots.get(snapId);
        if (req.method === "PATCH" && snap) {
          if (fixture.failTemplatePatch) return send(res, 500, { error: "template update failed" });
          const patch = JSON.parse(body) as { isTemplate?: boolean; labels?: Record<string, string> };
          if (patch.isTemplate === true && snap.status !== "complete") return send(res, 422, { error: "The snapshot is not complete." });
          if (patch.isTemplate !== undefined) snap.isTemplate = patch.isTemplate;
          if (patch.labels !== undefined && !fixture.noSnapshotLabels) snap.labels = { ...patch.labels };
          return send(res, 200, { snapshot: snapshotWire(snap) });
        }
        return send(res, 404, { error: "Snapshot not found" });
      }
      if (req.method === "POST" && path === `${base}/cubes`) {
        if (fixture.reuseOnce) {
          const hook = fixture.reuseOnce;
          fixture.reuseOnce = undefined;
          hook();
          return send(res, 422, { error: "Idempotency-Key was already used for a different request", code: "idempotency_key_reused" });
        }
        if (fixture.failCreateWith) {
          const f = fixture.failCreateWith;
          return send(res, f.status, { error: f.error });
        }
        // As lib/api/idempotency.ts in krova-cloud: a key is bound to the canonical body of the request that first used it. The same body gets the Cube made first, even after that Cube is gone; any other body gets 422 idempotency_key_reused.
        const idem = req.headers["idempotency-key"];
        const bound = typeof idem === "string" ? idempotent.get(idem) : undefined;
        const canonical = JSON.stringify(canonicalize(JSON.parse(body)));
        if (bound !== undefined) {
          if (bound.body !== canonical) return send(res, 422, { error: "Idempotency-Key was already used for a different request", code: "idempotency_key_reused" });
          return send(res, 201, { cube: wire(bound.cube) });
        }
        const input = JSON.parse(body) as Record<string, unknown>;
        let image = String(input.image ?? "snapshot-image");
        if (typeof input.snapshotId === "string") {
          if (fixture.failCreateFromSnapshot) return send(res, fixture.failCreateFromSnapshot.status, { error: fixture.failCreateFromSnapshot.error });
          const source = fixture.snapshots.get(input.snapshotId);
          if (!source || !alive(source)) return send(res, 404, { error: "Snapshot not found" });
          if (source.status !== "complete") return send(res, 422, { error: "The snapshot is not complete." });
          image = cubes.get(source.cubeId)?.image ?? image;
        } else if (fixture.freshDisks) {
          const home = options.sshd?.home ?? homeDir;
          rmSync(join(home, ".krova"), { recursive: true, force: true });
          rmSync(join(home, ".profile"), { force: true });
        }
        const cube = addCube({
          name: String(input.name),
          state: "pending",
          labels: (input.labels as Record<string, string>) ?? {},
          image,
          resources: { vcpu: 2, ramGb: 4, diskGb: 20, ...((input.resources as object) ?? {}) },
          createdAt: fixture.createdAtOverride ?? new Date().toISOString(),
          ...(typeof input.deleteAfter === "number" ? { deleteAt: new Date(Date.now() + input.deleteAfter * 60_000).toISOString() } : {}),
        });
        if (typeof idem === "string") idempotent.set(idem, { body: canonical, cube: { ...cube } });
        fixture.afterCreate?.(cube);
        return send(res, 201, { cube: wire(cube) });
      }
      const m = /^\/api\/v1\/spaces\/[^/]+\/cubes\/([^/]+)(\/[a-z-]+)?$/.exec(path);
      const cube = m?.[1] ? cubes.get(m[1]) : undefined;
      if (!m || !cube) return send(res, 404, { error: "Cube not found" });
      const sub = m[2];
      if (req.method === "GET" && sub === undefined) {
        gets += 1;
        if (fixture.failGet404After !== undefined && gets > fixture.failGet404After) {
          // The Cube was deleted while it was booting.
          cubes.delete(cube.id);
          return send(res, 404, { error: "Cube not found" });
        }
        if (fixture.failGet > 0) {
          fixture.failGet -= 1;
          return send(res, 500, { error: "temporarily unavailable" });
        }
        if (cube.state === "pending") {
          const n = (polls.get(cube.id) ?? 0) + 1;
          polls.set(cube.id, n);
          if (n > fixture.bootPolls) cube.state = "running";
        }
        return send(res, 200, { cube: wire(cube) });
      }
      if (req.method === "GET" && sub === "/ssh") {
        const keys = options.sshd?.hostKeys ?? [{ type: "ssh-ed25519", key: hostPair.public.trim().split(/\s+/)[1] as string }];
        let hostKeys = fixture.wrongHostKey ? [{ type: "ssh-ed25519", key: strangerHostKey }] : keys;
        if (fixture.emptyHostKeys > 0) {
          fixture.emptyHostKeys -= 1;
          hostKeys = [];
        }
        return send(res, 200, {
          host: "127.0.0.1",
          port: options.sshd?.port ?? sshPort,
          user: options.sshd?.username ?? cube.sshUser,
          hostKeys,
        });
      }
      if (req.method === "PATCH" && sub === undefined) {
        const patch = JSON.parse(body) as { labels?: Record<string, string>; deleteAfter?: number | null };
        if (fixture.failRelabel) return send(res, 500, { error: "label update failed" });
        if (patch.deleteAfter === null && fixture.failClearTtl) return send(res, 500, { error: "deadline update failed" });
        if (patch.labels !== undefined) cube.labels = { ...patch.labels };
        if (patch.deleteAfter === null) cube.deleteAt = null;
        else if (typeof patch.deleteAfter === "number") cube.deleteAt = new Date(Date.now() + patch.deleteAfter * 60_000).toISOString();
        return send(res, 200, { cube: wire(cube) });
      }
      if (req.method === "DELETE" && sub === undefined) {
        if (fixture.failDelete) return send(res, 500, { error: "delete failed" });
        if (fixture.deleteConflicts > 0) {
          fixture.deleteConflicts -= 1;
          return send(res, 409, { error: "A snapshot of this Cube is in progress." });
        }
        cube.operation = "deleting";
        return send(res, 200, { success: true, cube: wire(cube) });
      }
      if (req.method === "POST" && sub === "/resume") {
        if (fixture.resumeRefusal) return send(res, fixture.resumeRefusal.status, fixture.resumeRefusal.body);
        // The API claims the Cube before it answers; the worker then ends it as `resumeEnds`.
        cube.state = fixture.resumeEnds;
        return send(res, 200, { success: true });
      }
      if (req.method === "POST" && sub === "/wake") {
        cube.state = "running";
        return send(res, 200, { success: true });
      }
      if (req.method === "POST" && sub === "/power-off") {
        cube.state = "stopped";
        // As the API: a Cube with deleteWhenStopped is deleted, with its disk, by a power-off.
        if (cube.deleteWhenStopped) cubes.delete(cube.id);
        return send(res, 200, { success: true });
      }
      return send(res, 404, { error: "not found" });
    })();
  });
  await new Promise<void>((resolve) => api.listen(0, "127.0.0.1", resolve));
  const apiPort = (api.address() as AddressInfo).port;

  Object.assign(fixture, {
    client: new KrovaClient({ apiKey: "kro_test_key", baseUrl: `http://127.0.0.1:${apiPort}/api/v1`, maxRetries: 0 }),
    spaceId,
    requests,
    cubes,
    snapshots: new Map<string, FakeSnapshot>(),
    privateKey: options.sshd?.privateKey ?? clientPair.private,
    publicKey: options.sshd?.publicKey ?? clientPair.public.trim(),
    home: options.sshd?.home ?? home,
    commands,
    bootPolls: 1,
    addCube,
    async close() {
      for (const c of connections) c.end();
      await new Promise<void>((resolve) => sshServer.close(() => resolve()));
      await new Promise<void>((resolve) => api.close(() => resolve()));
      rmSync(home, { recursive: true, force: true });
    },
  });
  return fixture;
}
