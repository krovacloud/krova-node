import { spawn } from "node:child_process";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { generateEd25519KeyPair } from "@krovacloud/sdk/ssh";
import ssh2 from "ssh2";
import { serveSftp } from "./sftp-fs.js";

const { Server: SshServer, utils } = ssh2;

/**
 * A fake Cube for the CLI tests: an in-process ssh2 server that runs `exec` requests with a
 * real `/bin/sh` and serves SFTP out of a temp directory, plus a mock Krova API that lists one
 * Cube (`web`, id `cube_1`) and answers its `GET .../ssh` with the server's address and host key.
 * Keys are generated per fixture; the client key is written to a 0600 file.
 */
export interface SshFixture {
  /** The directory SFTP and commands start in. */
  home: string;
  /** Base URL of the mock API, ending in `/api/v1`. */
  baseUrl: string;
  /** The 0600 private key file the SSH server accepts. */
  keyFile: string;
  spaceId: string;
  cubeId: string;
  cubeName: string;
  /** What the SSH info endpoint returns; change it to test a bad host key. */
  sshInfo: { host: string | null; port: number; user: string; hostKeys: { type: string; key: string }[] };
  close(): Promise<void>;
}

export async function startSshFixture(): Promise<SshFixture> {
  const hostPair = generateEd25519KeyPair();
  const clientPair = generateEd25519KeyPair();
  const parsed = utils.parseKey(clientPair.public);
  if (parsed instanceof Error) throw parsed;
  const allowedKey = Array.isArray(parsed) ? (parsed[0] as (typeof parsed)[0]) : parsed;

  const home = mkdtempSync(join(tmpdir(), "krova-cli-home-"));
  const keyDir = mkdtempSync(join(tmpdir(), "krova-cli-key-"));
  const keyFile = join(keyDir, "id_ed25519");
  writeFileSync(keyFile, clientPair.private, { mode: 0o600 });
  chmodSync(keyFile, 0o600);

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
        session.on("exec", (acceptExec, _reject, info) => {
          const stream = acceptExec();
          const child = spawn("/bin/sh", ["-c", info.command], { stdio: "pipe", cwd: home });
          child.stdout?.pipe(stream, { end: false });
          child.stderr?.pipe(stream.stderr, { end: false });
          child.on("close", (code) => {
            stream.exit(code ?? 1);
            stream.end();
          });
        });
      });
    });
  });
  await new Promise<void>((resolve) => sshServer.listen(0, "127.0.0.1", resolve));
  const sshPort = (sshServer.address() as AddressInfo).port;

  const spaceId = "space_1";
  const cubeId = "cube_1";
  const fixture: SshFixture = {
    home,
    baseUrl: "",
    keyFile,
    spaceId,
    cubeId,
    cubeName: "web",
    sshInfo: {
      host: "127.0.0.1",
      port: sshPort,
      user: "ubuntu",
      hostKeys: [{ type: "ssh-ed25519", key: hostPair.public.trim().split(/\s+/)[1] as string }],
    },
    async close() {
      for (const c of connections) c.end();
      await new Promise<void>((resolve) => sshServer.close(() => resolve()));
      await new Promise<void>((resolve) => api.close(() => resolve()));
      rmSync(home, { recursive: true, force: true });
      rmSync(keyDir, { recursive: true, force: true });
    },
  };
  const api: Server = createServer((req, res) => {
    const url = (req.url ?? "").split("?")[0] as string;
    res.writeHead(200, { "content-type": "application/json" });
    if (url === `/api/v1/spaces/${spaceId}/cubes`) {
      res.end(JSON.stringify({ cubes: [{ id: cubeId, name: fixture.cubeName }] }));
    } else if (url === `/api/v1/spaces/${spaceId}/cubes/${cubeId}/ssh`) {
      res.end(JSON.stringify(fixture.sshInfo));
    } else {
      res.writeHead(404);
      res.end(JSON.stringify({ error: "not found" }));
    }
  });
  await new Promise<void>((resolve) => api.listen(0, "127.0.0.1", resolve));
  fixture.baseUrl = `http://127.0.0.1:${(api.address() as AddressInfo).port}/api/v1`;
  return fixture;
}
