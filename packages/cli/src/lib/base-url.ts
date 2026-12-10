const API_PATH = "/api/v1";

/**
 * The API base URL the CLI talks to, by the same rule as the SDK's client: surrounding
 * whitespace and trailing slashes are removed, a bare origin (`https://krova.cloud`) gets
 * `/api/v1` appended, and any other path is kept as given. Call it only with a value that
 * is set; an empty or whitespace-only one means "not set" and is the caller's to skip.
 *
 * This only reshapes the value. {@link assertSafeBaseUrl} is the check that refuses a
 * cleartext URL, and `resolve` runs both.
 */
export function normalizeBaseUrl(raw: string): string {
  const trimmed = raw.trim().replace(/\/+$/, "");
  let url: URL;
  try {
    url = new URL(trimmed);
  } catch {
    return trimmed;
  }
  if (url.pathname === "/" && !url.search && !url.hash) return `${trimmed}${API_PATH}`;
  return trimmed;
}

/** True for `localhost` and any loopback address (`127.0.0.0/8`, `::1`). */
function isLoopbackHost(hostname: string): boolean {
  const host = hostname.toLowerCase().replace(/^\[(.*)\]$/, "$1");
  return host === "localhost" || host === "::1" || /^127(\.\d{1,3}){3}$/.test(host);
}

/**
 * Refuse a base URL that would send the API key in cleartext, by the same rule as the SDK's
 * client: `https` is always fine, `http` only to a loopback host (or anywhere with
 * `allowInsecure`), and anything else, including a value with no scheme, throws. The message
 * names the scheme and host only, because a URL may carry credentials in its user info, and
 * it says how to get past the refusal: the flag, the environment variable, and, when the URL
 * came from a saved context (`contextName`), removing that context.
 */
export function assertSafeBaseUrl(raw: string, allowInsecure = false, contextName = ""): void {
  let url: URL | undefined;
  try {
    url = new URL(raw.trim());
  } catch {
    // Reported below with the other bad values.
  }
  const safe =
    url !== undefined &&
    url.hostname !== "" &&
    (url.protocol === "https:" ||
      (url.protocol === "http:" && (allowInsecure || isLoopbackHost(url.hostname))));
  if (url !== undefined && safe) return;
  const shown = url
    ? `${url.protocol.replace(/:$/, "")}://${url.hostname || "no host"}`
    : "a value that is not a URL with a scheme and a host";
  const drop = contextName ? `, or remove the saved context with \`krova context rm ${contextName}\`` : "";
  throw new Error(
    `the base URL must be https, or http only for a loopback host (localhost, 127.0.0.1, ::1): refusing ${shown}. The API key travels in every request. To permit http for a local test server, pass --allow-insecure-base-url or set KROVA_ALLOW_INSECURE_BASE_URL=1${drop}.`,
  );
}
