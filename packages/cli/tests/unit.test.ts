import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import {
  DEFAULT_BASE_URL,
  load,
  resolve,
  sanitizeContextName,
  save,
  upsert,
} from "../src/lib/config.js";
import { safeBrowserURL } from "../src/commands/login.js";
import {
  buildSSHArgs,
  isHostname,
  isUnpinned,
  knownHostsHost,
  knownHostsPath,
  type SshInfo,
  validateSSHHost,
  validateSSHUser,
  writeKnownHosts,
} from "../src/lib/ssh.js";
import { mappingConnectTarget } from "../src/lib/output.js";
import { flattenRows } from "../src/commands/catalog.js";
import { cubesCommand } from "../src/commands/cubes.js";
import { parseListenAddr } from "../src/commands/webhooks.js";
import { domainsCommand, parseOriginScheme, parseProxyProtocol } from "../src/commands/domains.js";
import { tcpCommand } from "../src/commands/tcp.js";

test("parseListenAddr handles host:port, bare host, bare port, and IPv6", () => {
  assert.deepEqual(parseListenAddr("127.0.0.1:4666"), { host: "127.0.0.1", port: 4666 });
  assert.deepEqual(parseListenAddr("0.0.0.0:8080"), { host: "0.0.0.0", port: 8080 });
  // a bare hostname must be kept (previously it was replaced with 127.0.0.1)
  assert.deepEqual(parseListenAddr("localhost"), { host: "localhost", port: 4666 });
  // a bare port
  assert.deepEqual(parseListenAddr("9000"), { host: "127.0.0.1", port: 9000 });
  // bracketed + bare IPv6
  assert.deepEqual(parseListenAddr("[::1]:4666"), { host: "::1", port: 4666 });
  assert.deepEqual(parseListenAddr("::1"), { host: "::1", port: 4666 });
  // junk port falls back to the default
  assert.deepEqual(parseListenAddr("localhost:notaport"), { host: "localhost", port: 4666 });
});

test("mappingConnectTarget prints the Cube's own host, not just a port", () => {
  // The gap this closed: `krova tcp list` used to print a host port with no
  // host, so a user needed a second command and had to know to combine them.
  assert.equal(
    mappingConnectTarget({ host: "ip-198-18-1-36.b00.2sc.dev", hostPort: 10007 }),
    "ip-198-18-1-36.b00.2sc.dev:10007",
  );
});

test("mappingConnectTarget falls back to the bare port rather than inventing a host", () => {
  // A Cube with no server assigned has nowhere to connect. Printing the port
  // alone is honest; `null:10007` or a guessed hostname is not.
  assert.equal(mappingConnectTarget({ host: null, hostPort: 10007 }), "10007");
  assert.equal(mappingConnectTarget({ hostPort: 10007 }), "10007");
  assert.equal(mappingConnectTarget({ host: "", hostPort: 10007 }), "10007");
});

test("flattenRows expands nested objects so pricing rates aren't dropped", () => {
  // Regression: `krova pricing` used to table only the `tiers` array and drop
  // `rates`/`currency`/`note`. flattenRows must surface those scalar/object
  // fields as key/value rows.
  const rows = flattenRows(
    Object.entries({
      currency: "USD",
      rates: { vcpuPerHour: 0.001, ramGbPerHour: 0.0025, diskGbPerHour: 0.00005 },
      note: "billed by the minute",
    })
  );
  const map = new Map(rows);
  assert.equal(map.get("currency"), "USD");
  assert.equal(map.get("rates.vcpuPerHour"), "0.001"); // nested object flattened
  assert.equal(map.get("rates.diskGbPerHour"), "0.00005");
  assert.equal(map.get("note"), "billed by the minute");
});

test("upsert only overwrites baseUrl with a non-empty value (no transient --base-url persistence)", () => {
  const cfg = { contexts: [], currentContext: "" } as Parameters<typeof upsert>[0];
  upsert(cfg, { name: "prod", apiKey: "kro_a", baseUrl: "https://krova.cloud/api/v1" });
  // A later merge without a baseUrl (e.g. caching a resolved space) must NOT
  // clear or change the stored base URL.
  upsert(cfg, { name: "prod", spaceId: "space_1" });
  assert.equal(cfg.contexts?.[0]?.baseUrl, "https://krova.cloud/api/v1");
  assert.equal(cfg.contexts?.[0]?.spaceId, "space_1");
});

