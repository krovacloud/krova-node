import { createSocket } from "node:dgram";
import dns from "node:dns";

/**
 * A tiny UDP DNS server on 127.0.0.1 for tests. `dns.setServers` points Node's `dns.resolve*`
 * at it, and (as the Node docs say) does NOT change `dns.lookup`, which is what the OS resolver
 * path uses. So a name served only here is one `dns.lookup` cannot find, the same split a Cube's
 * new SSH host name shows while the OS resolver holds a cached NXDOMAIN.
 */
export interface DnsStub {
  /** Answer `name` with A records for `address`. Until this is called the name is NXDOMAIN. */
  publish(name: string, address: string): void;
  /** Number of queries received, for any type. */
  queries(): number;
  /** Restore the resolver's servers and stop the stub. */
  close(): Promise<void>;
}

export async function startDnsStub(): Promise<DnsStub> {
  const records = new Map<string, string>();
  let count = 0;
  const socket = createSocket("udp4");
  socket.on("message", (msg, rinfo) => {
    count++;
    // Header is 12 bytes; the question is labels, a zero byte, then QTYPE and QCLASS.
    const labels: string[] = [];
    let i = 12;
    while (msg[i] !== 0) {
      const len = msg[i] as number;
      labels.push(msg.subarray(i + 1, i + 1 + len).toString("ascii"));
      i += len + 1;
    }
    const questionEnd = i + 1 + 4;
    const qtype = msg.readUInt16BE(i + 1);
    const address = records.get(labels.join(".").toLowerCase());
    const question = msg.subarray(12, questionEnd);
    const header = Buffer.alloc(12);
    msg.copy(header, 0, 0, 2); // the query id
    const answers: Buffer[] = [];
    let rcode = 0;
    if (address === undefined) {
      rcode = 3; // NXDOMAIN
    } else if (qtype === 1) {
      const rr = Buffer.alloc(16);
      rr.writeUInt16BE(0xc00c, 0); // pointer to the name at offset 12
      rr.writeUInt16BE(1, 2); // A
      rr.writeUInt16BE(1, 4); // IN
      rr.writeUInt32BE(0, 6); // ttl
      rr.writeUInt16BE(4, 10);
      for (const [n, part] of address.split(".").entries()) rr.writeUInt8(Number(part), 12 + n);
      answers.push(rr);
    }
    header.writeUInt16BE(0x8180 | rcode, 2); // response, recursion desired and available
    header.writeUInt16BE(1, 4);
    header.writeUInt16BE(answers.length, 6);
    socket.send(Buffer.concat([header, question, ...answers]), rinfo.port, rinfo.address);
  });
  await new Promise<void>((resolve) => socket.bind(0, "127.0.0.1", resolve));
  const { port } = socket.address();
  const previous = dns.getServers();
  dns.setServers([`127.0.0.1:${port}`]);
  return {
    publish(name, address) {
      records.set(name.toLowerCase(), address);
    },
    queries: () => count,
    close() {
      dns.setServers(previous);
      return new Promise<void>((resolve) => socket.close(() => resolve()));
    },
  };
}
