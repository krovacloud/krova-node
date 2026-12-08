/**
 * `@krovacloud/sdk/docker` — point your local `docker` command at the Docker engine on a Cube.
 *
 * Node only. Krova has no Docker API: the Docker CLI reaches the Cube's engine over the
 * Cube's own SSH, with `DOCKER_HOST=ssh://...`. This module builds what that needs and writes
 * nothing itself:
 *
 * - an `ssh_config` entry (`sshConfig`) that holds the Cube's address, port, user, your key
 *   and the pinned host keys, and
 * - the matching `known_hosts` lines (`knownHosts`).
 *
 * Why a config entry and not a plain `ssh://user@host:port` URL: Docker runs the system `ssh`
 * as `ssh -l <user> -p <port> -o ConnectTimeout=30 -T -- <host> docker system dial-stdio`
 * (checked against Docker CLI 29.8.2) and has no way to add `-i`, `-F` or `-o`. A host key
 * can then only be checked against your own `~/.ssh/known_hosts`, and without it the first
 * connection has nothing to trust. The URL therefore names only an alias, and the alias
 * resolves through the entry, which pins the keys Krova reports for the Cube.
 *
 * Put `sshConfig` in a file of its own and have your `~/.ssh/config` include it
 * (`Include <file>`, at the top, before any `Host` line). Do not paste it into your own file.
 *
 * @example
 * ```ts
 * import { KrovaClient } from "@krovacloud/sdk";
 * import { dockerHost } from "@krovacloud/sdk/docker";
 *
 * const krova = new KrovaClient({ apiKey: process.env.KROVA_API_KEY! });
 * const host = await dockerHost(krova, spaceId, cubeId, {
 *   knownHostsFile: "/home/me/.config/krova/docker/known_hosts",
 * });
 * // host.env === "DOCKER_HOST=ssh://krova-<cube id>"
 * ```
 */
import { isIP } from "node:net";
import type { CubeSshInfo } from "./client.js";
import { type CubeSshSource, SshError } from "./ssh.js";

export interface DockerHostOptions {
  /** Where the `known_hosts` text is going to be saved. The config entry points at it. */
  knownHostsFile: string;
  /** Private key file for the entry. Without it, ssh picks a key itself (agent, default files). */
  identityFile?: string;
  /** Host alias in the entry and in the URL: `krova-` and then 1 to 57 of `a-z`, `0-9`, `-`. Default `krova-<cube id>`. */
  alias?: string;
}

export interface DockerHost {
  /** The `Host` alias, for example `krova-cube-abc123`. */
  alias: string;
  /** `ssh://<alias>`: what `DOCKER_HOST` and `docker context create --docker host=...` take. */
  url: string;
  /** `DOCKER_HOST=<url>`. */
  env: string;
  /** The `ssh_config` entry, ending in a newline. */
  sshConfig: string;
  /** The `known_hosts` lines for the Cube's pinned host keys, ending in a newline. */
  knownHosts: string;
}

// Always `krova-...`: the alias is a `Host` pattern in the user's ssh config, so a bare `a` or a
// name that matches another host of theirs must never be possible.
const ALIAS = /^krova-[a-z0-9][a-z0-9-]{0,56}$/;
const DNS_NAME =
  /^(?=.{1,253}$)[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?(?:\.[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?)*$/;
const USER = /^[A-Za-z0-9_][A-Za-z0-9._-]{0,63}$/;
const KEY_TYPE = /^[a-z0-9][a-z0-9@.-]{0,63}$/;
const KEY_BLOB = /^[A-Za-z0-9+/]+={0,2}$/;

/** A path that goes between double quotes in ssh_config: no quote, backslash, `%`, or control character. */
function assertConfigPath(label: string, path: unknown): asserts path is string {
  if (
    typeof path !== "string" ||
    path === "" ||
    path.length > 4096 ||
    /["\\%\u0000-\u001f\u007f]/.test(path)
  ) {
    throw new TypeError(
      `${label} must be a path of at most 4096 characters with no quote, backslash, percent sign or control character.`,
    );
  }
}

/** The alias used when `DockerHostOptions.alias` is not given: `krova-` and the Cube id, lowercased, with anything but `a-z0-9` turned into `-`. */
export function defaultDockerAlias(cubeId: string): string {
  const slug = cubeId
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
  return `krova-${slug === "" ? "cube" : slug}`.slice(0, 63).replace(/-+$/, "");
}

/**
 * Build the Docker host for a Cube from its SSH info. Pure: nothing is read or written.
 * Everything that lands in the config text is checked first, so a hostile value from the API
 * (or a bad path) cannot add a line such as `ProxyCommand`.
 */
export function buildDockerHost(
  info: CubeSshInfo,
  cubeId: string,
  options: DockerHostOptions,
): DockerHost {
  const alias = options.alias ?? defaultDockerAlias(cubeId);
  if (typeof alias !== "string" || !ALIAS.test(alias)) {
    throw new TypeError(
      "alias must start with krova- and then have 1 to 57 characters of a-z, 0-9 and -.",
    );
  }
  assertConfigPath("knownHostsFile", options.knownHostsFile);
  if (options.identityFile !== undefined) assertConfigPath("identityFile", options.identityFile);

  const host = info.host;
  if (host === null || host === "") {
    throw new SshError("This Cube has no SSH address yet. Wait for it to finish starting.");
  }
  if (isIP(host) === 0 && !DNS_NAME.test(host)) {
    throw new SshError("The Cube's SSH address is not an IP address or a DNS name.");
  }
  if (!USER.test(info.user)) throw new SshError("The Cube's SSH user is not a plain user name.");
  if (!Number.isInteger(info.port) || info.port < 1 || info.port > 65535) {
    throw new SshError("The Cube's SSH port is not a port number.");
  }
  if (info.hostKeys.length === 0) {
    throw new SshError(
      "Krova has no host key for this Cube, so there is nothing to pin. Docker over SSH needs a pinned host key.",
    );
  }
  const field = info.port === 22 ? host : `[${host}]:${info.port}`;
  const knownHosts = info.hostKeys
    .map((k) => {
      if (!KEY_TYPE.test(k.type) || !KEY_BLOB.test(k.key)) {
        throw new SshError("The Cube's host key is not in the expected form.");
      }
      return `${field} ${k.type} ${k.key}\n`;
    })
    .join("");

  const lines = [
    `Host ${alias}`,
    `  HostName ${host}`,
    `  Port ${info.port}`,
    `  User ${info.user}`,
    ...(options.identityFile === undefined
      ? []
      : [`  IdentityFile "${options.identityFile}"`, "  IdentitiesOnly yes"]),
    `  UserKnownHostsFile "${options.knownHostsFile}"`,
    "  StrictHostKeyChecking yes",
    // The Docker engine on a Cube must never see the user's ssh agent.
    "  ForwardAgent no",
  ];
  const url = `ssh://${alias}`;
  return { alias, url, env: `DOCKER_HOST=${url}`, sshConfig: `${lines.join("\n")}\n`, knownHosts };
}

/**
 * The Docker host for a Cube. The address and host keys come from
 * `krova.cubes.ssh(spaceId, cubeId)`, so it only works for a Cube your API key can reach.
 */
export async function dockerHost(
  krova: CubeSshSource,
  spaceId: string,
  cubeId: string,
  options: DockerHostOptions,
): Promise<DockerHost> {
  return buildDockerHost(await krova.cubes.ssh(spaceId, cubeId), cubeId, options);
}
