import { readFileSync } from "node:fs";

/**
 * The per-domain settings of `domains add` and `domains update`, as commander
 * hands them over. Every field is undefined unless the user typed its flag, so
 * a setting the user did not mention is never sent (a PATCH leaves it as it is).
 */
export interface DomainSettingsOptions {
  originScheme?: string;
  proxyProtocol?: string;
  confirmMixedProxyProtocol?: boolean;
  securityHeaders?: string;
  responseHeaderTimeout?: string;
  /** A whole number of MB, or "off" for no limit. */
  maxBodyMb?: string;
  /** `--compression` / `--no-compression`. */
  compression?: boolean;
  allowIp?: string[];
  denyIp?: string[];
  clearAllowIps?: boolean;
  clearDenyIps?: boolean;
  /** A user name, or "off" to remove Basic Auth. */
  basicAuthUser?: string;
  /** The password read from stdin by {@link readBasicAuthPasswordFromStdin}; there is no flag that takes it on the command line. */
  basicAuthPassword?: string;
  /** Inline JSON, `@file`, or "off". */
  cors?: string;
  responseHeaders?: string;
  requestHeaders?: string;
}

/** The body fields the settings produce: a subset of the create and update domain bodies. */
export type DomainSettingsBody = Record<string, unknown>;

/**
 * Narrow a `--origin-scheme` / positional scheme to the two the API accepts.
 * Returns undefined when the flag was omitted, so callers can leave the field
 * off the request entirely rather than sending an explicit default.
 */
export function parseOriginScheme(value: unknown): "http" | "https" | undefined {
  if (value === undefined || value === null || value === "") return undefined;
  if (value === "http" || value === "https") return value;
  throw new Error(`--origin-scheme must be "http" or "https" (got "${String(value)}").`);
}

/**
 * Narrow a `--proxy-protocol` / positional version to what the API accepts:
 * "v1" or "v2", or "off" for none (sent as `null`). Returns undefined when the
 * flag was omitted, so `add` leaves the field off the request entirely.
 */
export function parseProxyProtocol(value: unknown): "v1" | "v2" | null | undefined {
  if (value === undefined || value === null || value === "") return undefined;
  if (value === "v1" || value === "v2") return value;
  if (value === "off") return null;
  throw new Error(`--proxy-protocol must be "v1", "v2" or "off" (got "${String(value)}").`);
}

/** A whole number from `min` to `max` written as plain decimal digits (so 0x10, 1e1 and " 5" fail), or undefined. */
function wholeNumber(raw: string, min: number, max: number): number | undefined {
  if (!/^\d+$/.test(raw)) return undefined;
  const n = Number(raw);
  return Number.isSafeInteger(n) && n >= min && n <= max ? n : undefined;
}

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

/** Parse a flag that takes inline JSON, `@file` or "off" (sent as null). Returns the parsed object or null. */
function parseJsonFlag(flag: string, raw: string, readFile: (path: string) => string): Record<string, unknown> | null {
  if (raw === "off") return null;
  let text = raw;
  if (raw.startsWith("@")) {
    const path = raw.slice(1);
    try {
      text = readFile(path);
    } catch (err) {
      throw new Error(`${flag}: cannot read ${path} (${err instanceof Error ? err.message : String(err)})`);
    }
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new Error(`${flag} is not valid JSON (pass inline JSON, @file, or "off")`);
  }
  if (!isObject(parsed)) throw new Error(`${flag} must be a JSON object`);
  return parsed;
}

/** Check the `{ set, remove }` shape of a header rewrite; the API checks which headers may be touched. */
function parseHeaderOverrides(flag: string, raw: string, readFile: (path: string) => string): Record<string, unknown> | null {
  const parsed = parseJsonFlag(flag, raw, readFile);
  if (parsed === null) return null;
  for (const key of Object.keys(parsed)) {
    if (key !== "set" && key !== "remove") {
      throw new Error(`${flag} has an unknown key "${key}" (use "set" and "remove")`);
    }
  }
  const { set, remove } = parsed;
  if (set !== undefined && (!isObject(set) || Object.values(set).some((v) => typeof v !== "string"))) {
    throw new Error(`${flag} "set" must map header names to strings`);
  }
  if (remove !== undefined && (!Array.isArray(remove) || remove.some((v) => typeof v !== "string"))) {
    throw new Error(`${flag} "remove" must be an array of header names`);
  }
  return parsed;
}

/** Check the IP list flags: not empty. Whether an entry is a valid IP or CIDR is the API's call. */
function ipList(flag: string, values: string[]): string[] {
  if (values.some((v) => v.trim() === "")) throw new Error(`${flag} must not be empty`);
  return values;
}

/**
 * Turn the settings flags of `domains add` and `domains update` into API body
 * fields, checking every value locally so a typo fails before any request.
 *
 * Only a setting the user gave is returned. "off" and the `--clear-*` flags are
 * explicit and are sent as `null`, which the API reads as "turn it off".
 * `readFile` is injectable for tests.
 */
