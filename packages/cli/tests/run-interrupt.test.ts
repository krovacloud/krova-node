import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import ssh2 from "ssh2";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer as createHttp, type Server } from "node:http";
import { createServer as createTcp, type AddressInfo, type Server as TcpServer, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, beforeEach, test } from "node:test";

import { KrovaError } from "@krovacloud/sdk";
import { RunJobError, SshError } from "@krovacloud/sdk/ssh";

import { errorHint } from "../src/lib/hints.js";

// `krova run` pressed with Ctrl-C while it is still connecting to the Cube. The "Cube" here is a
// TCP server that accepts the connection and never speaks, so the SSH handshake just waits. No
// sshd is needed. Runs the built CLI (`pnpm build` first), like run.test.ts.

const entry = join(import.meta.dirname, "..", "dist", "index.js");
const dirs: string[] = [];
let api: Server;
let baseUrl: string;
let hole: TcpServer;
let holePort: number;
let sockets: Socket[] = [];
let keyFile: string;
let xdg: string;
let created = 0;
let deletes: string[] = [];

before(async () => {
  const dir = mkdtempSync(join(tmpdir(), "krova-cli-int-"));
  dirs.push(dir);
  xdg = dir;
  keyFile = join(dir, "id_ed25519");
  writeFileSync(keyFile, ssh2.utils.generateKeyPairSync("ed25519").private, { mode: 0o600 });

  hole = createTcp((s) => {
    sockets.push(s);
    s.on("error", () => {});
    s.resume();
  });
  await new Promise<void>((resolve) => hole.listen(0, "127.0.0.1", resolve));
  holePort = (hole.address() as AddressInfo).port;

  api = createHttp((req, res) => {
    req.resume();
    req.on("end", () => {
      const url = (req.url ?? "").split("?")[0] as string;
      const send = (status: number, payload: unknown) => {
        res.writeHead(status, { "content-type": "application/json" });
        res.end(JSON.stringify(payload));
      };
      if (req.method === "POST" && url.endsWith("/cubes")) {
        created++;
        send(201, { cube: { id: "cube_job", name: "job", state: "pending" } });
      } else if (req.method === "DELETE" && url.endsWith("/cubes/cube_job")) {
        deletes.push("cube_job");
        send(200, { cube: { id: "cube_job", state: "deleting" } });
      } else if (url.endsWith("/cubes/cube_job/ssh")) {
        send(200, {
          host: "127.0.0.1",
          port: holePort,
          user: "ubuntu",
          hostKeys: [{ type: "ssh-ed25519", key: Buffer.from("not a real host key").toString("base64") }],
        });
      } else if (url.endsWith("/cubes/cube_job")) {
        send(200, { cube: { id: "cube_job", name: "job", state: "running" } });
      } else if (url.endsWith("/cubes")) {
        send(200, { cubes: [{ id: "cube_job", name: "job" }] });
      } else {
        send(404, {});
      }
    });
  });
  await new Promise<void>((resolve) => api.listen(0, "127.0.0.1", resolve));
  baseUrl = `http://127.0.0.1:${(api.address() as AddressInfo).port}/api/v1`;
});

beforeEach(() => {
  sockets = [];
  created = 0;
  deletes = [];
});

after(async () => {
  for (const s of sockets) s.destroy();
  await new Promise<void>((resolve) => hole.close(() => resolve()));
  await new Promise<void>((resolve) => api.close(() => resolve()));
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
});

function startCli(args: string[]) {
  const child = spawn(
    process.execPath,
    [entry, "--api-key", "kro_test", "--space", "space_1", "--base-url", baseUrl, ...args],
    { cwd: xdg, env: { ...process.env, HOME: "/nonexistent-krova-home", XDG_CONFIG_HOME: xdg, KROVA_API_KEY: "" } },
  );
  let stderr = "";
  child.stderr.on("data", (d) => (stderr += d));
  child.stdout.resume();
  const timer = setTimeout(() => child.kill("SIGKILL"), 15_000);
  const done = new Promise<{ code: number | null; stderr: string }>((resolve) =>
    child.on("close", (code) => {
      clearTimeout(timer);
      resolve({ code, stderr });
    }),
  );
  return { child, done, err: () => stderr };
}

async function connecting(run: { err(): string }): Promise<void> {
  for (let i = 0; i < 150 && sockets.length === 0; i++) await new Promise((r) => setTimeout(r, 50));
  assert.ok(sockets.length > 0, `the CLI never started connecting to the Cube\n${run.err()}`);
  await new Promise((r) => setTimeout(r, 100));
}

test("krova run --cube: one Ctrl-C while connecting exits 130 at once, drops the connection and says nothing false", async () => {
  const run = startCli(["run", "--cube", "cube_job", "-i", keyFile, "--", "true"]);
  await connecting(run);
  const started = Date.now();
  run.child.kill("SIGINT");
  const r = await run.done;
  assert.equal(r.code, 130, r.stderr);
  assert.ok(Date.now() - started < 5000, "it did not wait for a second Ctrl-C or the handshake timeout");
  assert.doesNotMatch(r.stderr, /deleting|not deleted|was NOT deleted/i, "an existing Cube is never deleted, so it says nothing of deleting");
  assert.match(r.stderr, /cube_job/);
  assert.deepEqual(deletes, []);
  assert.equal(created, 0);
  for (const s of sockets) assert.equal(s.destroyed || s.readableEnded, true, "the connection to the Cube is closed");
});

test("krova run --image: one Ctrl-C while connecting deletes the Cube it made and exits 130", async () => {
  const run = startCli(["run", "--image", "ubuntu-24.04", "--", "true"]);
  await connecting(run);
  run.child.kill("SIGINT");
  const r = await run.done;
  assert.equal(r.code, 130, r.stderr);
  assert.deepEqual(deletes, ["cube_job"]);
  assert.match(r.stderr, /interrupted: stopping and deleting the Cube/);
  assert.match(r.stderr, /Cube cube_job deleted/);
  for (const s of sockets) assert.equal(s.destroyed || s.readableEnded, true);
});

// -- the hint under an error --

test("errorHint: a Cube whose SSH host name does not resolve is not blamed on the API", () => {
  const unresolved = new SshError("SSH connection failed: could not find an address for ip-1.b00.2sc.dev (ENOTFOUND)");
  const timedOut = new RunJobError(
    "Timed out after 240000 ms waiting for SSH on the Cube (SSH connection failed: getaddrinfo ENOTFOUND ip-1.b00.2sc.dev).",
    { cause: new Error("Timed out ...", { cause: unresolved }), cubeId: "cube_job", deleted: true, aborted: false },
  );
  for (const err of [unresolved, timedOut]) {
    const hint = errorHint(err, "https://krova.cloud/api/v1");
    assert.ok(hint, "there is a hint");
    assert.doesNotMatch(hint, /krova\.cloud\/api|KROVA_BASE_URL/);
    assert.match(hint, /Cube/);
  }
});

test("errorHint: an API connection failure still names the base URL", () => {
  const refused = new TypeError("fetch failed", { cause: Object.assign(new Error("x"), { code: "ECONNREFUSED" }) });
  assert.match(errorHint(refused, "https://x/api/v1") ?? "", /Could not reach https:\/\/x\/api\/v1/);
  assert.equal(errorHint(new KrovaError("nope", { status: 404 }), "https://x"), "Not found. Check the name or ID with the matching list command.");
});
