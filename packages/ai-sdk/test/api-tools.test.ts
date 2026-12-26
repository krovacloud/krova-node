import assert from "node:assert/strict";
import { test } from "node:test";

import { KrovaClient } from "@krovacloud/sdk";

import { createKrovaApiSandbox } from "../src/index.js";

// A stand-in for the exec and files API, given to the client as its `fetch`: the mint route, then
// the data routes of the documented contract. Nothing leaves the process.
const sent: { path: string; body: string }[] = [];
const json = (status: number, body: unknown) => Response.json(body, { status });
const fakeFetch = (async (input: string | URL | Request, init?: RequestInit) => {
  const url = new URL(input instanceof Request ? input.url : String(input));
  if (url.pathname.endsWith("/guest-access")) {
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

test("the tools run a command and write a file through the API", async () => {
  const { tools } = createKrovaApiSandbox({ krova: krova(), spaceId: "space_1", cubeId: "cube_1" });
  assert.match(tools.krova_run.description as string, /exec and files API/);
  const context = {} as never;
  const run = tools.krova_run.execute;
  const write = tools.krova_write_file.execute;
  assert.ok(run && write);
  const out = await run({ command: "make" }, context);
  assert.equal((out as { stdout: string }).stdout, "done");
  await write({ path: "a/b", content: "x", createParents: false }, context);
  assert.deepEqual(
    sent.map((c) => c.path),
    ["/exec", "/files/write"],
  );
  assert.equal((JSON.parse(String(sent[0]?.body)) as { timeoutMs: number }).timeoutMs, 120_000);
});