export function buildDomainSettings(
  opts: DomainSettingsOptions,
  readFile: (path: string) => string = (p) => readFileSync(p, "utf8"),
): DomainSettingsBody {
  const body: DomainSettingsBody = {};

  const originScheme = parseOriginScheme(opts.originScheme);
  if (originScheme !== undefined) body.originScheme = originScheme;
  const proxyProtocol = parseProxyProtocol(opts.proxyProtocol);
  if (proxyProtocol !== undefined) body.proxyProtocol = proxyProtocol;
  if (opts.confirmMixedProxyProtocol) body.confirmMixedProxyProtocol = true;

  if (opts.securityHeaders !== undefined) {
    if (opts.securityHeaders !== "enforced" && opts.securityHeaders !== "app_managed") {
      throw new Error(`--security-headers must be "enforced" or "app_managed" (got "${opts.securityHeaders}")`);
    }
    body.securityHeadersMode = opts.securityHeaders;
  }

  if (opts.responseHeaderTimeout !== undefined) {
    const n = wholeNumber(opts.responseHeaderTimeout, 10, 3600);
    if (n === undefined) throw new Error("--response-header-timeout must be a whole number of seconds from 10 to 3600");
    body.responseHeaderTimeoutSecs = n;
  }

  if (opts.maxBodyMb !== undefined) {
    if (opts.maxBodyMb === "off") {
      body.maxRequestBodyMb = null;
    } else {
      const n = wholeNumber(opts.maxBodyMb, 1, 10240);
      if (n === undefined) throw new Error('--max-body-mb must be a whole number of MB from 1 to 10240, or "off"');
      body.maxRequestBodyMb = n;
    }
  }

  if (opts.compression !== undefined) body.responseCompression = opts.compression;

  if (opts.allowIp !== undefined && opts.clearAllowIps) {
    throw new Error("--clear-allow-ips cannot be used with --allow-ip (--allow-ip already replaces the list)");
  }
  if (opts.denyIp !== undefined && opts.clearDenyIps) {
    throw new Error("--clear-deny-ips cannot be used with --deny-ip (--deny-ip already replaces the list)");
  }
  if (opts.allowIp !== undefined) body.ipAllowList = ipList("--allow-ip", opts.allowIp);
  if (opts.denyIp !== undefined) body.ipDenyList = ipList("--deny-ip", opts.denyIp);
  if (opts.clearAllowIps) body.ipAllowList = null;
  if (opts.clearDenyIps) body.ipDenyList = null;

  // The server needs a password with a user and ignores one without, so both
  // directions are refused here instead of looking like they worked.
  if (opts.basicAuthUser !== undefined) {
    if (opts.basicAuthUser === "off") {
      if (opts.basicAuthPassword !== undefined) {
        throw new Error("--basic-auth-password-stdin needs --basic-auth-user <user>, not off");
      }
      body.basicAuthUser = null;
    } else {
      if (opts.basicAuthPassword === undefined) {
        throw new Error("--basic-auth-user needs --basic-auth-password-stdin (pipe the password in; it is never taken as an argument)");
      }
      body.basicAuthUser = opts.basicAuthUser;
      body.basicAuthPassword = opts.basicAuthPassword;
    }
  } else if (opts.basicAuthPassword !== undefined) {
    throw new Error("--basic-auth-password-stdin needs --basic-auth-user <user>");
  }

  if (opts.cors !== undefined) {
    const cors = parseJsonFlag("--cors", opts.cors, readFile);
    if (cors !== null && !Array.isArray(cors.allowedOrigins)) {
      throw new Error('--cors needs "allowedOrigins", an array of origins like ["https://app.example.com"] or ["*"]');
    }
    body.corsConfig = cors;
  }
  if (opts.responseHeaders !== undefined) {
    body.responseHeaderOverrides = parseHeaderOverrides("--response-headers", opts.responseHeaders, readFile);
  }
  if (opts.requestHeaders !== undefined) {
    body.requestHeaderOverrides = parseHeaderOverrides("--request-headers", opts.requestHeaders, readFile);
  }

  return body;
}

/** The longest Basic Auth password the API takes. */
const MAX_BASIC_AUTH_PASSWORD = 256;

/**
 * Turn what was piped to `--basic-auth-password-stdin` into the password: one
 * line, with only the final newline removed (spaces are part of a password).
 */
export function parseBasicAuthPasswordInput(raw: string): string {
  const password = raw.replace(/\r?\n$/, "");
  if (password === "") throw new Error("the Basic Auth password on stdin is empty");
  if (/[\r\n]/.test(password)) throw new Error("the Basic Auth password on stdin must be one line");
  if (password.length > MAX_BASIC_AUTH_PASSWORD) {
    throw new Error(`the Basic Auth password must be at most ${MAX_BASIC_AUTH_PASSWORD} characters`);
  }
  return password;
}

/** Read the Basic Auth password from stdin. It must be piped: a terminal would echo it. */
export async function readBasicAuthPasswordFromStdin(): Promise<string> {
  if (process.stdin.isTTY) {
    throw new Error("--basic-auth-password-stdin reads a piped password, for example: printf '%s' \"$PASSWORD\" | krova domains update ...");
  }
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) chunks.push(chunk as Buffer);
  return parseBasicAuthPasswordInput(Buffer.concat(chunks).toString("utf8"));
}
