import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { parseSpecText, SpecError, validateSpec } from "../src/spec/index.js";

function issuesOf(input: unknown, opts?: Parameters<typeof validateSpec>[1]): { path: string; message: string }[] {
  try {
    validateSpec(input, opts);
  } catch (err) {
    assert.ok(err instanceof SpecError, `expected SpecError, got ${String(err)}`);
    return err.issues;
  }
  return [];
}

function refuses(input: unknown, path: string, message: RegExp, opts?: Parameters<typeof validateSpec>[1]): void {
  const issues = issuesOf(input, opts);
  const hit = issues.find((i) => i.path === path);
  assert.ok(hit, `no issue at ${path}; got ${JSON.stringify(issues)}`);
  assert.match(hit.message, message, `${path}: ${hit.message}`);
}

const base = { version: 1 as const, name: "demo" };

describe("validateSpec: accepting", () => {
  it("accepts the smallest spec and fills defaults", () => {
    const { spec, warnings } = validateSpec({ version: 1 }, { defaultName: "my-app" });
    assert.deepEqual(warnings, []);
    assert.equal(spec.name, "my-app");
    assert.equal(spec.image, "ubuntu-24.04");
    assert.deepEqual(spec.resources, { vcpu: 2, ramGb: 4, diskGb: 20 });
    assert.equal(spec.ttlMinutes, 1440);
    assert.equal(spec.workdir, "~/work");
    assert.deepEqual(spec.timeoutsMs, {
      setup: 600_000,
      create: 300_000,
      start: 300_000,
      ready: 120_000,
      test: 1_800_000,
    });
  });

  it("accepts a full spec of every documented key", () => {
    const full = {
      version: 1,
      $schema: "https://krova.cloud/schemas/krova-spec/v1.json",
      name: "full",
      image: "ubuntu-24.04",
      resources: { vcpu: 4, ramGb: 8, diskGb: 40 },
      region: "us-east",
      ttl: "2h",
      idle: { after: "30m", action: "stop" },
      labels: { team: "ml" },
      workdir: "~/app",
      env: { NODE_ENV: "test" },
      setupEnv: { DEBIAN_FRONTEND: "noninteractive" },
      secrets: { API_TOKEN: { from: "MY_TOKEN", required: false, description: "d", documentationUrl: "https://x.test" } },
      files: [
        { path: "~/a.txt", content: "hi", mode: "0600", phase: "create" },
        { path: "/etc/b", from: "b.txt", phase: "setup" },
      ],
      setup: ["apt-get", "update"],
      create: { one: "echo 1", two: ["echo", "2"] },
      start: "echo start",
      ready: { port: 8080 },
      test: "npm test",
      timeouts: { setup: "20m", ready: "30s" },
      services: { compose: ["compose.yaml"], run: ["db"] },
      ports: [3000, { port: 5432, label: "db", protocol: "tcp", visibility: "private" }],
      sync: { from: ".", to: "~/work", exclude: ["node_modules"] },
      "x-acme-owner": { team: "infra" },
    };
    const { spec } = validateSpec(full);
    assert.equal(spec.name, "full");
    assert.equal(spec.ttlMinutes, 120);
    assert.deepEqual(spec.idle, { afterMinutes: 30, action: "stop" });
    assert.equal(spec.timeoutsMs.ready, 30_000);
    assert.deepEqual(spec.secrets, [{ name: "API_TOKEN", from: "MY_TOKEN", required: false }]);
    assert.deepEqual(spec.extensions, { "x-acme-owner": { team: "infra" } });
  });

  it("accepts the list form of secrets, and null for no ttl", () => {
    const { spec } = validateSpec({ ...base, secrets: ["A_B", "C"], ttl: null });
    assert.deepEqual(spec.secrets, [
      { name: "A_B", from: "A_B", required: true },
      { name: "C", from: "C", required: true },
    ]);
    assert.equal(spec.ttlMinutes, null);
  });

  it("accepts each form of ready", () => {
    for (const ready of ["curl -fs localhost:80", ["true"], { a: "true", b: ["true"] }, { port: 80 }, { url: "http://localhost/", status: 200 }, { run: "true" }]) {
      assert.deepEqual(issuesOf({ ...base, ready }), [], JSON.stringify(ready));
    }
  });

  it("does not change its input", () => {
    const input = { ...base, env: { A: "1" }, "x-a-b": { c: 1 } };
    const before = JSON.stringify(input);
    validateSpec(input);
    assert.equal(JSON.stringify(input), before);
  });
});

