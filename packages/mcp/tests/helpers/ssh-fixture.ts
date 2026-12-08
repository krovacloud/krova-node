import { spawn } from "node:child_process";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { KrovaClient } from "@krovacloud/sdk";
import { generateEd25519KeyPair } from "@krovacloud/sdk/ssh";
import ssh2 from "ssh2";
import { serveSftp } from "./sftp-fs.js";

const { Server: SshServer, utils } = ssh2;

/**
 * A fake Cube for the MCP tests: an in-process ssh2 server that runs each `exec` request
 * with a real `/bin/sh` (the command gets its own process group, and a `signal` request or a
 * closed channel kills the group, as sshd does) and serves SFTP out of a temp directory, plus
 * a mock Krova API that answers `GET /spaces/{space}/cubes/{cube}/ssh` for it.
 *
 * Keys are generated per fixture. The client key is written to a 0600 file, the way a user's
 * `KROVA_SSH_KEY_FILE` would be.
 */
export interface SshFixture {
  /** The directory every command and SFTP path starts in. */
  home: string;
  /** Every exec command line the server received, in order. */
  commands: string[];
  /** Every request the mock API received, as `METHOD path`. */
  apiRequests: string[];
  /** Path of the 0600 private key file the server accepts. */
  keyFile: string;
  /** The private key text, for tests that check it never leaks. */
  privateKey: string;
  /** A client against the mock API. */
  client: KrovaClient;
  /** The id this fixture answers for. */
  spaceId: string;
  cubeId: string;
  /** Make the API report a different host key (so the connection must be refused), or none, or a hostile host. */
  setApiInfo(patch: Partial<{ host: string | null; hostKeys: { type: string; key: string }[] }>): void;
  /** Make the API answer 404 for the SSH info, as for a Cube the key cannot reach. */
  denyCube(): void;
  /** How many SSH connections the server has open right now. */
  openConnections(): number;
  close(): Promise<void>;
}

export async function startSshFixture(): Promise<SshFixture> {
  const hostPair = generateEd25519KeyPair();
  const clientPair = generateEd25519KeyPair();
  const parsed = utils.parseKey(clientPair.public);
  if (parsed instanceof Error) throw parsed;
  const allowedKey = Array.isArray(parsed) ? (parsed[0] as (typeof parsed)[0]) : parsed;

  const home = mkdtempSync(join(tmpdir(), "krova-mcp-home-"));
  const keyDir = mkdtempSync(join(tmpdir(), "krova-mcp-key-"));
  const keyFile = join(keyDir, "id_ed25519");
  writeFileSync(keyFile, clientPair.private, { mode: 0o600 });
  chmodSync(keyFile, 0o600);

  const commands: string[] = [];
  const connections = new Set<{ end(): void }>();
  const sshServer = new SshServer({ hostKeys: [hostPair.private] }, (conn) => {
    connections.add(conn);
    conn.on("close", () => connections.delete(conn));
    conn.on("error", () => {});
    conn.on("authentication", (ctx) => {
      if (ctx.method !== "publickey" || ctx.key.algo !== allowedKey.type) return ctx.reject();
      if (!ctx.key.data.equals(allowedKey.getPublicSSH())) return ctx.reject();
      if (
        ctx.signature &&
        allowedKey.verify(ctx.blob as Buffer, ctx.signature, ctx.hashAlgo) !== true
      ) {
        return ctx.reject();
      }
      ctx.accept();
    });
    conn.on("ready", () => {
      conn.on("session", (accept) => {
        const session = accept();
        serveSftp(session, home);
        let child: ReturnType<typeof spawn> | undefined;
        const killGroup = (signal: NodeJS.Signals) => {
          if (child?.pid === undefined) return;
          try {
            process.kill(-child.pid, signal);
          } catch {
            // already gone
          }
        };
        // OpenSSH sshd still delivers a `signal` request after the client sent EOF; ssh2's server does not.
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
  const cubeId = "cube_1";
  const apiRequests: string[] = [];
  let denied = false;
  let info: { host: string | null; port: number; user: string; hostKeys: { type: string; key: string }[] } = {
    host: "127.0.0.1",
    port: sshPort,
    user: "ubuntu",
    hostKeys: [{ type: "ssh-ed25519", key: hostPair.public.trim().split(/\s+/)[1] as string }],
  };
  const api: Server = createServer((req, res) => {
    apiRequests.push(`${req.method} ${req.url}`);
    const wanted = `/api/v1/spaces/${spaceId}/cubes/${cubeId}/ssh`;
    if (denied || req.method !== "GET" || req.url !== wanted) {
      res.writeHead(404, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: "Cube not found" }));
      return;
    }
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify(info));
  });
  await new Promise<void>((resolve) => api.listen(0, "127.0.0.1", resolve));
  const apiPort = (api.address() as AddressInfo).port;

  return {
    home,
    commands,
    apiRequests,
    keyFile,
    privateKey: clientPair.private,
    client: new KrovaClient({ apiKey: "kro_test_key", baseUrl: `http://127.0.0.1:${apiPort}/api/v1` }),
    spaceId,
    cubeId,
    setApiInfo(patch) {
      info = { ...info, ...patch };
    },
    denyCube() {
      denied = true;
    },
    openConnections: () => connections.size,
    async close() {
      for (const c of connections) c.end();
      await new Promise<void>((resolve) => sshServer.close(() => resolve()));
      await new Promise<void>((resolve) => api.close(() => resolve()));
      rmSync(home, { recursive: true, force: true });
      rmSync(keyDir, { recursive: true, force: true });
    },
  };
}