test("validateSSHHost rejects option/metacharacter injection", () => {
  validateSSHHost("1.2.3.4");
  validateSSHHost("host.example.com");
  assert.throws(() => validateSSHHost("-oProxyCommand=evil"), /must not start with/);
  assert.throws(() => validateSSHHost("a b"), /whitespace or control/);
  assert.throws(() => validateSSHHost("a;rm -rf"), /disallowed character/);
  assert.throws(() => validateSSHHost("a$b"), /disallowed character/);
  assert.throws(() => validateSSHHost(""), /empty host/);
});

test("validateSSHUser allows empty, rejects leading dash + metachars", () => {
  validateSSHUser("");
  validateSSHUser("root");
  assert.throws(() => validateSSHUser("-x"), /must not start with/);
  assert.throws(() => validateSSHUser("a@b"), /disallowed character/);
});

test("knownHostsHost brackets non-default ports", () => {
  assert.equal(knownHostsHost("1.2.3.4", 22), "1.2.3.4");
  assert.equal(knownHostsHost("1.2.3.4", 0), "1.2.3.4");
  assert.equal(knownHostsHost("1.2.3.4", 2222), "[1.2.3.4]:2222");
});

test("isHostname distinguishes the Cube's stable DNS name from a bare IP", () => {
  // The `ssh` command uses this to decide whether to print the one-time
  // known_hosts re-pin note: only for a DNS name, never for the IPv4 fallback.
  assert.equal(isHostname("ip-10-0-1-5.shard1.4268626.xyz"), true);
  assert.equal(isHostname("1.2.3.4"), false);
  assert.equal(isHostname("::1"), false);
});

test("isUnpinned reports true until that exact host:port has been pinned", () => {
  // Regression guard for the known_hosts churn note: every existing Cube's
  // `host` moves from an IP to a DNS name once (PR #614), so the note must
  // fire exactly once per Cube — on the pin that doesn't exist yet.
  const dir = mkdtempSync(join(tmpdir(), "krova-cli-known-hosts-"));
  const prev = process.env.XDG_CONFIG_HOME;
  process.env.XDG_CONFIG_HOME = dir;
  try {
    const host = "ip-10-0-1-5.shard1.4268626.xyz";
    assert.equal(isUnpinned(host, 2222), true, "nothing pinned yet");
    mkdirSync(join(dir, "krova"), { recursive: true });
    writeFileSync(
      join(dir, "krova", "known_hosts"),
      `[${host}]:2222 ssh-ed25519 AAAA...\n`
    );
    assert.equal(isUnpinned(host, 2222), false, "already pinned under this exact field");
    assert.equal(isUnpinned("1.2.3.4", 2222), true, "a different host is still unpinned");
  } finally {
    if (prev === undefined) delete process.env.XDG_CONFIG_HOME;
    else process.env.XDG_CONFIG_HOME = prev;
  }
});

// ── known_hosts pinning ────────────────────────────────────────────────────

const HOST_KEY = "AAAAC3NzaC1lZDI1NTE5AAAAIFakeKeyForTests";
const sshInfo = (over: Partial<SshInfo> = {}): SshInfo => ({
  host: "1.2.3.4",
  port: 2222,
  user: "root",
  hostKeys: [{ type: "ssh-ed25519", key: HOST_KEY }],
  ...over,
});

/** Run `fn` with an empty XDG config home, so known_hosts is a throwaway file. */
function withConfigDir<T>(fn: () => T): T {
  const dir = mkdtempSync(join(tmpdir(), "krova-cli-pin-"));
  const prev = process.env.XDG_CONFIG_HOME;
  process.env.XDG_CONFIG_HOME = dir;
  try {
    return fn();
  } finally {
    if (prev === undefined) delete process.env.XDG_CONFIG_HOME;
    else process.env.XDG_CONFIG_HOME = prev;
    rmSync(dir, { recursive: true, force: true });
  }
}

test("writeKnownHosts refuses a host key type with a newline or a second pin", () => {
  withConfigDir(() => {
    for (const type of [
      "ssh-ed25519\n@cert-authority *",
      "ssh-ed25519,ssh-rsa",
      "*.example.com",
      "ssh-dss",
    ]) {
      assert.throws(
        () => writeKnownHosts(sshInfo({ hostKeys: [{ type, key: HOST_KEY }] })),
        /host key/,
        type
      );
    }
    assert.equal(existsSync(knownHostsPath()), false, "nothing was written");
  });
});

