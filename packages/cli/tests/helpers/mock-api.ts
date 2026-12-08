import { type ChildProcess, spawn } from "node:child_process";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";

/** What a test's request handler receives: the request, the response, the body as text, and the body's raw bytes. */
export type Handler = (req: IncomingMessage, res: ServerResponse, body: string, raw: Buffer) => void;

export interface MockApi {
  /** `http://127.0.0.1:<port>/api/v1` */
  baseUrl: string;
  /** Replace the handler that answers requests. */
  on(handler: Handler): void;
  close(): Promise<void>;
}

/** Start a local HTTP server standing in for the Krova API. */
export async function startMockApi(): Promise<MockApi> {
  let handler: Handler = (_req, res) => json(res, 500, { error: "no handler set" });
  const server: Server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => {
      chunks.push(chunk);
    });
    req.on("end", () => {
      const raw = Buffer.concat(chunks);
      handler(req, res, raw.toString("utf8"), raw);
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return {
    baseUrl: `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/v1`,
    on: (h) => {
      handler = h;
    },
    close: () =>
      new Promise<void>((resolve, reject) => server.close((err) => (err ? reject(err) : resolve()))),
  };
}

export function json(res: ServerResponse, status: number, payload: unknown): void {
  res.writeHead(status, { "content-type": "application/json" });
  res.end(JSON.stringify(payload));
}

export interface CliRun {
  code: number | null;
  stdout: string;
  stderr: string;
}

/**
 * Run the BUILT CLI entry (the file `npx krova` runs; CI builds before it
 * tests) against `baseUrl`. `stdin` is written to the child and closed.
 */
export function runCli(baseUrl: string, args: string[], opts: { stdin?: string; env?: Record<string, string>; cwd?: string } = {}): Promise<CliRun> {
  return startCli(baseUrl, args, opts).done;
}

/** Like {@link runCli}, but also hands back the child process so a test can signal it while it runs. */
export function startCli(
  baseUrl: string,
  args: string[],
  opts: { stdin?: string; env?: Record<string, string>; cwd?: string } = {},
): { child: ChildProcess; done: Promise<CliRun> } {
  const entry = join(import.meta.dirname, "..", "..", "dist", "index.js");
  const child = spawn(
    process.execPath,
    [entry, ...args, "--api-key", "kro_test", "--space", "space_1", "--base-url", baseUrl],
    // An empty HOME keeps the run away from the developer's saved contexts.
    {
      env: { ...process.env, HOME: "/nonexistent-krova-home", KROVA_API_KEY: "", ...opts.env },
      ...(opts.cwd !== undefined ? { cwd: opts.cwd } : {}),
    },
  );
  const done = new Promise<CliRun>((resolve) => {
    let stdout = "";
    let stderr = "";
    child.stdout?.on("data", (d) => {
      stdout += d;
    });
    child.stderr?.on("data", (d) => {
      stderr += d;
    });
    child.on("close", (code) => resolve({ code, stdout, stderr }));
  });
  child.stdin?.end(opts.stdin ?? "");
  return { child, done };
}

/** A Cube as the API returns it, with only the fields the CLI prints. */
export const cube = (id: string, name: string, extra: Record<string, unknown> = {}) => ({
  id,
  name,
  state: "running",
  image: "ubuntu-24.04",
  resources: { vcpu: 2, ramGb: 2, diskGb: 20 },
  publicIpv4: null,
  costPerHour: 0.01,
  terminationProtection: false,
  ...extra,
});
