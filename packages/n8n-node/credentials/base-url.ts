/** True for `localhost` and any loopback address (`127.0.0.0/8`, `::1`). */
function isLoopbackHost(hostname: string): boolean {
	const host = hostname.toLowerCase().replace(/^\[(.*)\]$/, '$1');
	return host === 'localhost' || host === '::1' || /^127(\.\d{1,3}){3}$/.test(host);
}

/**
 * Refuse a base URL that would send the API key in cleartext: `https` is always
 * fine, `http` only to a loopback host (or anywhere with `allowInsecure`), and
 * anything else, including a value with no scheme, throws. The same rule as the
 * SDK's client, the CLI and the MCP server; this package does not depend on
 * `@krovacloud/sdk`, so the small function is repeated here. The message names the
 * scheme and host only, because a URL may carry credentials in its user info.
 */
export function assertSafeBaseUrl(raw: string, allowInsecure = false): void {
	let url: URL | undefined;
	try {
		url = new URL(raw.trim());
	} catch {
		// Reported below with the other bad values.
	}
	const safe =
		url !== undefined &&
		url.hostname !== '' &&
		(url.protocol === 'https:' ||
			(url.protocol === 'http:' && (allowInsecure || isLoopbackHost(url.hostname))));
	if (url !== undefined && safe) return;
	const shown = url
		? `${url.protocol.replace(/:$/, '')}://${url.hostname || 'no host'}`
		: 'a value that is not a URL with a scheme and a host';
	throw new Error(
		`The Base URL must be https, or http only for a loopback host (localhost, 127.0.0.1, ::1): refusing ${shown}. The API key travels in every request. Switch on Allow Insecure Base URL in the credential to permit http for a local test server or a trusted private network.`,
	);
}
