import assert from "node:assert/strict";
import { after, before, test } from "node:test";

import { json, type MockApi, runCli, startMockApi } from "./helpers/mock-api.js";

const SECRET = "a".repeat(64);
const ENDPOINT = {
  id: "wh_1",
  url: "https://example.com/hook",
  events: ["cube.running", "cube.stopped"],
  enabled: true,
  createdAt: "2026-12-04T10:00:00.000Z",
  updatedAt: "2026-12-04T11:00:00.000Z",
};
const DELIVERY = {
  id: "dl_1",
  event: "cube.running",
  status: "delivered",
  attempts: 1,
  lastAttemptAt: "2026-12-04T10:05:00.000Z",
  responseStatus: 200,
  createdAt: "2026-12-04T10:04:00.000Z",
};

let api: MockApi;
let calls: { method?: string; url?: string; body: unknown }[];

before(async () => {
  api = await startMockApi();
  api.on((req, res, body) => {
    const url = new URL(req.url ?? "", "http://x");
    const path = url.pathname.replace("/api/v1", "");
    calls.push({ method: req.method, url: path + url.search, body: body ? JSON.parse(body) : undefined });
    if (req.method === "GET" && path === "/spaces/space_1/webhooks") {
      return json(res, 200, { webhooks: [{ ...ENDPOINT, description: undefined }] });
    }
    if (req.method === "POST" && path === "/spaces/space_1/webhooks") {
      const input = JSON.parse(body) as { url: string; events: string[]; description?: string };
      return json(res, 201, { webhook: { ...ENDPOINT, ...input, description: input.description ?? null, secret: SECRET } });
    }
    if (req.method === "GET" && path === "/spaces/space_1/webhooks/wh_1") {
      return json(res, 200, { webhook: { ...ENDPOINT, description: "prod hook" } });
    }
    if (req.method === "DELETE" && path === "/spaces/space_1/webhooks/wh_1") {
      return json(res, 200, { success: true });
    }
    if (req.method === "GET" && path === "/spaces/space_1/webhooks/wh_1/deliveries") {
      return json(res, 200, { deliveries: [DELIVERY] });
    }
    json(res, 404, { error: `unexpected ${req.method} ${path}` });
  });
});

after(() => api.close());

const occurrences = (text: string, needle: string) => text.split(needle).length - 1;

test("`webhooks add` sends url, events and description, and prints the signing secret once", async () => {
  calls = [];
  const run = await runCli(api.baseUrl, [
    "webhooks", "add", "--url", "https://example.com/hook", "--events", "cube.running, cube.stopped", "--description", "prod hook",
  ]);
  assert.equal(run.code, 0, run.stderr);
  assert.deepEqual(calls[0]?.body, { url: "https://example.com/hook", events: ["cube.running", "cube.stopped"], description: "prod hook" });
  assert.match(run.stdout, /Created webhook wh_1 for https:\/\/example\.com\/hook/);
  assert.equal(occurrences(run.stdout, SECRET), 1, "the secret is shown exactly once");
  assert.equal(occurrences(run.stderr, SECRET), 0);
});

test("`webhooks add --json` prints { webhook, secret }", async () => {
  calls = [];
  const run = await runCli(api.baseUrl, ["webhooks", "add", "--url", "https://example.com/hook", "--events", "cube.running", "--json"]);
  assert.equal(run.code, 0, run.stderr);
  const out = JSON.parse(run.stdout) as { webhook: { id: string; url: string }; secret: string };
  assert.equal(out.secret, SECRET);
  assert.equal(out.webhook.id, "wh_1");
  assert.equal(out.webhook.url, "https://example.com/hook");
  assert.deepEqual(calls[0]?.body, { url: "https://example.com/hook", events: ["cube.running"] }, "no description key when none was given");
});

test("`webhooks add` refuses an empty --events list before any request", async () => {
  calls = [];
  const run = await runCli(api.baseUrl, ["webhooks", "add", "--url", "https://example.com/hook", "--events", " , "]);
  assert.equal(run.code, 1);
  assert.match(run.stderr, /--events must list at least one event/);
  assert.equal(calls.length, 0);
});

test("`webhooks add` shows the API's refusal and exits 1", async () => {
  calls = [];
  const bad = await startMockApi();
  bad.on((_req, res) => json(res, 400, { error: "events: unknown event" }));
  try {
    const run = await runCli(bad.baseUrl, ["webhooks", "add", "--url", "https://example.com/hook", "--events", "nope"]);
    assert.equal(run.code, 1);
    assert.match(run.stderr, /events: unknown event/);
    assert.equal(run.stdout.includes(SECRET), false);
  } finally {
    await bad.close();
  }
});

test("`webhooks list` prints a table, and --json prints the endpoints", async () => {
  calls = [];
  const table = await runCli(api.baseUrl, ["webhooks", "list"]);
  assert.equal(table.code, 0, table.stderr);
  assert.match(table.stdout, /wh_1/);
  assert.match(table.stdout, /https:\/\/example\.com\/hook/);
  assert.match(table.stdout, /cube\.running,cube\.stopped/);
  const asJson = await runCli(api.baseUrl, ["webhooks", "list", "--json"]);
  const list = JSON.parse(asJson.stdout) as { id: string }[];
  assert.deepEqual(list.map((w) => w.id), ["wh_1"]);
});

test("`webhooks get` shows one endpoint with its description, and --json prints it", async () => {
  calls = [];
  const text = await runCli(api.baseUrl, ["webhooks", "get", "wh_1"]);
  assert.equal(text.code, 0, text.stderr);
  assert.match(text.stdout, /prod hook/);
  assert.match(text.stdout, /Updated At/);
  const asJson = await runCli(api.baseUrl, ["webhooks", "get", "wh_1", "--json"]);
  assert.equal((JSON.parse(asJson.stdout) as { id: string }).id, "wh_1");
  assert.equal(calls[0]?.url, "/spaces/space_1/webhooks/wh_1");
});

test("`webhooks deliveries` sends the limit and prints the attempts", async () => {
  calls = [];
  const run = await runCli(api.baseUrl, ["webhooks", "deliveries", "wh_1", "--limit", "20"]);
  assert.equal(run.code, 0, run.stderr);
  assert.equal(calls[0]?.url, "/spaces/space_1/webhooks/wh_1/deliveries?limit=20");
  assert.match(run.stdout, /dl_1/);
  assert.match(run.stdout, /delivered/);
  const asJson = await runCli(api.baseUrl, ["webhooks", "deliveries", "wh_1", "--json"]);
  assert.equal((JSON.parse(asJson.stdout) as { id: string }[])[0]?.id, "dl_1");
});

test("`webhooks deliveries` refuses a --limit outside 1 to 100 before any request", async () => {
  calls = [];
  const run = await runCli(api.baseUrl, ["webhooks", "deliveries", "wh_1", "--limit", "101"]);
  assert.equal(run.code, 1);
  assert.match(run.stderr, /--limit must be an integer between 1 and 100/);
  assert.equal(calls.length, 0);
});

test("`webhooks rm --yes` deletes the endpoint", async () => {
  calls = [];
  const run = await runCli(api.baseUrl, ["webhooks", "rm", "wh_1", "--yes"]);
  assert.equal(run.code, 0, run.stderr);
  assert.equal(calls[0]?.method, "DELETE");
  assert.match(run.stdout, /Deleted webhook wh_1/);
});
