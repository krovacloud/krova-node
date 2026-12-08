import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { after, before, beforeEach, test } from "node:test";

import { parseEnvPairs } from "../src/commands/run.js";
import { type OpenSsh, startOpenSsh } from "./helpers/openssh.js";

// -- unit ---------------------------------------------------------------------

test("parseEnvPairs: KEY=VALUE, the value may be empty or hold =", () => {
  assert.deepEqual(parseEnvPairs(["A=1", "B=", "C=x=y"]), { A: "1", B: "", C: "x=y" });
  assert.deepEqual(parseEnvPairs([]), {});
});

test("parseEnvPairs: a bad name or a missing = is refused", () => {
  assert.throws(() => parseEnvPairs(["noequals"]), /KEY=VALUE/);
  assert.throws(() => parseEnvPairs(["1BAD=x"]), /name/i);
  assert.throws(() => parseEnvPairs(["A=1", "A=2"]), /twice/);
});

// -- end to end: the built CLI, a mock API, a real sshd -----------------------

let sshd: OpenSsh | undefined;
let api: Server;
let baseUrl: string;
let xdg: string;
const dirs: string[] = [];
const entry = join(import.meta.dirname, "..", "dist", "index.js");

let created: Record<string, unknown>[] = [];
let deletes: string[] = [];
let state = "running";

function tmp(): string {
  const d = mkdtempSync(join(tmpdir(), "krova-cli-run-"));
  dirs.push(d);
  return d;
}
function put(root: string, files: Record<string, string>): void {
  for (const [name, text] of Object.entries(files)) {
    mkdirSync(dirname(join(root, name)), { recursive: true });
    writeFileSync(join(root, name), text);
  }
}

before(async () => {
  sshd = await startOpenSsh();
  xdg = tmp();
  api = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => {
      const url = (req.url ?? "").split("?")[0] as string;
      const send = (status: number, payload: unknown) => {
        res.writeHead(status, { "content-type": "application/json" });
        res.end(JSON.stringify(payload));
      };
      if (req.method === "POST" && url.endsWith("/cubes")) {
        const body = JSON.parse(Buffer.concat(chunks).toString("utf8")) as Record<string, unknown>;
        created.push(body);
        sshd?.authorizeKey(body.sshPublicKey as string);
        send(201, { cube: { id: "cube_job", name: body.name, state: "pending", deleteAt: "2030-01-01T00:00:00Z" } });
      } else if (req.method === "DELETE" && url.endsWith("/cubes/cube_job")) {
        deletes.push("cube_job");
        send(200, { cube: { id: "cube_job", state: "deleting" } });
      } else if (url.endsWith("/cubes/cube_job/ssh")) {
        send(200, { host: sshd?.host, port: sshd?.port, user: sshd?.username, hostKeys: sshd?.hostKeys ?? [] });
      } else if (url.endsWith("/cubes/cube_job")) {
        send(200, { cube: { id: "cube_job", name: "job", state } });
      } else if (url.endsWith("/cubes")) {
        send(200, { cubes: [{ id: "cube_mine", name: "mine" }, { id: "cube_job", name: "job" }] });
      } else {
        send(404, {});
      }
    });
  });
  await new Promise<void>((resolve) => api.listen(0, "127.0.0.1", resolve));
  baseUrl = `http://127.0.0.1:${(api.address() as AddressInfo).port}/api/v1`;
});
beforeEach(() => {
  created = [];
  deletes = [];
  state = "running";
});
after(async () => {
  await new Promise<void>((resolve) => api.close(() => resolve()));
  await sshd?.close();
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
});

function startCli(args: string[], cwd: string) {
  const child = spawn(
    process.execPath,
    [entry, "--api-key", "kro_test", "--space", "space_1", "--base-url", baseUrl, ...args],
    { cwd, env: { ...process.env, HOME: "/nonexistent-krova-home", XDG_CONFIG_HOME: xdg, KROVA_API_KEY: "" } },
  );
  let stdout = "";
  let stderr = "";
  child.stdout.on("data", (d) => (stdout += d));
  child.stderr.on("data", (d) => (stderr += d));
  // A stuck run must fail the test with its stderr, not hang the suite.
  const timer = setTimeout(() => child.kill("SIGKILL"), 25_000);
  const done = new Promise<{ code: number | null; stdout: string; stderr: string }>((resolve) =>
    child.on("close", (code) => {
      clearTimeout(timer);
      resolve({ code, stdout, stderr });
    }),
  );
  return { child, done, out: () => stdout, err: () => stderr };
}
const cli = (args: string[], cwd: string) => startCli(args, cwd).done;

test("krova run: syncs the project, runs the command, prints its output, exits 0 and deletes the Cube", async (t) => {
  if (!sshd) return t.skip("no sshd binary on this machine");
  const project = tmp();
  put(project, { "a.txt": "hello from the project\n" });
  const dir = join(tmp(), "work");
  const r = await cli(["run", "--image", "ubuntu-24.04", "--dir", dir, "--", "cat", "a.txt"], project);
  assert.equal(r.code, 0, r.stderr);
  assert.equal(r.stdout, "hello from the project\n");
  assert.deepEqual(deletes, ["cube_job"]);
  assert.match(r.stderr, /krova: deleting Cube\nkrova: Cube cube_job deleted\n/, "a normal run says it deleted the Cube, as the Ctrl-C path does");
  const body = created[0] as Record<string, unknown>;
  assert.equal(body.image, "ubuntu-24.04");
  assert.equal(body.sandbox, true);
  assert.equal(body.deleteAfter, 120);
  assert.deepEqual(body.resources, { vcpu: 1, ramGb: 1, diskGb: 10 });
  assert.match(body.sshPublicKey as string, /^ssh-ed25519 /);
});

