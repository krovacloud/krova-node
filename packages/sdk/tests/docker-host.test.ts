import assert from "node:assert/strict";
import { describe, test } from "node:test";
import type { CubeSshInfo } from "../src/client.js";
import { buildDockerHost, defaultDockerAlias, dockerHost } from "../src/docker.js";
import { SshError } from "../src/ssh.js";

const KEY = "AAAAC3NzaC1lZDI1NTE5AAAAIFakeKeyForTests0123456789abcdefghij";
const info: CubeSshInfo = {
  host: "cube.example.test",
  port: 2222,
  user: "ubuntu",
  hostKeys: [{ type: "ssh-ed25519", key: KEY }],
};
const base = { knownHostsFile: "/home/me/.config/krova/docker/known_hosts" };

describe("buildDockerHost", () => {
  test("the URL names only an alias, so Docker's own ssh call picks everything else from the config", () => {
    const h = buildDockerHost(info, "cube_Abc123", base);
    assert.equal(h.alias, "krova-cube-abc123");
    assert.equal(h.url, "ssh://krova-cube-abc123");
    assert.equal(h.env, "DOCKER_HOST=ssh://krova-cube-abc123");
  });

  test("the ssh config entry has host, port, user, a pinned known_hosts file and strict checking", () => {
    const h = buildDockerHost(info, "cube_abc", { ...base, identityFile: "/home/me/.ssh/id_ed25519" });
    assert.equal(
      h.sshConfig,
      [
        "Host krova-cube-abc",
        "  HostName cube.example.test",
        "  Port 2222",
        "  User ubuntu",
        '  IdentityFile "/home/me/.ssh/id_ed25519"',
        "  IdentitiesOnly yes",
        '  UserKnownHostsFile "/home/me/.config/krova/docker/known_hosts"',
        "  StrictHostKeyChecking yes",
        "  ForwardAgent no",
        "",
      ].join("\n"),
    );
  });

  test("without an identity file the entry leaves key choice to ssh and its agent", () => {
    const h = buildDockerHost(info, "cube_abc", base);
    assert.doesNotMatch(h.sshConfig, /IdentityFile|IdentitiesOnly/);
  });

  test("known_hosts pins every host key, with [host]:port for a port other than 22", () => {
    const h = buildDockerHost(
      { ...info, hostKeys: [...info.hostKeys, { type: "ecdsa-sha2-nistp256", key: "AAAAE2VjZHNh" }] },
      "cube_abc",
      base,
    );
    assert.equal(
      h.knownHosts,
      `[cube.example.test]:2222 ssh-ed25519 ${KEY}\n[cube.example.test]:2222 ecdsa-sha2-nistp256 AAAAE2VjZHNh\n`,
    );
    const plain = buildDockerHost({ ...info, port: 22 }, "cube_abc", base);
    assert.match(plain.knownHosts, /^cube\.example\.test ssh-ed25519 /);
  });

  test("a Cube with no pinned host keys is refused: strict checking would have nothing to check against", () => {
    assert.throws(
      () => buildDockerHost({ ...info, hostKeys: [] }, "cube_abc", base),
      (e: unknown) => e instanceof SshError && /host key/i.test(e.message),
    );
  });

  test("a Cube with no address yet is refused", () => {
    assert.throws(() => buildDockerHost({ ...info, host: null }, "cube_abc", base), SshError);
  });

  test("values that could add ssh_config lines or options are refused", () => {
    const bad: Array<[string, Partial<CubeSshInfo>]> = [
      ["newline in host", { host: "a.example\n  ProxyCommand touch /tmp/x" }],
      ["space in host", { host: "a.example b" }],
      ["dash host", { host: "-oProxyCommand=x" }],
      ["newline in user", { user: "ubuntu\nProxyCommand x" }],
      ["space in user", { user: "a b" }],
      ["port 0", { port: 0 }],
      ["port too big", { port: 70000 }],
      ["bad key blob", { hostKeys: [{ type: "ssh-ed25519", key: "AAA\nBBB" }] }],
      ["bad key type", { hostKeys: [{ type: "ssh-ed25519 x", key: KEY }] }],
      ["wildcard key", { hostKeys: [{ type: "ssh-ed25519", key: "*" }] }],
      ["comma in key", { hostKeys: [{ type: "ssh-ed25519", key: `${KEY},ssh-rsa` }] }],
      ["unknown key type", { hostKeys: [{ type: "ssh-dss", key: KEY }] }],
    ];
    for (const [label, patch] of bad) {
      assert.throws(() => buildDockerHost({ ...info, ...patch }, "cube_abc", base), Error, label);
    }
  });

  test("only the OpenSSH host-key types are accepted", () => {
    for (const type of [
      "ssh-ed25519",
      "ecdsa-sha2-nistp256",
      "ecdsa-sha2-nistp384",
      "ecdsa-sha2-nistp521",
      "ssh-rsa",
    ]) {
      assert.doesNotThrow(
        () => buildDockerHost({ ...info, hostKeys: [{ type, key: KEY }] }, "cube_abc", base),
        type,
      );
    }
  });

  test("an identity or known_hosts path with a quote or a control character is refused", () => {
    for (const p of ['/a"b', "/a\nb", "/a\0b", ""]) {
      assert.throws(() => buildDockerHost(info, "cube_abc", { ...base, identityFile: p }), TypeError, p);
      assert.throws(() => buildDockerHost(info, "cube_abc", { ...base, knownHostsFile: p }), TypeError, p);
    }
  });

  test("a custom alias is checked; the default is built from the Cube id", () => {
    assert.equal(buildDockerHost(info, "x", { ...base, alias: "krova-web" }).alias, "krova-web");
    // An alias is a Host pattern in the user's ssh config: it must always start with krova-.
    for (const a of ["", "-x", "a b", "a\nb", "A", "a".repeat(64), "web", "a", "krova-", "krova--x", "krovaweb", "krova-A", "krova-a".padEnd(64, "a")]) {
      assert.throws(() => buildDockerHost(info, "x", { ...base, alias: a }), TypeError, a);
    }
  });
});

describe("defaultDockerAlias", () => {
  test("is the alias buildDockerHost uses when none is given", () => {
    assert.equal(defaultDockerAlias("cube_Abc123"), "krova-cube-abc123");
    assert.equal(buildDockerHost(info, "cube_Abc123", base).alias, defaultDockerAlias("cube_Abc123"));
  });

  test("always fits the alias rules, however long or odd the id", () => {
    for (const id of ["a".repeat(200), "__x__", "X Y/Z", "", "ünï"]) {
      const alias = defaultDockerAlias(id);
      assert.match(alias, /^krova-[a-z0-9][a-z0-9-]{0,56}$/, JSON.stringify(id));
      assert.doesNotThrow(() => buildDockerHost(info, id, base), JSON.stringify(id));
    }
  });
});

describe("dockerHost", () => {
  test("asks the API for the Cube's SSH info and builds from it", async () => {
    const calls: string[] = [];
    const source = {
      cubes: {
        ssh: async (spaceId: string, cubeId: string) => {
          calls.push(`${spaceId}/${cubeId}`);
          return info;
        },
      },
    };
    const h = await dockerHost(source, "space_1", "cube_abc", base);
    assert.deepEqual(calls, ["space_1/cube_abc"]);
    assert.equal(h.url, "ssh://krova-cube-abc");
  });
});
