import { KrovaClient } from "@krovacloud/sdk";

/**
 * Runtime configuration for the Krova Cloud MCP server, read from the process
 * environment:
 *
 * - `KROVA_API_KEY` (required) — your Krova Cloud API key (`kro_...`).
 * - `KROVA_BASE_URL` (optional) — override the API base URL. It must be `https`, or `http` to a
 *   loopback host: the API key goes out with every request.
 * - `KROVA_ALLOW_INSECURE_BASE_URL` (optional) — `1`, `true` or `yes` lets `KROVA_BASE_URL` be an
 *   `http://` URL to a host that is not loopback (a trusted private network or a test server). The key
 *   then travels unencrypted. Anything else leaves the check on.
 * - `KROVA_SPACE_ID` (optional) — a default Space id so tools can omit `spaceId`.
 * - `KROVA_SSH_KEY_FILE` (optional) — path of a private key file whose public key is in the
 *   Cube's `authorized_keys`. The tools that run commands and move files on a Cube (`cube_exec`,
 *   `cube_read_file`, ...) and `sandbox_up` log in with it. Without it they answer with how to set
 *   it up, or are not offered.
 * - `KROVA_SSH_KEY_PASSPHRASE` (optional) — for an encrypted key.
 * - `KROVA_EXEC_API` (optional) — `1`, `true` or `yes` offers the `api_*` tools, which run commands and
 *   read and write files through the exec and files API instead of SSH. Off by default.
 * - `KROVA_SYNC_ROOT` (optional) — an absolute path of the one local folder `cube_sync` may copy
 *   from and into. A tool call names a folder inside it, relative to it. Without it (or without
 *   the key) `cube_sync` is not offered.
 * - `KROVA_SANDBOX_SECRET_ENV` (optional) — comma-separated names of the environment variables
 *   that `sandbox_up` may read as secrets and send to a Cube. A spec cannot name any other.
 */
export interface McpConfig {
  apiKey: string;
  baseUrl?: string;
  /** `KROVA_ALLOW_INSECURE_BASE_URL` is on: an `http://` base URL to a non-loopback host is accepted. */
  allowInsecureBaseUrl?: boolean;
  defaultSpaceId?: string;
  sshKeyFile?: string;
  sshKeyPassphrase?: string;
  syncRoot?: string;
  /** `KROVA_EXEC_API` is on: offer the tools that use the exec and files API. */
  execApi?: boolean;
  sandboxSecretEnv?: string[];
}

/**
 * Read and validate configuration from the given environment (defaults to
 * `process.env`). Throws if the required `KROVA_API_KEY` is missing.
 */
export function loadConfig(env: NodeJS.ProcessEnv = process.env): McpConfig {
  const apiKey = env.KROVA_API_KEY?.trim();
  if (!apiKey) {
    throw new Error(
      "KROVA_API_KEY is required. Set it in the MCP server environment to your Krova Cloud API key (kro_...).",
    );
  }

  const baseUrl = env.KROVA_BASE_URL?.trim() || undefined;
  const allowInsecureBaseUrl = ["1", "true", "yes"].includes(
    (env.KROVA_ALLOW_INSECURE_BASE_URL ?? "").trim().toLowerCase(),
  );
  const defaultSpaceId = env.KROVA_SPACE_ID?.trim() || undefined;

  const sshKeyFile = env.KROVA_SSH_KEY_FILE?.trim() || undefined;
  // Not trimmed: a passphrase may begin or end with a space.
  const sshKeyPassphrase = env.KROVA_SSH_KEY_PASSPHRASE || undefined;

  const syncRoot = env.KROVA_SYNC_ROOT?.trim() || undefined;

  const sandboxSecretEnv = (env.KROVA_SANDBOX_SECRET_ENV ?? "")
    .split(",")
    .map((n) => n.trim())
    .filter((n) => n !== "");
  for (const n of sandboxSecretEnv) {
    if (!/^(?!KROVA_)[A-Za-z_][A-Za-z0-9_]*$/.test(n)) {
      throw new Error(
        `KROVA_SANDBOX_SECRET_ENV names an environment variable that is not allowed: ${JSON.stringify(n)}. Use names of letters, digits and underscores, and never one that starts with KROVA_.`,
      );
    }
  }

  return {
    apiKey,
    baseUrl,
    allowInsecureBaseUrl,
    defaultSpaceId,
    sshKeyFile,
    sshKeyPassphrase,
    syncRoot,
    ...(["1", "true", "yes"].includes((env.KROVA_EXEC_API ?? "").trim().toLowerCase()) ? { execApi: true } : {}),
    ...(sandboxSecretEnv.length > 0 ? { sandboxSecretEnv } : {}),
  };
}

/** Construct a {@link KrovaClient} from the loaded configuration. */
export function createClient(config: McpConfig): KrovaClient {
  return new KrovaClient({
    apiKey: config.apiKey,
    ...(config.baseUrl ? { baseUrl: config.baseUrl } : {}),
    ...(config.allowInsecureBaseUrl ? { allowInsecureBaseUrl: true } : {}),
  });
}