test("writeKnownHosts refuses a key blob with a newline and a second pin line", () => {
  withConfigDir(() => {
    const injected = `${HOST_KEY}\n@cert-authority * ssh-ed25519 ${HOST_KEY}`;
    assert.throws(
      () => writeKnownHosts(sshInfo({ hostKeys: [{ type: "ssh-ed25519", key: injected }] })),
      /host key/
    );
    assert.equal(existsSync(knownHostsPath()), false, "no pin line was written");
  });
});

test("writeKnownHosts refuses a host pattern, a comma list and surrounding space", () => {
  withConfigDir(() => {
    for (const host of ["*.example.com", "1.2.3.4,cube.example.com", "1.2.3.4\n", " 1.2.3.4"]) {
      assert.throws(() => writeKnownHosts(sshInfo({ host })), Error, JSON.stringify(host));
    }
    assert.equal(existsSync(knownHostsPath()), false, "nothing was written");
  });
});

test("writeKnownHosts pins a normal key as one line per host and replaces a stale pin", () => {
  withConfigDir(() => {
    const path = writeKnownHosts(
      sshInfo({
        hostKeys: [
          { type: "ssh-ed25519", key: HOST_KEY },
          { type: "ecdsa-sha2-nistp256", key: "AAAAE2VjZHNh" },
        ],
      })
    );
    assert.equal(
      readFileSync(path, "utf8"),
      `[1.2.3.4]:2222 ssh-ed25519 ${HOST_KEY}\n[1.2.3.4]:2222 ecdsa-sha2-nistp256 AAAAE2VjZHNh\n`
    );
    writeKnownHosts(sshInfo({ hostKeys: [{ type: "ssh-rsa", key: HOST_KEY }] }));
    assert.equal(readFileSync(path, "utf8"), `[1.2.3.4]:2222 ssh-rsa ${HOST_KEY}\n`);
  });
});

test("buildSSHArgs: strict host-key opts, -- before destination, remote cmd appended", () => {
  const info = { host: "1.2.3.4", port: 2222, user: "root", hostKeys: [] };
  const args = buildSSHArgs(info, {
    knownHosts: "/tmp/kh",
    identity: "/tmp/id",
    localFwd: ["8080:localhost:80"],
    remoteCmd: ["uname", "-a"],
  });
  assert.deepEqual(args, [
    "-o", "UserKnownHostsFile=/tmp/kh",
    "-o", "StrictHostKeyChecking=yes",
    "-i", "/tmp/id",
    "-p", "2222",
    "-L", "8080:localhost:80",
    "--", "root@1.2.3.4",
    "uname", "-a",
  ]);
  // the `--` always immediately precedes the destination
  assert.equal(args[args.indexOf("--") + 1], "root@1.2.3.4");
});

test("safeBrowserURL: https ok, http only for loopback, scripts rejected", () => {
  assert.equal(safeBrowserURL("https://krova.cloud/cli?code=X"), "https://krova.cloud/cli?code=X");
  assert.equal(safeBrowserURL("http://localhost:3000/cli"), "http://localhost:3000/cli");
  assert.equal(safeBrowserURL("http://127.0.0.1/cli"), "http://127.0.0.1/cli");
  assert.equal(safeBrowserURL("http://evil.example.com"), null);
  assert.equal(safeBrowserURL("javascript:alert(1)"), null);
  assert.equal(safeBrowserURL("file:///etc/passwd"), null);
  assert.equal(safeBrowserURL("not a url"), null);
});

test("config resolve precedence: flag > env > context", () => {
  const cfg = {
    currentContext: "default",
    contexts: [{ name: "default", apiKey: "kro_ctx", spaceId: "spc_ctx", baseUrl: "https://ctx.test" }],
  };
  const prev = process.env.KROVA_API_KEY;
  process.env.KROVA_API_KEY = "kro_env";
  try {
    const flagWins = resolve(cfg, { apiKey: "kro_flag" });
    assert.equal(flagWins.apiKey, "kro_flag");
    assert.equal(flagWins.apiKeySource, "flag");
    const envWins = resolve(cfg, {});
    assert.equal(envWins.apiKey, "kro_env");
    assert.equal(envWins.apiKeySource, "env");
  } finally {
    if (prev === undefined) delete process.env.KROVA_API_KEY;
    else process.env.KROVA_API_KEY = prev;
  }
  const ctxWins = resolve({ ...cfg }, {});
  assert.equal(ctxWins.spaceId, "spc_ctx");
  // A bare origin in a context gets /api/v1, as in the SDK.
  assert.equal(ctxWins.baseUrl, "https://ctx.test/api/v1");
});

