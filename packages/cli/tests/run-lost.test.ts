import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer as createHttp, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, beforeEach, test } from "node:test";

import { generateEd25519KeyPair } from "@krovacloud/sdk/ssh";
import ssh2 from "ssh2";

// `krova run` when the connection to the Cube drops in the middle of the command. The "Cube" is an
// in-process ssh2 server that answers the sync steps with nothing, and when the command (`sleep`)
// arrives says one line and hangs up without an exit status. Runs the built CLI (`pnpm build`
// first), like run.test.ts. No sshd is needed.

const entry = join(import.meta.dirname, "..", "dist", "index.js");
const dirs: string[] = [];
let api: Server;
let baseUrl: string;
let sshServer: ssh2.Server;
let sshPort: number;
let hostKeyBlob: string;
let keyFile: string;
let work: string;
let deletes: string[] = [];

before(async () => {
  work = mkdtempSync(join(tmpdir(), "krova-cli-lost-"));
  dirs.push(work);
  keyFile = join(work, "id_ed25519");
  writeFileSync(keyFile, generateEd25519KeyPair().private, { mode: 0o600 });
  const hostPair = generateEd25519KeyPair();
  hostKeyBlob = hostPair.public.trim().split(/\s+/)[1] as string;

  sshServer = new ssh2.Server({ hostKeys: [hostPair.private] }, (conn) => {
    conn.on("error", () => {});
    conn.on("authentication", (ctx) => ctx.accept());
    conn.on("ready", () => {
      conn.on("session", (accept) => {
        const session = accept();
        session.on("exec", (acceptExec, _reject, info) => {
          const stream = acceptExec();
          if (!info.command.includes("'sleep'")) {
            stream.exit(0);
            stream.end();
            return;
          }
          stream.write("started\n");
          setTimeout(() => conn.end(), 150); // hang up: no exit status, no signal
        });
      });
    });
  });
  await new Promise<void>((resolve) => sshServer.listen(0, "127.0.0.1", resolve));
  sshPort = (sshServer.address() as AddressInfo).port;

  api = createHttp((req, res) => {
    req.resume();
    req.on("end", () => {
      const url = (req.url ?? "").split("?")[0] as string;
      const send = (status: number, payload: unknown) => {
        res.writeHead(status, { "content-type": "application/json" });
        res.end(JSON.stringify(payload));
      };
      if (req.method === "POST" && url.endsWith("/cubes")) {
        send(201, { cube: { id: "cube_job", name: "job", state: "pending" } });
      } else if (req.method === "DELETE" && url.endsWith("/cubes/cube_job")) {
        deletes.push("cube_job");
        send(200, { cube: { id: "cube_job", state: "deleting" } });
      } else if (url.endsWith("/cubes/cube_job/ssh")) {
        send(200, { host: "127.0.0.1", port: sshPort, user: "ubuntu", hostKeys: [{ type: "ssh-ed25519", key: hostKeyBlob }] });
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
  deletes = [];
});

after(async () => {
  await new Promise<void>((resolve) => sshServer.close(() => resolve()));
  await new Promise<void>((resolve) => api.close(() => resolve()));
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
});

function cli(args: string[]) {
  const child = spawn(
    process.execPath,
    [entry, "--api-key", "kro_test", "--space", "space_1", "--base-url", baseUrl, ...args],
    { cwd: work, env: { ...process.env, HOME: "/nonexistent-krova-home", XDG_CONFIG_HOME: work, KROVA_API_KEY: "" } },
  );
  let stdout = "";
  let stderr = "";
  child.stdout.on("data", (d) => (stdout += d));
  child.stderr.on("data", (d) => (stderr += d));
  const timer = setTimeout(() => child.kill("SIGKILL"), 20_000);
  return new Promise<{ code: number | null; stdout: string; stderr: string }>((resolve) =>
    child.on("close", (code) => {
      clearTimeout(timer);
      resolve({ code, stdout, stderr });
    }),
  );
}

test("krova run on a new Cube: a connection lost during the command is said plainly, exits 255 and still deletes the Cube", async () => {
  const r = await cli(["run", "--image", "ubuntu-24.04", "--dir", "krova-lost-job", "--", "sleep", "30"]);
  assert.equal(r.code, 255, r.stderr);
  assert.match(r.stderr, /Error: lost the connection to Cube cube_job while the command was running/);
  assert.match(r.stderr, /cut off/);
  assert.match(r.stderr, /Cube cube_job deleted/);
  assert.deepEqual(deletes, ["cube_job"]);
});

test("krova run --cube: a connection lost during the command leaves the Cube alone and says the command may still run", async () => {
  const r = await cli(["run", "--cube", "cube_job", "-i", keyFile, "--dir", "krova-lost-job", "--", "sleep", "30"]);
  assert.equal(r.code, 255, r.stderr);
  assert.match(r.stderr, /Error: lost the connection to Cube cube_job/);
  assert.match(r.stderr, /may still be running/);
  assert.doesNotMatch(r.stderr, /Cube cube_job deleted/);
  assert.deepEqual(deletes, []);
});