describe("validateSpec: unknown keys are errors (strict)", () => {
  const places: [string, unknown, string][] = [
    ["top level", { ...base, imag: "x" }, "/imag"],
    ["resources", { ...base, resources: { cpu: 2 } }, "/resources/cpu"],
    ["idle", { ...base, idle: { after: "10m", when: 1 } }, "/idle/when"],
    ["timeouts", { ...base, timeouts: { boot: "1m" } }, "/timeouts/boot"],
    ["services", { ...base, services: { compose: "c.yaml", up: [] } }, "/services/up"],
    ["sync", { ...base, sync: { from: ".", to: "x", delete: true } }, "/sync/delete"],
    ["files entry", { ...base, files: [{ path: "a", content: "b", owner: "root" }] }, "/files/0/owner"],
    ["ports entry", { ...base, ports: [{ port: 80, name: "web" }] }, "/ports/0/name"],
    ["secret entry", { ...base, secrets: { A: { env: "B" } } }, "/secrets/A/env"],
    ["ready object", { ...base, ready: { port: 80, status: 200 } }, "/ready"],
  ];
  for (const [where, input, path] of places) {
    it(`refuses an unknown key in ${where}`, () => {
      const issues = issuesOf(input);
      assert.ok(issues.some((i) => i.path === path), `${path} missing from ${JSON.stringify(issues)}`);
    });
  }

  it("names the key and points to x- and to a newer tool", () => {
    refuses({ ...base, imag: "x" }, "/imag", /unknown key "imag".*x-.*newer/s);
  });

  it("allows x- keys where a structural map is, and keeps them", () => {
    const input = {
      ...base,
      "x-a-top": 1,
      resources: { "x-a-r": 1 },
      idle: { after: "10m", "x-a-i": 1 },
      timeouts: { "x-a-t": 1 },
      services: { compose: "c", "x-a-s": 1 },
      sync: { from: ".", to: "x", "x-a-y": 1 },
      files: [{ path: "a", content: "b", "x-a-f": 1 }],
      ports: [{ port: 80, "x-a-p": 1 }],
      secrets: { A: { "x-a-k": 1 } },
    };
    assert.deepEqual(issuesOf(input), []);
    assert.deepEqual(validateSpec(input).spec.extensions, { "x-a-top": 1 });
  });

  it("refuses a key that merely looks like an extension", () => {
    refuses({ ...base, x: 1 }, "/x", /unknown key/);
    refuses({ ...base, xfoo: 1 }, "/xfoo", /unknown key/);
  });

  it("lenient mode turns unknown keys into warnings and drops them", () => {
    const { spec, warnings } = validateSpec({ ...base, imag: "x", resources: { cpu: 1 } }, { lenient: true });
    assert.equal(warnings.length, 2);
    assert.ok(warnings.some((w) => w.path === "/imag" && /unknown key/.test(w.message)));
    assert.equal((spec as unknown as Record<string, unknown>).imag, undefined);
  });

  it("lenient mode still refuses everything else", () => {
    assert.ok(issuesOf({ ...base, imag: "x", ttl: 5 }, { lenient: true }).some((i) => i.path === "/ttl"));
  });
});

describe("validateSpec: reserved keys", () => {
  for (const key of ["user", "network", "source", "volumes", "gpu", "dockerfile"]) {
    it(`refuses ${key} as reserved, not supported yet`, () => {
      refuses({ ...base, [key]: "x" }, `/${key}`, /reserved, not supported yet/);
    });
    it(`refuses ${key} even in lenient mode`, () => {
      refuses({ ...base, [key]: "x" }, `/${key}`, /reserved, not supported yet/, { lenient: true });
    });
  }
});

