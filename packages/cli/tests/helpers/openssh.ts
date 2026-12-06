import { type ChildProcess, execFileSync, spawn } from "node:child_process";
import { accessSync, appendFileSync, chmodSync, constants, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir, userInfo } from "node:os";
import { join } from "node:path";

/**
 * A real OpenSSH `sshd` on 127.0.0.1 for the current user, with throwaway keys, so the
 * CLI tests can run the real `ssh`, `rsync` and `tar` against it. Returns `undefined`
 * when this machine has no `sshd` or `ssh-keygen` to start.
 */
export interface OpenSsh {
  host: string;
  port: number;
  username: string;
  /** Path of the client private key, for `-i`. */
  identityFile: string;
  hostKeys: { type: string; key: string }[];
  /** A known_hosts file that pins this server, for the system `ssh`. */
  knownHostsFile: string;
  /** Let one more public key (an OpenSSH `.pub` line) log in. */
  authorizeKey(publicKey: string): void;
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

function keygen(file: string): string {
  execFileSync("ssh-keygen", ["-q", "-t", "ed25519", "-N", "", "-f", file]);
  return readFileSync(`${file}.pub`, "utf8").trim();
}

export async function startOpenSsh(): Promise<OpenSsh | undefined> {
  const sshd = findSshd();
  if (!sshd) return undefined;
  const dir = mkdtempSync(join(tmpdir(), "krova-sshd-"));
  const hostKeyFile = join(dir, "host_ed25519");
  const identityFile = join(dir, "client_ed25519");
  let hostPub: string;
  let clientPub: string;
  try {
    hostPub = keygen(hostKeyFile);
    clientPub = keygen(identityFile);
  } catch (err) {
    rmSync(dir, { recursive: true, force: true });
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return undefined; // no ssh-keygen
    throw err;
  }
  const authorized = join(dir, "authorized_keys");
  writeFileSync(authorized, `${clientPub}\n`, { mode: 0o600 });
  const port = await freePort();
  const username = userInfo().username;
  const hostKeyBlob = hostPub.split(/\s+/)[1] ?? "";
  const knownHostsFile = join(dir, "known_hosts");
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
  const deadline = Date.now() + 10_000;
  for (;;) {
    if (exited) throw new Error(`sshd exited early: ${stderr}`);
    const listening = await new Promise<boolean>((resolve) => {
      const s = createServer();
      s.once("error", () => resolve(true)); // port taken: sshd is listening
      s.listen(port, "127.0.0.1", () => s.close(() => resolve(false)));
    });
    if (listening) break;
    if (Date.now() > deadline) throw new Error(`sshd did not start: ${stderr}`);
    await new Promise((r) => setTimeout(r, 100));
  }
  return {
    host: "127.0.0.1",
    port,
    username,
    identityFile,
    hostKeys: [{ type: "ssh-ed25519", key: hostKeyBlob }],
    knownHostsFile,
    authorizeKey(publicKey) {
      appendFileSync(authorized, `${publicKey.trim()}\n`);
    },
    async close() {
      if (!exited) {
        child.kill("SIGTERM");
        await new Promise<void>((resolve) => child.once("exit", () => resolve()));
      }
      rmSync(dir, { recursive: true, force: true });
    },
  };
}