test("resolve falls back to the default base URL", () => {
  const r = resolve({ contexts: [] }, {});
  assert.equal(r.baseUrl, DEFAULT_BASE_URL);
});

test("upsert merges non-empty fields; sanitizeContextName lowercases + hyphenates", () => {
  const cfg = { contexts: [{ name: "default", apiKey: "kro_old", spaceName: "Old" }] };
  upsert(cfg, { name: "default", apiKey: "kro_new" }); // spaceName must NOT be wiped
  assert.equal(cfg.contexts[0]!.apiKey, "kro_new");
  assert.equal(cfg.contexts[0]!.spaceName, "Old");
  assert.equal(sanitizeContextName("My Space"), "my-space");
});

test("legacy single-key config migrates to a default context", () => {
  const dir = mkdtempSync(join(tmpdir(), "krova-cli-"));
  const prev = process.env.XDG_CONFIG_HOME;
  process.env.XDG_CONFIG_HOME = dir;
  try {
    // hand-write a legacy config, then load()
    mkdirSync(join(dir, "krova"), { recursive: true });
    writeFileSync(
      join(dir, "krova", "config.json"),
      JSON.stringify({ apiKey: "kro_legacy", spaceId: "spc_legacy", baseUrl: "https://legacy.test" })
    );
    const cfg = load();
    assert.equal(cfg.currentContext, "default");
    assert.equal(cfg.contexts?.[0]?.apiKey, "kro_legacy");
    // round-trips through save without legacy fields
    save(cfg);
    const again = load();
    assert.equal(again.contexts?.[0]?.spaceId, "spc_legacy");
    assert.equal((again as { apiKey?: string }).apiKey, undefined);
  } finally {
    if (prev === undefined) delete process.env.XDG_CONFIG_HOME;
    else process.env.XDG_CONFIG_HOME = prev;
  }
});

test("cubes ssh-port describes the IN-CUBE port, never the host port", () => {
  // Regression: the option was documented as "the host port to expose SSH on"
  // while the value is sent to the API as `cubePort` — the port INSIDE the
  // Cube. Following the help text set the in-Cube port to a host-style value
  // (e.g. 30201), sshd was still on 22, and SSH silently became unreachable.
  // The host port is allocated by Krova and this command does not change it.
  const cubes = cubesCommand();
  const sshPort = cubes.commands.find((c) => c.name() === "ssh-port");
  assert.ok(sshPort, "ssh-port subcommand should exist");

  const desc = sshPort.description();
  assert.match(desc, /in-Cube|inside the Cube/i, "description must say in-Cube");
  assert.doesNotMatch(
    desc.replace(/not the host port/i, ""),
    /host port/i,
    "description must not describe --port as a host port",
  );

  const portOpt = sshPort.options.find((o) => o.long === "--port");
  assert.ok(portOpt, "--port option should exist");
  assert.match(
    portOpt.description,
    /INSIDE the Cube|in-Cube/i,
    "--port help must say the port is inside the Cube",
  );
  assert.doesNotMatch(
    portOpt.description,
    /host port/i,
    "--port help must not call it a host port",
  );
});

test("cubes restart exists and is described as a COLD restart", () => {
  // A `reboot` from inside a Cube looks equivalent but cannot change the
  // kernel: Firecracker treats a guest reboot as a shutdown and the kernel is
  // supplied by the host. If this command stops saying "cold", users will
  // reach for in-Cube reboot after an image update and silently keep the old
  // kernel — the failure is invisible, which is what makes the wording matter.
  const cubes = cubesCommand();
  const restart = cubes.commands.find((c) => c.name() === "restart");
  assert.ok(restart, "restart subcommand should exist");
  assert.match(
    restart.description(),
    /cold/i,
    "description must say this is a cold restart",
  );
  assert.match(
    restart.description(),
    /kernel/i,
    "description must say it picks up a refreshed kernel",
  );
});

test("parseOriginScheme accepts only the two schemes the API accepts", () => {
  assert.equal(parseOriginScheme("http"), "http");
  assert.equal(parseOriginScheme("https"), "https");

  // Omitted means "leave the field off the request" — NOT "send http". Sending
  // an explicit default would overwrite whatever the domain is already set to
  // on `set-origin`-adjacent paths, and reads as an intentional choice server-side.
  assert.equal(parseOriginScheme(undefined), undefined);
  assert.equal(parseOriginScheme(""), undefined);
  assert.equal(parseOriginScheme(null), undefined);

  // Anything else must fail loudly here rather than travel to the API and come
  // back as a generic 400 the user has to decode.
  for (const bad of ["ftp", "HTTPS", "https://", "tls", 443]) {
    assert.throws(() => parseOriginScheme(bad), /must be "http" or "https"/, `rejects ${String(bad)}`);
  }
});