test("krova run: the command's exit code is the CLI's exit code, and results are pulled back", async (t) => {
  if (!sshd) return t.skip("no sshd binary on this machine");
  const project = tmp();
  put(project, { "a.txt": "x" });
  const dir = join(tmp(), "work");
  const r = await cli(
    ["run", "--image", "ubuntu-24.04", "--dir", dir, "--pull", "out", "--", "sh", "-c", "mkdir out && echo bad > out/report.txt && echo boom >&2; exit 3"],
    project,
  );
  assert.equal(r.code, 3, r.stderr);
  assert.match(r.stderr, /boom/);
  assert.equal(readFileSync(join(project, "out/report.txt"), "utf8"), "bad\n");
  assert.deepEqual(deletes, ["cube_job"]);
});

test("krova run: --keep leaves the Cube and says so; --vcpu --ram --disk --delete-after --region go to the API", async (t) => {
  if (!sshd) return t.skip("no sshd binary on this machine");
  const project = tmp();
  put(project, { "a.txt": "x" });
  const r = await cli(
    ["run", "--image", "ubuntu-24.04", "--dir", join(tmp(), "w"), "--keep", "--vcpu", "2", "--ram", "4", "--disk", "20", "--delete-after", "3h", "--region", "eu", "--", "true"],
    project,
  );
  assert.equal(r.code, 0, r.stderr);
  assert.deepEqual(deletes, []);
  assert.match(r.stderr, /cube_job/);
  assert.match(r.stderr, /kept/i);
  const body = created[0] as Record<string, unknown>;
  assert.deepEqual(body.resources, { vcpu: 2, ramGb: 4, diskGb: 20 });
  assert.equal(body.deleteAfter, 180);
  assert.equal(body.region, "eu");
});

test("krova run: --exclude and --env reach the job", async (t) => {
  if (!sshd) return t.skip("no sshd binary on this machine");
  const project = tmp();
  put(project, { "a.txt": "x", "skip.log": "l" });
  const dir = join(tmp(), "work");
  const r = await cli(
    ["run", "--image", "ubuntu-24.04", "--dir", dir, "--exclude", "*.log", "--env", "GREETING=hi there", "--", "sh", "-c", 'ls; echo "$GREETING"'],
    project,
  );
  assert.equal(r.code, 0, r.stderr);
  assert.equal(r.stdout, "a.txt\nhi there\n");
});

test("krova run: Ctrl-C stops the job, deletes the Cube and exits 130", async (t) => {
  if (!sshd) return t.skip("no sshd binary on this machine");
  const project = tmp();
  put(project, { "a.txt": "x" });
  const run = startCli(["run", "--image", "ubuntu-24.04", "--dir", join(tmp(), "w"), "--", "sh", "-c", "echo started; sleep 30"], project);
  for (let i = 0; i < 100 && !run.out().includes("started"); i++) await new Promise((r) => setTimeout(r, 100));
  assert.ok(run.out().includes("started"), `the command started\n${run.err()}`);
  run.child.kill("SIGINT");
  const r = await run.done;
  assert.equal(r.code, 130, r.stderr);
  assert.deepEqual(deletes, ["cube_job"]);
});

test("krova run: --json prints one result object and no command output of its own", async (t) => {
  if (!sshd) return t.skip("no sshd binary on this machine");
  const project = tmp();
  put(project, { "a.txt": "x" });
  const r = await cli(["run", "--image", "ubuntu-24.04", "--dir", join(tmp(), "w"), "--json", "--", "echo", "hi"], project);
  assert.equal(r.code, 0, r.stderr);
  const body = JSON.parse(r.stdout) as { cubeId: string; exitCode: number; stdout: string; deleted: boolean; created: boolean };
  assert.equal(body.exitCode, 0);
  assert.equal(body.stdout, "hi\n");
  assert.equal(body.deleted, true);
  assert.equal(body.created, true);
});

test("krova run: --cube uses that Cube with --identity and never deletes it", async (t) => {
  if (!sshd) return t.skip("no sshd binary on this machine");
  const project = tmp();
  put(project, { "a.txt": "x" });
  const r = await cli(["run", "--cube", "cube_job", "-i", sshd.identityFile, "--dir", join(tmp(), "w"), "--", "true"], project);
  assert.equal(r.code, 0, r.stderr);
  assert.deepEqual(created, []);
  assert.deepEqual(deletes, []);
});

test("krova run: refuses a missing image, --cube without --identity, and --image with --cube, before any request", async () => {
  const project = tmp();
  const noImage = await cli(["run", "--", "true"], project);
  assert.notEqual(noImage.code, 0);
  assert.match(noImage.stderr, /--image/);
  const noKey = await cli(["run", "--cube", "cube_job", "--", "true"], project);
  assert.notEqual(noKey.code, 0);
  assert.match(noKey.stderr, /--identity/);
  const both = await cli(["run", "--cube", "cube_job", "--image", "ubuntu-24.04", "-i", "/k", "--", "true"], project);
  assert.notEqual(both.code, 0);
  assert.match(both.stderr, /--cube.*--image|--image.*--cube/);
  assert.deepEqual(created, []);
  assert.equal(existsSync(join(project, "out")), false);
});

test("krova run: a key other users can read is refused as `krova files` refuses it, before any request", async () => {
  const project = tmp();
  const key = join(tmp(), "id_ed25519");
  writeFileSync(key, "not a real key");
  chmodSync(key, 0o644);
  const r = await cli(["run", "--cube", "cube_job", "-i", key, "--", "true"], project);
  assert.notEqual(r.code, 0);
  assert.match(r.stderr, /readable by other users|chmod 600/);
  assert.deepEqual(created, []);
});
