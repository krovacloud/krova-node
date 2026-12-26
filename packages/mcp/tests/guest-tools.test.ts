import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { KrovaClient } from "@krovacloud/sdk";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";

import { loadConfig } from "../src/config.js";
import { GUEST_TOOLS } from "../src/guest-tools.js";
import { createServer } from "../src/server.js";

// A stand-in for the exec and files API, given to the client as its `fetch`: the mint route, then
// the data routes of the documented contract. Nothing leaves the process.
const sent: { path: string; body: string }[] = [];
let unavailable = false;
const json = (status: number, body: unknown) => Response.json(body, { status });
const fakeFetch = (async (input: string | URL | Request, init?: RequestInit) => {
  const url = new URL(input instanceof Request ? input.url : String(input));
  if (url.pathname.endsWith("/guest-access")) {
    if (unavailable) return json(409, { error: "no", code: "exec_unavailable" });
    return json(200, { baseUrl: "https://host.invalid/g", token: "v1.t", expiresAt: "" });
  }
  const path = url.pathname.slice(2);
  const body = init?.body ? String(Buffer.from(init.body as Uint8Array)) : "";
  sent.push({ path, body });
  if (path === "/exec") {
    const { id } = JSON.parse(body) as { id: string };
    const frames = [
      { type: "start", id, pid: 1 },
      { type: "stdout", data: Buffer.from("done").toString("base64"), offset: 0 },
      { type: "exit", exitCode: 0, signal: null },
    ];
    return new Response(frames.map((f) => `${JSON.stringify(f)}\n`).join(""));
  }
  if (path === "/files/write") return json(200, { size: 1 });
  if (path === "/files/stat") return json(200, { name: "f", kind: "file", sizeBytes: 1 });
  return new Response("x");
}) as typeof fetch;
const krova = () => new KrovaClient({ apiKey: "kro_test", fetch: fakeFetch, maxRetries: 0 });

async function connect(env: Record<string, string>) {
  const config = loadConfig({ KROVA_API_KEY: "kro_test", KROVA_SPACE_ID: "space_1", ...env });
  const server = createServer(krova(), config);
  const client = new Client({ name: "test", version: "1" });
  const [a, b] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(a), client.connect(b)]);
  return client;
}

const text = (r: unknown) => (r as { content: { text: string }[] }).content[0]!.text;

describe("exec and files API tools", () => {
  it("are listed only with KROVA_EXEC_API", async () => {
    const names = async (env: Record<string, string>) => (await (await connect(env)).listTools()).tools.map((t) => t.name);
    const off = await names({});
    const on = await names({ KROVA_EXEC_API: "1" });
    for (const tool of GUEST_TOOLS) {
      assert.ok(!off.includes(tool.name), tool.name);
      assert.ok(on.includes(tool.name), tool.name);
    }
    assert.equal(on.length, off.length + 5);
  });

  it("run a command and write and read a file", async () => {
    const client = await connect({ KROVA_EXEC_API: "1" });
    const run = await client.callTool({ name: "api_run_command", arguments: { cubeId: "cube_1", argv: ["true"] } });
    assert.match(text(run), /"stdout": ?"done"/);
    const written = await client.callTool({ name: "api_write_file", arguments: { cubeId: "cube_1", path: "f", content: "x" } });
    assert.match(text(written), /bytesWritten/);
    const read = await client.callTool({ name: "api_read_file", arguments: { cubeId: "cube_1", path: "f" } });
    assert.match(text(read), /"content": ?"x"/);
  });

  it("report that the API is not available", async () => {
    unavailable = true;
    const client = await connect({ KROVA_EXEC_API: "1" });
    const r = await client.callTool({ name: "api_list_files", arguments: { cubeId: "cube_1" } });
    unavailable = false;
    assert.equal(r.isError, true);
    assert.match(text(r), /SSH still works/);
  });
});
