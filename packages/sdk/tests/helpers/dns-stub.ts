import { createSocket } from "node:dgram";
import dns from "node:dns";
import { isIP } from "node:net";

/**
 * A tiny UDP DNS server on 127.0.0.1 for tests. `dns.setServers` points Node's `dns.resolve*`
 * at it, and (as the Node docs say) does NOT change `dns.lookup`, which is what the OS resolver
 * path uses. So a name served only here is one `dns.lookup` cannot find, the same split a Cube's
 * new SSH host name shows while the OS resolver holds a cached NXDOMAIN.
 *
 * A name with no record is NXDOMAIN. A name that has some records but none of the type asked for
 * (an AAAA-only name asked for its A record) is NODATA, as a real zone answers.
 */
export interface DnsStub {
  /** Answer `name` with an A record for `address` (IPv4). */
  publish(name: string, address: string): void;
  /** Answer `name` with an AAAA record for `address` (IPv6). */
  publish6(name: string, address: string): void;
  /** Remove every record of `name`: it is NXDOMAIN again. */
  unpublish(name: string): void;
  /** Answer the next query of `type` for `name` with SERVFAIL, as a flaky resolver does. */
  failOnce(name: string, type: "A" | "AAAA"): void;
  /** Number of queries received for `name`, of one type (`"A"` or `"AAAA"`) or all. */
  queries(name?: string, type?: "A" | "AAAA"): number;
  /** Restore the resolver's servers and stop the stub. */
  close(): Promise<void>;
}

function ipv6Bytes(address: string): Buffer {
  // Expand "::" and parse the groups; enough for the plain addresses tests use.
  const [head = "", tail = ""] = address.split("::");
  const left = head === "" ? [] : head.split(":");
  const right = tail === "" ? [] : tail.split(":");
  const groups = address.includes("::") ? [...left, ...Array(8 - left.length - right.length).fill("0"), ...right] : left;
  const out = Buffer.alloc(16);
  for (const [i, g] of groups.entries()) out.writeUInt16BE(Number.parseInt(g, 16), i * 2);
  return out;
}

export async function startDnsStub(): Promise<DnsStub> {
  const a = new Map<string, string>();
  const aaaa = new Map<string, string>();
  const failures = new Map<string, number>();
  const asked: { name: string; type: "A" | "AAAA" | "other" }[] = [];
  const socket = createSocket("udp4");
  socket.on("message", (msg, rinfo) => {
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
    const name = labels.join(".").toLowerCase();
    asked.push({ name, type: qtype === 1 ? "A" : qtype === 28 ? "AAAA" : "other" });
    const question = msg.subarray(12, questionEnd);
    const failureKey = `${name}:${qtype === 1 ? "A" : qtype === 28 ? "AAAA" : "other"}`;
    const failuresLeft = failures.get(failureKey) ?? 0;
    if (failuresLeft > 0) {
      failures.set(failureKey, failuresLeft - 1);
      const failed = Buffer.alloc(12);
      msg.copy(failed, 0, 0, 2); // the query id
      failed.writeUInt16BE(0x8182, 2); // response, recursion desired and available, SERVFAIL
      failed.writeUInt16BE(1, 4);
      socket.send(Buffer.concat([failed, question]), rinfo.port, rinfo.address);
      return;
    }
    const header = Buffer.alloc(12);
    msg.copy(header, 0, 0, 2); // the query id
    const answers: Buffer[] = [];
    let rcode = 0;
    const rdata = qtype === 1 ? a.get(name) : qtype === 28 ? aaaa.get(name) : undefined;
    if (!a.has(name) && !aaaa.has(name)) {
      rcode = 3; // NXDOMAIN
    } else if (rdata !== undefined) {
      const bytes = qtype === 1 ? Buffer.from(rdata.split(".").map(Number)) : ipv6Bytes(rdata);
      const rr = Buffer.alloc(12 + bytes.length);
      rr.writeUInt16BE(0xc00c, 0); // pointer to the name at offset 12
      rr.writeUInt16BE(qtype, 2);
      rr.writeUInt16BE(1, 4); // IN
      rr.writeUInt32BE(0, 6); // ttl
      rr.writeUInt16BE(bytes.length, 10);
      bytes.copy(rr, 12);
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
      if (isIP(address) !== 4) throw new Error(`not an IPv4 address: ${address}`);
      a.set(name.toLowerCase(), address);
    },
    publish6(name, address) {
      if (isIP(address) !== 6) throw new Error(`not an IPv6 address: ${address}`);
      aaaa.set(name.toLowerCase(), address);
    },
    unpublish(name) {
      a.delete(name.toLowerCase());
      aaaa.delete(name.toLowerCase());
    },
    failOnce(name, type) {
      const key = `${name.toLowerCase()}:${type}`;
      failures.set(key, (failures.get(key) ?? 0) + 1);
    },
    queries: (name, type) =>
      asked.filter((q) => (name === undefined || q.name === name.toLowerCase()) && (type === undefined || q.type === type)).length,
    close() {
      dns.setServers(previous);
      return new Promise<void>((resolve) => socket.close(() => resolve()));
    },
  };
}
