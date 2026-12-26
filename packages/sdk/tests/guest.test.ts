import assert from "node:assert/strict";
import { after, beforeEach, describe, it } from "node:test";

import { KrovaClient, KrovaError } from "../src/index.js";
import { GuestRunTimeoutError, GuestUnavailableError, GuestUnknownOutcomeError } from "../src/index.js";
import { frame, type GuestStandIn, reply, startGuestStandIn, stream } from "./helpers/guest-fixture.js";

const stands: GuestStandIn[] = [];
let stand: GuestStandIn;

beforeEach(async () => {
  stand = await startGuestStandIn();
  stands.push(stand);
});
after(async () => {
  await Promise.all(stands.map((s) => s.close()));
});

const guest = () => new KrovaClient({ apiKey: "kro_test", baseUrl: stand.apiUrl, maxRetries: 0 }).guest("space_1", "cube_1");

describe("guest.run", () => {
  it("runs a command, sends the token and never the API key to the host", async () => {
    stand.on((req, res) => {
      const id = req.json().id;
      stream(res, [frame.start(id), frame.stdout("hi\n"), frame.ping(), frame.stderr("warn"), frame.exit(3)]);
    });
    const seen: string[] = [];
    const result = await guest().run(["echo", "hi"], {
      cwd: "/srv",
      env: { A: "1" },
      stdin: "in",
      onStdout: (t) => seen.push(t),
    });
    assert.equal(result.stdout, "hi\n");
    assert.equal(result.stderr, "warn");
    assert.equal(result.exitCode, 3);
    assert.equal(result.signal, undefined);
    assert.equal(result.truncated, false);
    assert.match(result.id, /^p[0-9a-f]{12}$/);
    assert.deepEqual(seen, ["hi\n"]);
    const [call] = stand.calls;
    assert.equal(call!.path, "/exec");
    assert.equal(call!.token, "v1.t1");
    assert.equal(call!.apiKey, undefined);
    assert.deepEqual(call!.json(), {
      id: result.id,
      command: ["echo", "hi"],
      cwd: "/srv",
      env: { A: "1" },
      stdin: Buffer.from("in").toString("base64"),
    });
  });

  it("reuses the token across calls", async () => {
    stand.on((req, res) => stream(res, [frame.start(req.json().id), frame.exit(0)]));
    const g = guest();
    await g.run("true");
    await g.run("true");
    assert.equal(stand.mints, 1);
  });

  it("reattaches by offset with a new token when the stream ends at the token's expiry", async () => {
    stand.on((req, res) => {
      if (req.path === "/exec") {
        stream(res, [frame.start(req.json().id), frame.stdout("ab"), frame.error("token_expired")]);
        return;
      }
      if (req.query.get("stream") === "stdout") stream(res, [frame.stdout("cd", 2), frame.exit(0)]);
      else stream(res, [frame.stderr("e"), frame.exit(0)]);
    });
    const result = await guest().run("sleep 600", { timeoutMs: 700_000 });
    assert.equal(result.stdout, "abcd");
    assert.equal(result.stderr, "e");
    assert.equal(result.exitCode, 0);
    assert.equal(stand.mints, 2);
    const out = stand.calls.find((c) => c.query.get("stream") === "stdout")!;
    assert.equal(out.path, `/processes/${result.id}/output`);
    assert.equal(out.query.get("offset"), "2");
    assert.equal(out.query.get("follow"), "1");
    assert.equal(out.token, "v1.t2");
  });

  it("never reports success for a stream that keeps ending without exit", async () => {
    stand.on((req, res) => {
      if (req.path === "/exec") stream(res, [frame.start(req.json().id), frame.stdout("half")]);
      else stream(res, []);
    });
    await assert.rejects(guest().run("make"), (err: unknown) => {
      assert.ok(err instanceof GuestUnknownOutcomeError);
      assert.equal(err.stdout, "half");
      assert.match(err.processId, /^p[0-9a-f]{12}$/);
      return true;
    });
  });

  it("maps a signal to a null exit code, as run over SSH does", async () => {
    stand.on((req, res) => stream(res, [frame.start(req.json().id), frame.exit(143, "TERM")]));
    const result = await guest().run("sleep 1");
    assert.equal(result.exitCode, null);
    assert.equal(result.signal, "SIGTERM");
  });

  it("rejects with a timeout error when the host killed the command at its limit", async () => {
    stand.on((req, res) => {
      const id = req.json().id;
      setTimeout(() => stream(res, [frame.start(id), frame.stdout("x"), frame.exit(137, "KILL")]), 40);
    });
    await assert.rejects(guest().run("sleep 9", { timeoutMs: 20 }), (err: unknown) => {
      assert.ok(err instanceof GuestRunTimeoutError);
      assert.equal(err.stdout, "x");
      return true;
    });
  });

  it("keeps only keepOutputBytes and says so, while onBytes sees everything", async () => {
    stand.on((req, res) => stream(res, [frame.start(req.json().id), frame.stdout("abcdef"), frame.exit(0)]));
    let seen = 0;
    const result = await guest().run("x", { keepOutputBytes: 4, onBytes: (_s, b) => (seen += b.length) });
    assert.equal(result.stdout, "abcd");
    assert.equal(result.truncated, true);
    assert.equal(seen, 6);
  });

  it("mints again once on 401, and attaches when the retried id already runs", async () => {
    stand.on((req, res) => {
      if (req.path === "/exec" && req.token === "v1.t1") reply(res, 401, { error: "invalid token", code: "invalid_token" });
      else if (req.path === "/exec") reply(res, 409, { error: "exists", code: "process_exists" });
      else stream(res, [frame.exit(0)]);
    });
    const result = await guest().run("true");
    assert.equal(result.exitCode, 0);
    assert.equal(stand.mints, 2);
  });

  it("does not attach to another process when the caller's own id exists", async () => {
    stand.on((_req, res) => reply(res, 409, { error: "exists", code: "process_exists" }));
    await assert.rejects(guest().run("true", { id: "p000000000001" }), (err: unknown) => {
      assert.ok(err instanceof KrovaError);
      assert.equal(err.code, "process_exists");
      return true;
    });
  });
});