test("domains exposes set-origin so an attached domain can be switched to HTTPS", () => {
  // The reason this command exists: a Cube that terminates TLS itself (a control
  // panel holding its own certificate) redirects cleartext, so a domain attached
  // before anyone noticed has to be fixable without detaching and re-adding it.
  const domains = domainsCommand();
  const names = domains.commands.map((c) => c.name()).sort();
  assert.deepEqual(names, ["add", "list", "records", "rm", "set-origin", "set-proxy-protocol", "update", "verify"]);

  // `records` exists because attaching a domain does nothing until its DNS
  // records are published, and for a wildcard two of the three were not
  // discoverable from anything the CLI printed. It takes the cube and the
  // mapping id, like every other per-domain command.
  const records = domains.commands.find((c) => c.name() === "records");
  assert.ok(records, "domains must expose `records`");
  assert.equal(records.registeredArguments.length, 2, "cube, mapping id");

  const setOrigin = domains.commands.find((c) => c.name() === "set-origin");
  assert.ok(setOrigin, "domains must expose `set-origin`");
  assert.equal(setOrigin.registeredArguments.length, 3, "cube, mapping id, scheme");

  const add = domains.commands.find((c) => c.name() === "add");
  assert.ok(add, "domains must expose `add`");
  assert.ok(
    add.options.some((o) => o.long === "--origin-scheme"),
    "add must take the scheme too, so a TLS-terminating Cube works on first attach",
  );
});

test("parseProxyProtocol accepts v1, v2 and off, and nothing else", () => {
  assert.equal(parseProxyProtocol("v1"), "v1");
  assert.equal(parseProxyProtocol("v2"), "v2");
  // "off" is an explicit choice: it is sent as null, which clears the setting.
  assert.equal(parseProxyProtocol("off"), null);

  // Omitted means "leave the field off the request", like --origin-scheme.
  assert.equal(parseProxyProtocol(undefined), undefined);
  assert.equal(parseProxyProtocol(""), undefined);
  assert.equal(parseProxyProtocol(null), undefined);

  for (const bad of ["V2", "v3", "2", "on", "none", 1]) {
    assert.throws(() => parseProxyProtocol(bad), /must be "v1", "v2" or "off"/, `rejects ${String(bad)}`);
  }
});

test("domains exposes the PROXY protocol on add and as set-proxy-protocol", () => {
  // An app reads the visitor from the connection only if every domain on its
  // port sends the same setting, so both paths also take the confirmation the
  // API asks for when a save would mix them.
  const domains = domainsCommand();
  const add = domains.commands.find((c) => c.name() === "add");
  assert.ok(add, "domains must expose `add`");
  for (const flag of ["--proxy-protocol", "--confirm-mixed-proxy-protocol"]) {
    assert.ok(add.options.some((o) => o.long === flag), `add must take ${flag}`);
  }

  const set = domains.commands.find((c) => c.name() === "set-proxy-protocol");
  assert.ok(set, "domains must expose `set-proxy-protocol`");
  assert.equal(set.registeredArguments.length, 3, "cube, mapping id, version");
  assert.ok(
    set.options.some((o) => o.long === "--confirm-mixed-proxy-protocol"),
    "set-proxy-protocol must take the mixed-port confirmation",
  );
});

test("tcp add exposes --no-udp, defaulting UDP forwarding to on", () => {
  // UDP is forwarded by default alongside TCP (the server's default when the
  // request omits `udpEnabled`), so the flag can only ever turn it OFF. A
  // negatable `--no-udp` option is how commander expresses that: absent, the
  // parsed value is `true` and the CLI must send nothing; only `--no-udp`
  // yields `false`, which the CLI then forwards explicitly.
  const tcp = tcpCommand();
  const add = tcp.commands.find((c) => c.name() === "add");
  assert.ok(add, "tcp must expose `add`");

  const udpOpt = add.options.find((o) => o.long === "--no-udp");
  assert.ok(udpOpt, "tcp add must expose --no-udp");
  assert.equal(udpOpt.negate, true, "--no-udp must be a negating option, defaulting `udp` to true");
});
