import { type ChildProcess, spawn } from "node:child_process";
import { accessSync, chmodSync, constants, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createConnection, createServer } from "node:net";
import { tmpdir, userInfo } from "node:os";
import { join } from "node:path";
import ssh2 from "ssh2";

const { utils } = ssh2;

/**
 * A real OpenSSH `sshd` on 127.0.0.1 for the current user, with throwaway keys, as close to a
 * Cube's sshd as a test can start. Every command it runs gets `HOME` set to a fresh temp folder
 * (a `ForceCommand` wrapper does this), so a test never writes in the real home of whoever runs
 * it. Returns `undefined` when there is no `sshd` binary.
 */
export interface RealSshd {
  host: string;
  port: number;
  username: string;
  privateKey: string;
  publicKey: string;
  /** The `HOME` every command sees. */
  home: string;
  hostKeys: { type: string; key: string }[];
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

function accepts(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const c = createConnection({ host: "127.0.0.1", port });
    c.once("connect", () => {
      c.destroy();
      resolve(true);
    });
    c.once("error", () => resolve(false));
  });
}

export async function startRealSshd(): Promise<RealSshd | undefined> {
  const sshd = findSshd();
  if (!sshd) return undefined;
  const dir = mkdtempSync(join(tmpdir(), "krova-sshd-"));
  const home = join(dir, "home");
  mkdirSync(home);
  const hostPair = utils.generateKeyPairSync("ed25519");
  const clientPair = utils.generateKeyPairSync("ed25519");
  const hostKeyFile = join(dir, "host_ed25519");
  const authorized = join(dir, "authorized_keys");
  const wrapper = join(dir, "run.sh");
  writeFileSync(hostKeyFile, hostPair.private, { mode: 0o600 });
  writeFileSync(authorized, `${clientPair.public.trim()}\n`, { mode: 0o600 });
  writeFileSync(wrapper, `#!/bin/sh\nHOME='${home}'\nexport HOME\ncd "$HOME" || exit 1\nexec /bin/sh -c "$SSH_ORIGINAL_COMMAND"\n`, { mode: 0o755 });
  const port = await freePort();
  const username = userInfo().username;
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
      `ForceCommand ${wrapper}`,
      "LogLevel ERROR",
      "",
    ].join("\n"),
  );
  try {
    // sshd run as root wants its privilege-separation folder.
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
    if (await accepts(port)) break;
    if (Date.now() > deadline) throw new Error(`sshd did not start: ${stderr}`);
    await new Promise((r) => setTimeout(r, 100));
  }
  return {
    host: "127.0.0.1",
    port,
    username,
    privateKey: clientPair.private,
    publicKey: clientPair.public.trim(),
    home,
    hostKeys: [{ type: "ssh-ed25519", key: hostPair.public.trim().split(/\s+/)[1] ?? "" }],
    async close() {
      if (!exited) {
        child.kill("SIGTERM");
        await new Promise<void>((resolve) => child.once("exit", () => resolve()));
      }
      rmSync(dir, { recursive: true, force: true });
    },
  };
}