describe("a host that does not know the outcome (504)", () => {
  const gone = { error: "may have run", code: "outcome_unknown" };

  it("reads the command by its id instead of failing or running it again", async () => {
    stand.on((req, res) => {
      if (req.path === "/exec") reply(res, 504, gone);
      else stream(res, [frame.exit(0)]);
    });
    const result = await guest().run("make");
    assert.equal(result.exitCode, 0);
    assert.equal(stand.calls.filter((c) => c.path === "/exec").length, 1);
    assert.equal(stand.mints, 2);
  });

  it("reports the outcome as unknown when the process cannot be found, also for a 504 with no body", async () => {
    for (const body of [gone, undefined]) {
      stand.on((req, res) => {
        if (req.path !== "/exec") reply(res, 404, { error: "not found", code: "not_found" });
        else if (body) reply(res, 504, body);
        else {
          res.writeHead(504);
          res.end();
        }
      });
      await assert.rejects(guest().run("make"), GuestUnknownOutcomeError);
    }
  });

  it("processes.start returns the process it did start", async () => {
    stand.on((req, res) => {
      if (req.method === "POST") reply(res, 504, gone);
      else reply(res, 200, { id: req.path.split("/")[2], pid: 9 });
    });
    const started = await guest().processes.start("serve");
    assert.equal(started.pid, 9);
    assert.equal(started.id, stand.calls[0]!.json().id);
  });

  it("a file call says outcome_unknown and is not sent twice", async () => {
    stand.on((_req, res) => reply(res, 504, gone));
    await assert.rejects(guest().files.move("a", "b"), { code: "outcome_unknown", status: 504 });
    assert.equal(stand.calls.length, 1);
  });
});

describe("guest availability", () => {
  for (const [name, answer] of [
    ["the API says exec_unavailable", { status: 409, body: { error: "not available", code: "exec_unavailable" } }],
    ["the route is not deployed", { status: 404, body: null, raw: "<html>404</html>" }],
  ] as const) {
    it(`throws a clear GuestUnavailableError when ${name}`, async () => {
      stand.mintAnswer = answer;
      await assert.rejects(guest().run("true"), (err: unknown) => {
        assert.ok(err instanceof GuestUnavailableError);
        assert.ok(err instanceof KrovaError);
        assert.equal(err.code, "exec_unavailable");
        assert.match(err.message, /SSH still works/);
        return true;
      });
      assert.equal(stand.calls.length, 0);
    });
  }

  it("passes other refusals through with their code", async () => {
    stand.mintAnswer = { status: 403, body: { error: "This credential may not run commands.", code: "exec_not_enabled_for_key" } };
    await assert.rejects(guest().files.stat("a"), { code: "exec_not_enabled_for_key", status: 403 });
    stand.mintAnswer = { status: 404, body: { error: "Cube not found" } };
    await assert.rejects(guest().files.stat("a"), (err: unknown) => !(err instanceof GuestUnavailableError));
  });

  it("is unavailable when the host has no gateway route", async () => {
    stand.on((_req, res) => {
      res.writeHead(502);
      res.end();
    });
    await assert.rejects(guest().files.stat("a"), GuestUnavailableError);
  });

  it("refuses a cleartext base URL to another host", async () => {
    stand.mintAnswer = { status: 200, body: { baseUrl: "http://example.invalid/x", token: "v1.x", expiresAt: new Date().toISOString() } };
    await assert.rejects(guest().files.stat("a"), /https/);
  });
});

