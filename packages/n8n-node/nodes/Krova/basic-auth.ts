import type { IExecuteSingleFunctions, IHttpRequestOptions } from 'n8n-workflow';
import { NodeOperationError } from 'n8n-workflow';

/**
 * Why a domain request's Basic Auth fields may not be sent, or `null` when they
 * may. A Basic Auth user needs its password and a password needs a user, because
 * the API ignores one without the other and it would look as if it had worked.
 * `null` as the user removes Basic Auth, and that takes no password. The same
 * rule as `domainSettingsBody` in `@krovacloud/mcp`, which this package does
 * not depend on. A field that was added and left empty counts as not set.
 */
export function checkBasicAuth(body: { basicAuthUser?: unknown; basicAuthPassword?: unknown }): string | null {
	const hasPassword = typeof body.basicAuthPassword === 'string' && body.basicAuthPassword !== '';
	if (body.basicAuthUser === null) {
		return hasPassword
			? 'Basic Auth Password goes with a Basic Auth User name, not with off (which removes Basic Auth).'
			: null;
	}
	const hasUser = typeof body.basicAuthUser === 'string' && body.basicAuthUser !== '';
	if (hasUser && !hasPassword) return 'Basic Auth User needs Basic Auth Password in the same request.';
	if (!hasUser && hasPassword) return 'Basic Auth Password needs Basic Auth User.';
	return null;
}

/** Runs before a domain Create or Update request: stops the node, sending nothing, for a user without a password or the reverse. */
export async function basicAuthPreSend(
	this: IExecuteSingleFunctions,
	requestOptions: IHttpRequestOptions,
): Promise<IHttpRequestOptions> {
	const problem = checkBasicAuth((requestOptions.body ?? {}) as Record<string, unknown>);
	if (problem) throw new NodeOperationError(this.getNode(), problem);
	return requestOptions;
}