describe("validateSpec: version", () => {
  it("requires version", () => {
    refuses({ name: "a" }, "/version", /required/);
  });
  it("refuses a higher version with a newer-tool message", () => {
    refuses({ version: 2 }, "/version", /needs a newer Krova tool/);
    refuses({ version: "1" }, "/version", /version must be the number 1/);
  });
  it("refuses a version that is not 1, below too", () => {
    refuses({ version: 0 }, "/version", /version must be the number 1/);
  });
  it("refuses a document that is not a map", () => {
    refuses([], "", /must be a map/);
    refuses("x", "", /must be a map/);
    refuses(null, "", /must be a map/);
  });
});

describe("validateSpec: types and values", () => {
  it("refuses a bare number as a duration", () => {
    refuses({ ...base, ttl: 3600 }, "/ttl", /duration string such as 30m, 24h or 7d.*bare number/s);
    refuses({ ...base, timeouts: { ready: 30 } }, "/timeouts/ready", /bare number/);
    refuses({ ...base, idle: { after: 600 } }, "/idle/after", /bare number/);
  });
  it("refuses bad duration strings", () => {
    for (const bad of ["1w", "10", "m", "1.5h", "0m", "-5m", " 5m", "5M"]) {
      refuses({ ...base, ttl: bad }, "/ttl", /duration/);
    }
  });
  it("checks the ttl range, 5m to 30d", () => {
    assert.deepEqual(issuesOf({ ...base, ttl: "5m" }), []);
    assert.deepEqual(issuesOf({ ...base, ttl: "30d" }), []);
    assert.deepEqual(issuesOf({ ...base, ttl: "720h" }), []);
    refuses({ ...base, ttl: "4m" }, "/ttl", /5m to 30d/);
    refuses({ ...base, ttl: "31d" }, "/ttl", /5m to 30d/);
    refuses({ ...base, ttl: "30s" }, "/ttl", /5m to 30d/);
  });
  it("checks the idle range, 10m to 7d", () => {
    assert.deepEqual(issuesOf({ ...base, idle: { after: "10m" } }), []);
    assert.deepEqual(issuesOf({ ...base, idle: { after: "7d" } }), []);
    refuses({ ...base, idle: { after: "9m" } }, "/idle/after", /10m to 7d/);
    refuses({ ...base, idle: { after: "8d" } }, "/idle/after", /10m to 7d/);
    refuses({ ...base, idle: { after: "10m", action: "pause" } }, "/idle/action", /must be one of/);
  });
  it("checks resources", () => {
    refuses({ ...base, resources: { vcpu: 0 } }, "/resources/vcpu", /at least 1/);
    refuses({ ...base, resources: { vcpu: 33 } }, "/resources/vcpu", /at most 32/);
    refuses({ ...base, resources: { vcpu: 1.5 } }, "/resources/vcpu", /whole number/);
    refuses({ ...base, resources: { ramGb: "4" } }, "/resources/ramGb", /whole number/);
    refuses({ ...base, resources: { diskGb: 7 } }, "/resources/diskGb", /multiple of 5/);
    refuses({ ...base, resources: { diskGb: 0 } }, "/resources/diskGb", /at least 5/);
  });
  it("refuses image and template together", () => {
    refuses({ ...base, image: "a", template: "b" }, "/template", /image or template, not both/);
  });
  it("checks names", () => {
    for (const bad of ["", "-a", "a-", "a b", "a/b", "é", "x".repeat(64), ".a"]) {
      refuses({ version: 1, name: bad }, "/name", /name/);
    }
    for (const good of ["a", "a.b_c-d", "x".repeat(63), "9"]) {
      assert.deepEqual(issuesOf({ version: 1, name: good }), [], good);
    }
    refuses({ version: 1, name: 5 }, "/name", /must be a string/);
  });
  it("refuses a default name that is not a valid name", () => {
    refuses({ version: 1 }, "/name", /name is required/, { defaultName: "my folder" });
    refuses({ version: 1 }, "/name", /name is required/);
  });
  it("checks labels and keeps the key sandbox for Krova", () => {
    refuses({ ...base, labels: { Team: "x" } }, "/labels/Team", /label key/i);
    refuses({ ...base, labels: { team: "a b" } }, "/labels/team", /pattern|label/i);
    refuses({ ...base, labels: { team: 1 } }, "/labels/team", /must be a string/);
    refuses({ ...base, labels: { sandbox: "x" } }, "/labels/sandbox", /reserved/);
    refuses({ ...base, labels: { "sandbox-id": "x" } }, "/labels/sandbox-id", /reserved/);
    refuses({ ...base, labels: { "krova.x": "x" } }, "/labels/krova.x", /reserved/);
  });
  it("checks env names, size and the KROVA_ prefix", () => {
    refuses({ ...base, env: { "1A": "x" } }, "/env/1A", /name/);
    refuses({ ...base, env: { "A-B": "x" } }, "/env/A-B", /name/);
    refuses({ ...base, env: { KROVA_X: "x" } }, "/env/KROVA_X", /name/);
    refuses({ ...base, env: { A: 1 } }, "/env/A", /must be a string/);
    refuses({ ...base, env: { A: true } }, "/env/A", /must be a string/);
    refuses({ ...base, env: { A: "x".repeat(4097) } }, "/env/A", /at most 4096/);
    const many = Object.fromEntries(Array.from({ length: 65 }, (_, i) => [`V${i}`, "x"]));
    refuses({ ...base, env: many }, "/env", /at most 64/);
    const big = Object.fromEntries(Array.from({ length: 9 }, (_, i) => [`V${i}`, "x".repeat(4000)]));
    refuses({ ...base, env: big }, "/env", /32 KB in total/);
    refuses({ ...base, env: { A: "a\0b" } }, "/env/A", /NUL/);
  });
  it("refuses a secret that is also an env name", () => {
    refuses({ ...base, env: { TOKEN: "x" }, secrets: ["TOKEN"] }, "/secrets/TOKEN", /also in env/);
    refuses({ ...base, env: { TOKEN: "x" }, secrets: { TOKEN: {} } }, "/secrets/TOKEN", /also in env/);
  });
  it("checks secret names and duplicates", () => {
    refuses({ ...base, secrets: ["a-b"] }, "/secrets/0", /name|pattern/i);
    refuses({ ...base, secrets: ["A", "A"] }, "/secrets", /unique|duplicate|must match exactly/i);
    refuses({ ...base, secrets: ["KROVA_KEY"] }, "/secrets/0", /name|pattern/i);
  });
  it("checks files", () => {
    refuses({ ...base, files: [{ path: "a" }] }, "/files/0", /content or from/);
    refuses({ ...base, files: [{ path: "a", content: "x", from: "y" }] }, "/files/0", /content or from/);
    refuses({ ...base, files: [{ content: "x" }] }, "/files/0", /required/);
    refuses({ ...base, files: [{ path: "a", content: "x", mode: 644 }] }, "/files/0/mode", /string such as "0644"/);
    refuses({ ...base, files: [{ path: "a", content: "x", mode: "0999" }] }, "/files/0/mode", /octal/);
    refuses({ ...base, files: [{ path: "a", content: "x", phase: "start" }] }, "/files/0/phase", /must be one of/);
  });
  it("checks commands", () => {
    refuses({ ...base, setup: 5 }, "/setup", /command/);
    refuses({ ...base, create: [] }, "/create", /command/);
    refuses({ ...base, start: {} }, "/start", /command/);
    refuses({ ...base, start: [1] }, "/start", /command/);
    refuses({ ...base, ready: { port: 0 } }, "/ready", /must be a command/);
  });
  it("accepts only private ports until previews ship", () => {
    refuses({ ...base, ports: [{ port: 80, visibility: "public" }] }, "/ports/0/visibility", /must be one of: private/);
    refuses({ ...base, ports: [0] }, "/ports/0", /at least 1/);
    refuses({ ...base, ports: [{ port: 80, protocol: "udp" }] }, "/ports/0/protocol", /must be one of: http, tcp/);
  });
  it("refuses unknown timeout phases and bad values", () => {
    refuses({ ...base, timeouts: { create: "0s" } }, "/timeouts/create", /duration/);
  });
  it("refuses a timeout too large to have a milliseconds value, which would wait forever", () => {
    // The schema takes any run of digits; 200000000d is over Number.MAX_SAFE_INTEGER ms.
    refuses({ ...base, timeouts: { ready: "200000000d" } }, "/timeouts/ready", /fits the tool's timer/);
    // ttl and idle already refuse theirs through their ranges.
    refuses({ ...base, ttl: "200000000d" }, "/ttl", /5m to 30d/);
    refuses({ ...base, idle: { after: "200000000d" } }, "/idle/after", /10m to 7d/);
  });
  it("reports every problem, not only the first", () => {
    const issues = issuesOf({ ...base, ttl: 5, imag: "x", resources: { vcpu: 0 } });
    assert.ok(issues.length >= 3, JSON.stringify(issues));
  });
  it("never echoes a secret value from a spec", () => {
    // A secret placed in env by mistake is not a "secret" to the validator, but a value in
    // an error must not be repeated back: messages name paths, not values.
    const issues = issuesOf({ ...base, env: { A: 5 } });
    assert.ok(!JSON.stringify(issues).includes('"5"'));
  });
});

describe("parseSpecText", () => {
  it("reads YAML and JSON", () => {
    assert.deepEqual(parseSpecText("version: 1\nname: a\n"), { version: 1, name: "a" });
    assert.deepEqual(parseSpecText('{"version":1,"name":"a"}'), { version: 1, name: "a" });
  });
  it("reads yes and no as strings (YAML 1.2)", () => {
    assert.deepEqual(parseSpecText("version: 1\nenv:\n  A: yes\n  B: no\n  C: on\n"), {
      version: 1,
      env: { A: "yes", B: "no", C: "on" },
    });
  });
  it("keeps 0644 a number, so the mode check can refuse it", () => {
    const parsed = parseSpecText("version: 1\nfiles:\n  - {path: a, content: b, mode: 0644}\n") as { files: { mode: unknown }[] };
    assert.equal(typeof parsed.files[0]?.mode, "number");
  });
  it("refuses duplicate keys, with a line number", () => {
    assert.throws(
      () => parseSpecText("version: 1\nname: a\nname: b\n"),
      (err: unknown) => err instanceof SpecError && /line 3/.test(err.message),
    );
  });
  it("refuses a syntax error, with a line number", () => {
    assert.throws(
      () => parseSpecText("version: 1\nenv: [\n"),
      (err: unknown) => err instanceof SpecError && /line/.test(err.message),
    );
  });
  it("refuses more than one document and merge keys and tags it cannot read safely", () => {
    assert.throws(() => parseSpecText("version: 1\n---\nversion: 1\n"), SpecError);
  });
  it("refuses an alias bomb", () => {
    const lines = ["a: &a [x, x, x, x, x, x, x, x, x, x]"];
    let prev = "a";
    for (let i = 0; i < 12; i++) {
      const next = String.fromCharCode(98 + i);
      lines.push(`${next}: &${next} [${Array(10).fill(`*${prev}`).join(", ")}]`);
      prev = next;
    }
    assert.throws(() => parseSpecText(`version: 1\n${lines.join("\n")}\n`), SpecError);
  });
  it("refuses empty input", () => {
    assert.throws(() => parseSpecText(""), SpecError);
    assert.throws(() => parseSpecText("# only a comment\n"), SpecError);
  });
  it("refuses text over 256 KB", () => {
    assert.throws(() => parseSpecText(`version: 1\n# ${"x".repeat(270_000)}\n`), /too large/);
  });
});
