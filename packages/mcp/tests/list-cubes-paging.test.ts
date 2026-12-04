import assert from "node:assert/strict";
import { createServer } from "node:http";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import { after, before, describe, it } from "node:test";

import { KrovaClient } from "@krovacloud/sdk";
import { z } from "zod";

import { runTool, TOOLS, type ToolContext } from "../src/tools.js";

/**
 * `list_cubes` and the API's page size. The API returns 10 Cubes a page unless
 * asked for more, so a tool that read one page told an agent that a Space with
 * 25 Cubes had 10. The default now returns every Cube; `page` and `limit` ask
 * for one page.
 */
const TOTAL = 250;
let server: Server;
let baseUrl = "";
let urls: string[] = [];

before(async () => {
  server = createServer((req, res) => {
    req.resume();
    req.on("end", () => {
      urls.push(req.url ?? "");
      const url = new URL(req.url ?? "", "http://x");
      const page = Math.max(1, Number(url.searchParams.get("page") ?? "1"));
      const limit = Math.min(100, Math.max(1, Number(url.searchParams.get("limit") ?? "10")));
      const start = (page - 1) * limit;
      const cubes = Array.from({ length: Math.max(0, Math.min(limit, TOTAL - start)) }, (_, i) => ({ id: `cube_${start + i + 1}` }));
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ cubes, pagination: { page, limit, total: TOTAL, totalPages: Math.ceil(TOTAL / limit) } }));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/v1`;
});

after(async () => {
  await new Promise<void>((resolve, reject) => server.close((err) => (err ? reject(err) : resolve())));
});

const tool = () => {
  const t = TOOLS.find((x) => x.name === "list_cubes");
  assert.ok(t);
  return t;
};
const ctx: ToolContext = { defaultSpaceId: undefined };
const client = () => new KrovaClient({ apiKey: "kro_test_key", baseUrl, maxRetries: 0 });
const textOf = (r: { content: { text: string }[] }) => JSON.parse(r.content[0]!.text) as Record<string, any>;

describe("list_cubes: paging", () => {
  it("returns every Cube across pages when no page or limit is given", async () => {
    urls = [];
    const result = await runTool(tool(), client(), { spaceId: "space_abc" }, ctx);
    assert.equal(result.isError, undefined);
    const body = textOf(result);
    assert.equal(body.cubes.length, TOTAL);
    assert.equal(body.cubes[TOTAL - 1].id, `cube_${TOTAL}`);
    assert.equal(urls.length, 3, "250 Cubes at 100 a page is three requests");
  });

  it("returns that one page, with its pagination, when page or limit is given", async () => {
    urls = [];
    const result = await runTool(tool(), client(), { spaceId: "space_abc", page: 2, limit: 20 }, ctx);
    const body = textOf(result);
    assert.equal(urls.length, 1);
    assert.deepEqual(new URL(urls[0]!, "http://x").searchParams.getAll("page"), ["2"]);
    assert.deepEqual(new URL(urls[0]!, "http://x").searchParams.getAll("limit"), ["20"]);
    assert.equal(body.cubes.length, 20);
    assert.equal(body.cubes[0].id, "cube_21");
    assert.equal(body.pagination.totalPages, 13);
  });

  it("keeps the label filter on every page", async () => {
    urls = [];
    await runTool(tool(), client(), { spaceId: "space_abc", labels: { team: "ml" } }, ctx);
    assert.equal(urls.length, 3);
    for (const u of urls) assert.deepEqual(new URL(u, "http://x").searchParams.getAll("label"), ["team=ml"]);
  });

  it("takes page from 1 and limit from 1 to 100, whole numbers only", () => {
    const schema = z.object({ page: tool().inputSchema.page!, limit: tool().inputSchema.limit! });
    assert.ok(schema.safeParse({ page: 1, limit: 100 }).success);
    assert.ok(schema.safeParse({}).success, "both are optional");
    for (const bad of [{ page: 0 }, { page: 1.5 }, { limit: 0 }, { limit: 101 }, { limit: 2.5 }]) {
      assert.ok(!schema.safeParse(bad).success, JSON.stringify(bad));
    }
  });

  it("stays read-only and says it lists every Cube", () => {
    assert.equal(tool().annotations.readOnlyHint, true);
    assert.match(tool().description, /every Cube/i);
  });
});
