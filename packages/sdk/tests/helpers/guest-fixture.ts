// A local stand-in for the exec and files API: the mint route of the control plane and the data
// routes of a Cube's host, following their documented contract. No network leaves the machine.

import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";

export interface GuestRequest {
  method: string;
  path: string;
  query: URLSearchParams;
  token: string;
  apiKey: string | undefined;
  body: Buffer;
  json: () => Record<string, unknown>;
}

export interface GuestStandIn {
  /** The control plane: pass as `baseUrl` of the client. */
  apiUrl: string;
  /** Tokens minted so far, in order: `v1.t1`, `v1.t2`, ... */
  mints: number;
  /** Data-plane requests in order. */
  calls: GuestRequest[];
  /** Answer the mint route with this instead of a token. */
  mintAnswer: { status: number; body: unknown; raw?: string } | undefined;
  /** Answers data-plane requests. */
  on(handler: (req: GuestRequest, res: ServerResponse) => void): void;
  close(): Promise<void>;
}

export const reply = (res: ServerResponse, status: number, body: unknown): void => {
  res.writeHead(status, { "content-type": "application/json" });
  res.end(JSON.stringify(body));
};

export const frame = {
  start: (id: unknown) => ({ type: "start", id, pid: 42 }),
  stdout: (text: string | Buffer, offset = 0) => ({ type: "stdout", data: Buffer.from(text).toString("base64"), offset }),
  stderr: (text: string | Buffer, offset = 0) => ({ type: "stderr", data: Buffer.from(text).toString("base64"), offset }),
  ping: () => ({ type: "ping" }),
  exit: (exitCode: number | null, signal: string | null = null) => ({ type: "exit", exitCode, signal }),
  error: (code: string) => ({ type: "error", code }),
};

/** An NDJSON answer that ends after these frames, whether or not an `exit` is among them. */
export const stream = (res: ServerResponse, frames: unknown[]): void => {
  res.writeHead(200, { "content-type": "application/x-ndjson" });
  res.end(frames.map((f) => `${JSON.stringify(f)}\n`).join(""));
};

export async function startGuestStandIn(): Promise<GuestStandIn> {
  let handler: (req: GuestRequest, res: ServerResponse) => void = (_r, res) => reply(res, 500, { error: "no handler" });
  const read = (req: IncomingMessage): Promise<Buffer> =>
    new Promise((resolve) => {
      const chunks: Buffer[] = [];
      req.on("data", (c: Buffer) => chunks.push(c));
      req.on("end", () => resolve(Buffer.concat(chunks)));
    });
  const server = createServer(async (req, res) => {
    const body = await read(req);
    const url = new URL(req.url ?? "/", "http://x");
    if (/^\/api\/v1\/spaces\/[^/]+\/cubes\/[^/]+\/guest-access$/.test(url.pathname) && req.method === "POST") {
      const answer = stand.mintAnswer;
      if (answer) {
        if (answer.raw !== undefined) {
          res.writeHead(answer.status, { "content-type": "text/html" });
          res.end(answer.raw);
        } else reply(res, answer.status, answer.body);
        return;
      }
      stand.mints += 1;
      const port = (server.address() as AddressInfo).port;
      const cube = url.pathname.split("/")[6];
      reply(res, 200, {
        baseUrl: `http://127.0.0.1:${port}/_krova/guest/v1/cubes/${cube}`,
        token: `v1.t${stand.mints}`,
        expiresAt: new Date(Date.now() + 300_000).toISOString(),
      });
      return;
    }
    if (/^\/api\/v1\/spaces\/[^/]+\/cubes$/.test(url.pathname) && req.method === "GET") {
      // The CLI resolves a Cube name or id against the list.
      reply(res, 200, { cubes: [{ id: "cube_1", name: "web" }], pagination: { page: 1, limit: 10, total: 1, totalPages: 1 } });
      return;
    }
    const prefix = /^\/_krova\/guest\/v1\/cubes\/[^/]+/.exec(url.pathname);
    if (!prefix) {
      // Such as `GET /space` of the control plane, which the CLI may call.
      reply(res, 404, { error: "Not found" });
      return;
    }
    const call: GuestRequest = {
      method: req.method ?? "GET",
      path: url.pathname.slice(prefix[0].length),
      query: url.searchParams,
      token: (req.headers.authorization ?? "").replace(/^Bearer /, ""),
      apiKey: req.headers["x-api-key"] as string | undefined,
      body,
      json: () => JSON.parse(body.toString("utf8")) as Record<string, unknown>,
    };
    stand.calls.push(call);
    handler(call, res);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const stand: GuestStandIn = {
    apiUrl: `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/v1`,
    mints: 0,
    calls: [],
    mintAnswer: undefined,
    on: (h) => {
      handler = h;
    },
    close: () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      }),
  };
  return stand;
}
