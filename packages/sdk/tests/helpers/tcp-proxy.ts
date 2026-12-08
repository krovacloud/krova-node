import { createConnection, createServer, type AddressInfo, type Server, type Socket } from "node:net";

/**
 * A TCP proxy to one local port that can be told to go dead, to test what a client does when the
 * network under an open SSH connection stops answering.
 *
 * - `freeze()`: the proxy keeps the sockets open, reads and throws away everything in both
 *   directions, and never ends or closes either side, not even when the client sends its FIN. To
 *   the client this is a partition or a frozen host: its writes are accepted, nothing comes back,
 *   and its `end()` is never answered.
 * - `drop()`: closes every connection at once, as a host that lost its network or was killed would.
 */
export interface TcpProxy {
  port: number;
  freeze(): void;
  drop(): void;
  close(): Promise<void>;
}

export async function startTcpProxy(targetPort: number): Promise<TcpProxy> {
  let frozen = false;
  const sockets = new Set<Socket>();
  // allowHalfOpen: a FIN from the client must not make the proxy end its side by itself.
  const server: Server = createServer({ allowHalfOpen: true }, (client) => {
    const upstream = createConnection({ host: "127.0.0.1", port: targetPort, allowHalfOpen: true });
    sockets.add(client);
    sockets.add(upstream);
    for (const s of [client, upstream]) s.on("error", () => {});
    client.on("data", (d) => {
      if (!frozen) upstream.write(d);
    });
    upstream.on("data", (d) => {
      if (!frozen) client.write(d);
    });
    client.on("end", () => {
      if (!frozen) upstream.end();
    });
    upstream.on("end", () => {
      if (!frozen) client.end();
    });
    client.on("close", () => {
      sockets.delete(client);
      if (!frozen) upstream.destroy();
    });
    upstream.on("close", () => {
      sockets.delete(upstream);
      if (!frozen) client.destroy();
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return {
    port: (server.address() as AddressInfo).port,
    freeze() {
      frozen = true;
    },
    drop() {
      for (const s of sockets) s.destroy();
    },
    close() {
      return new Promise<void>((resolve) => {
        for (const s of sockets) s.destroy();
        server.close(() => resolve());
      });
    },
  };
}
