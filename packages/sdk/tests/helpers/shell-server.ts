import { spawn } from "node:child_process";
import { accessSync, constants, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import ssh2 from "ssh2";
import { type CubeShell, connectSsh } from "../../src/ssh.js";
import { generateEd25519KeyPair } from "../../src/ssh-keys.js";
import { serveSftp } from "./sftp-fs.js";

const { Server, utils } = ssh2;

/**
 * An in-process ssh2 server on 127.0.0.1 that runs each `exec` request with a
 * real `/bin/sh`, the way sshd does: the command gets its own process group, a
 * `signal` request is delivered to that group (sshd uses `killpg`), and closing
 * the channel kills it. Keys are generated per server and never written anywhere.
 *
 * Commands run with `HOME` set to a fresh temp directory, so a test that writes
 * under `~/.krova` never touches the developer's own home.
 */
export interface ShellServer {
  /** The `HOME` every command sees. Local, so a test can inspect what the SDK wrote. */
  home: string;
  /** Every exec command line the server received, in order. */
  commands: string[];
  /** Every SSH `signal` request name the server received, in order. */
  signals: string[];
  /** A fresh authenticated connection, host key pinned. The caller closes it. */
  connect(): Promise<CubeShell>;
  /** Address, host keys and the client private key, for code that connects on its own (`runJob`, `dockerHost`). */
  address: { host: string; port: number; user: string; hostKeys: { type: string; key: string }[] };
  privateKey: string;
  publicKey: string;
  /** Let one more public key (an OpenSSH `.pub` line) log in. */
  allowKey(publicKey: string): void;
  close(): Promise<void>;
}

export interface ShellServerOptions {
  /** Tools to leave off `PATH`, to test a Cube that lacks one. The server then sees a PATH of symlinks to the others. */
  withoutTools?: string[];
  /** Stand-in tools: name to the text of an `sh` script, put on `PATH` in place of (or in addition to) the real one. */
  fakeTools?: Record<string, string>;
}

// Every tool the SDK's remote scripts use. A server that must lack one gets a
// PATH made of symlinks to just these.
const TOOLS = [
  "sh",
  "cat",
  "date",
  "sleep",
  "kill",
  "grep",
  "tail",
  "head",
  "rm",
  "mkdir",
  "mv",
  "basename",
  "chmod",
  "printf",
  "echo",
  "setsid",
  "nohup",
  "true",
  "false",
  "env",
  "seq",
  "touch",
  "ls",
  "wc",
  "stat",
  "tr",
  // For the exit webhook: an HTTP client (any one of the three), a sha256, od, and the host name.
  "curl",
  "wget",
  "python3",
  "sha256sum",
  "openssl",
  "od",
  "sed",
  "cut",
  "uname",
  "hostname",
  "timeout",
  // For sync: file lists and hashes.
  "find",
  "xargs",
];

function findOnPath(name: string): string | undefined {
  for (const dir of (process.env.PATH ?? "").split(delimiter)) {
    if (!dir) continue;
    const candidate = join(dir, name);
    try {
      accessSync(candidate, constants.X_OK);
      return candidate;
    } catch {
      // not in this directory
    }
  }
  return undefined;
}

export async function startShellServer(options: ShellServerOptions = {}): Promise<ShellServer> {
  const hostPair = generateEd25519KeyPair();
  const clientPair = generateEd25519KeyPair();
  const parsed = utils.parseKey(clientPair.public);
  if (parsed instanceof Error) throw parsed;
  const allowedKey = Array.isArray(parsed) ? (parsed[0] as (typeof parsed)[0]) : parsed;
  const allowedKeys = [allowedKey];

  const home = mkdtempSync(join(tmpdir(), "krova-sdk-home-"));
  let path = process.env.PATH ?? "";
  let binDir: string | undefined;
  const fakes = options.fakeTools ?? {};
  if ((options.withoutTools && options.withoutTools.length > 0) || Object.keys(fakes).length > 0) {
    binDir = mkdtempSync(join(tmpdir(), "krova-sdk-bin-"));
    for (const tool of TOOLS) {
      if (options.withoutTools?.includes(tool) || tool in fakes) continue;
      const found = findOnPath(tool);
      if (found) symlinkSync(found, join(binDir, tool));
    }
    for (const [tool, text] of Object.entries(fakes)) {
      writeFileSync(join(binDir, tool), `#!/bin/sh\n${text}\n`, { mode: 0o755 });
    }
    path = binDir;
  }

  const commands: string[] = [];
  const signals: string[] = [];
  const connections = new Set<{ end(): void }>();

  const server = new Server({ hostKeys: [hostPair.private] }, (client) => {
    connections.add(client);
    client.on("close", () => connections.delete(client));
    client.on("error", () => {});
    client.on("authentication", (ctx) => {
      if (ctx.method !== "publickey") return ctx.reject();
      const key = allowedKeys.find(
        (k) => ctx.key.algo === k.type && ctx.key.data.equals(k.getPublicSSH()),
      );
      if (!key) return ctx.reject();
      if (ctx.signature && key.verify(ctx.blob as Buffer, ctx.signature, ctx.hashAlgo) !== true) {
        return ctx.reject();
      }
      ctx.accept();
    });
    client.on("ready", () => {
      client.on("session", (accept) => {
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
        // ssh2's server refuses every channel request once the client has sent end-of-file.
        // OpenSSH sshd does not (checked against sshd 9.2: a `signal` after EOF is delivered),
        // and `spawn().kill()` after `closeStdin()` depends on that, so behave like sshd here.
        session.on("eof", () => {
          (session as unknown as { _ending: boolean })._ending = false;
        });
        session.on("signal", (acceptSignal, _reject, info) => {
          acceptSignal?.();
          signals.push(info.name);
          killGroup(`SIG${info.name}` as NodeJS.Signals);
        });
        session.on("exec", (acceptExec, _reject, info) => {
          commands.push(info.command);
          const stream = acceptExec();
          child = spawn("/bin/sh", ["-c", info.command], {
            stdio: "pipe",
            detached: true,
            env: { ...process.env, HOME: home, SHELL: "/bin/sh", PATH: path },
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
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as AddressInfo).port;
  const hostKeys = [
    { type: "ssh-ed25519", key: (hostPair.public.trim().split(/\s+/)[1] as string) ?? "" },
  ];

  const open = new Set<CubeShell>();
  return {
    home,
    commands,
    signals,
    address: { host: "127.0.0.1", port, user: "root", hostKeys },
    privateKey: clientPair.private,
    publicKey: clientPair.public.trim(),
    allowKey(publicKey) {
      const k = utils.parseKey(publicKey);
      if (k instanceof Error) throw k;
      allowedKeys.push(Array.isArray(k) ? (k[0] as (typeof k)[0]) : k);
    },
    async connect() {
      const shell = await connectSsh({
        host: "127.0.0.1",
        port,
        username: "root",
        privateKey: clientPair.private,
        hostKeys,
      });
      open.add(shell);
      return shell;
    },
    async close() {
      for (const shell of open) await shell.close();
      for (const c of connections) c.end();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      rmSync(home, { recursive: true, force: true });
      if (binDir) rmSync(binDir, { recursive: true, force: true });
    },
  };
}
