import { type ChildProcess, spawn } from "node:child_process";
import { accessSync, chmodSync, constants, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir, userInfo } from "node:os";
import { join } from "node:path";
import ssh2 from "ssh2";
import type { HostKey } from "../../src/ssh.js";
import { generateEd25519KeyPair } from "../../src/ssh-keys.js";

const { utils } = ssh2;

/**
 * A real OpenSSH `sshd` on 127.0.0.1 for the current user, with throwaway keys. It is
 * the closest thing to a Cube's sshd that a test can start, so the sync tests use it to
 * prove the commands (`xargs`, `sha256sum`, `cat`, `find`) behave on a real sshd and a
 * real login shell. Returns `undefined` when there is no `sshd` binary to start.
 */
export interface OpenSsh {
  host: string;
  port: number;
  username: string;
  privateKey: string;
  /** Path of the private key, for tools that take `-i`. */
  identityFile: string;
  hostKeys: HostKey[];
  /** A known_hosts file that pins this server, for the system `ssh`. */
  knownHostsFile: string;
  close(): Promise<void>;
}

const SSHD_PATHS = ["/usr/sbin/sshd", "/usr/local/sbin/sshd", "/usr/bin/sshd", "/opt/homebrew/sbin/sshd"];

function findSshd(): string | undefined {
  for (const p of SSHD_PATHS) {
    try {
      accessSync(p, constants.X_OK);
      return p;
    } catch {
      // next
    }
  }
  return undefined;
}

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const s = createServer();
    s.once("error", reject);
    s.listen(0, "127.0.0.1", () => {
      const port = (s.address() as { port: number }).port;
      s.close(() => resolve(port));
    });
  });
}

export async function startOpenSsh(): Promise<OpenSsh | undefined> {
  const sshd = findSshd();
  if (!sshd) return undefined;
  const dir = mkdtempSync(join(tmpdir(), "krova-sshd-"));
  const hostPair = generateEd25519KeyPair();
  const clientPair = generateEd25519KeyPair();
  const hostKeyFile = join(dir, "host_ed25519");
  const authorized = join(dir, "authorized_keys");
  const identityFile = join(dir, "client_ed25519");
  const knownHostsFile = join(dir, "known_hosts");
  writeFileSync(hostKeyFile, hostPair.private, { mode: 0o600 });
  writeFileSync(identityFile, clientPair.private, { mode: 0o600 });
  writeFileSync(authorized, `${clientPair.public.trim()}\n`, { mode: 0o600 });
  const port = await freePort();
  const username = userInfo().username;
  const hostKeyBlob = hostPair.public.trim().split(/\s+/)[1] ?? "";
  writeFileSync(knownHostsFile, `[127.0.0.1]:${port} ssh-ed25519 ${hostKeyBlob}\n`, { mode: 0o600 });
  const config = join(dir, "sshd_config");
  writeFileSync(
    config,
    [
      `Port ${port}`,
      "ListenAddress 127.0.0.1",
      `HostKey ${hostKeyFile}`,
      `AuthorizedKeysFile ${authorized}`,
      `PidFile ${join(dir, "sshd.pid")}`,
      "PasswordAuthentication no",
      "KbdInteractiveAuthentication no",
      "PubkeyAuthentication yes",
      "PermitRootLogin yes",
      "UsePAM no",
      "StrictModes no",
      `AllowUsers ${username}`,
      "LogLevel ERROR",
      "",
    ].join("\n"),
  );
  try {
    // sshd run as root wants its privilege-separation folder, root-owned and not writable by others.
    mkdirSync("/run/sshd", { recursive: true, mode: 0o755 });
    chmodSync("/run/sshd", 0o755);
  } catch {
    // not root: sshd does not need it
  }
  const child: ChildProcess = spawn(sshd, ["-D", "-e", "-f", config], { stdio: ["ignore", "ignore", "pipe"] });
  let stderr = "";
  child.stderr?.on("data", (c: Buffer) => {
    stderr += c.toString("utf8");
  });
  let exited = false;
  child.once("exit", () => {
    exited = true;
  });
  // Wait until it accepts connections.
  const deadline = Date.now() + 10_000;
  for (;;) {
    if (exited) throw new Error(`sshd exited early: ${stderr}`);
    const ok = await new Promise<boolean>((resolve) => {
      const s = createServer();
      s.once("error", () => resolve(true)); // port taken: sshd is listening
      s.listen(port, "127.0.0.1", () => s.close(() => resolve(false)));
    });
    if (ok) break;
    if (Date.now() > deadline) throw new Error(`sshd did not start: ${stderr}`);
    await new Promise((r) => setTimeout(r, 100));
  }
  return {
    host: "127.0.0.1",
    port,
    username,
    privateKey: clientPair.private,
    identityFile,
    hostKeys: [{ type: "ssh-ed25519", key: hostKeyBlob }],
    knownHostsFile,
    async close() {
      if (!exited) {
        child.kill("SIGTERM");
        await new Promise<void>((resolve) => child.once("exit", () => resolve()));
      }
      rmSync(dir, { recursive: true, force: true });
    },
  };
}