describe("guest.processes", () => {
  it("starts, lists, gets, signals and removes", async () => {
    const record = { id: "p000000000001", pid: 7, name: "web", state: "running", exitCode: null, startedAt: "" };
    stand.on((req, res) => {
      if (req.path === "/processes" && req.method === "POST") reply(res, 201, { id: req.json().id, pid: 7 });
      else if (req.path === "/processes") reply(res, 200, { processes: [record] });
      else if (req.path.endsWith("/signal")) reply(res, 200, { sent: true });
      else if (req.method === "DELETE") {
        res.writeHead(204);
        res.end();
      } else reply(res, 200, record);
    });
    const g = guest();
    const started = await g.processes.start("serve", { name: "web" });
    assert.equal(started.pid, 7);
    assert.equal(stand.calls[0]!.json().name, "web");
    assert.deepEqual(await g.processes.list(), [record]);
    assert.deepEqual(await g.processes.get(record.id), record);
    assert.equal(await g.processes.signal(record.id, "TERM"), true);
    assert.deepEqual(stand.calls.at(-1)!.json(), { signal: "TERM" });
    await g.processes.remove(record.id);
    assert.equal(stand.calls.at(-1)!.method, "DELETE");
  });

  it("reads output once without follow, and returns the chunks with offsets", async () => {
    stand.on((_req, res) => stream(res, [frame.stdout("abc", 5)]));
    const chunks = [];
    for await (const c of guest().processes.output("p000000000001", { offset: 5 })) chunks.push(c);
    assert.deepEqual(chunks.map((c) => [Buffer.from(c.data).toString(), c.offset]), [["abc", 5]]);
    assert.equal(stand.calls.length, 1);
    assert.equal(stand.calls[0]!.query.get("follow"), "0");
  });

  it("refuses an id that is not a process id before any request", async () => {
    await assert.rejects(guest().processes.get("../x"), TypeError);
    assert.equal(stand.mints, 0);
  });
});

describe("guest.files", () => {
  it("writes one JSON line then the bytes, with a Content-Length", async () => {
    stand.on((_req, res) => reply(res, 200, { size: 3 }));
    await guest().files.write("a b", new Uint8Array([0, 10, 255]), { mode: 0o600, createParents: true });
    const [call] = stand.calls;
    const newline = call!.body.indexOf(10);
    assert.deepEqual(JSON.parse(call!.body.subarray(0, newline).toString()), { path: "a b", mode: 0o600, createParents: true });
    assert.deepEqual([...call!.body.subarray(newline + 1)], [0, 10, 255]);
  });

  it("reads bytes, lists, and sends each path in the body", async () => {
    const entry = { name: "f", kind: "file", sizeBytes: 1, modifiedAt: "2026-01-01T00:00:00Z", mode: 420, permissions: "0644" };
    stand.on((req, res) => {
      if (req.path === "/files/read") {
        res.writeHead(200, { "content-type": "application/octet-stream" });
        res.end(Buffer.from([1, 2]));
      } else if (req.path === "/files/list") reply(res, 200, { entries: [entry], truncated: false });
      else if (req.path === "/files/stat") reply(res, 200, entry);
      else {
        res.writeHead(204);
        res.end();
      }
    });
    const files = guest().files;
    assert.deepEqual([...(await files.read("x", { maxBytes: 2 }))], [1, 2]);
    assert.deepEqual(stand.calls[0]!.json(), { path: "x", length: 2 });
    assert.deepEqual(await files.list("d"), [entry]);
    assert.deepEqual(await files.stat("f"), entry);
    await files.mkdir("m", { createParents: true });
    await files.remove("r", { recursive: true });
    await files.move("a", "b");
    assert.deepEqual(stand.calls.slice(-3).map((c) => [c.path, c.json()]), [
      ["/files/mkdir", { path: "m", createParents: true }],
      ["/files/remove", { path: "r", recursive: true }],
      ["/files/move", { path: "a", to: "b" }],
    ]);
  });

  it("throws rather than returning part of a listing without maxEntries", async () => {
    stand.on((_req, res) => reply(res, 200, { entries: [], truncated: true }));
    await assert.rejects(guest().files.list("."), /maxEntries/);
    assert.deepEqual(await guest().files.list(".", { maxEntries: 5 }), []);
  });

  it("does not return a file whose download was cut", async () => {
    stand.on((_req, res) => {
      res.writeHead(200, { "content-type": "application/octet-stream" });
      res.write("abc", () => res.socket?.destroy());
    });
    await assert.rejects(guest().files.read("x"), { code: "guest_unreachable" });
  });
});
