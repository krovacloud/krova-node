import type { IExecuteSingleFunctions, IHttpRequestOptions } from 'n8n-workflow';
import { NodeOperationError } from 'n8n-workflow';

/**
 * Why a deadline may not be extended to `minutes` from `now`, or `null` when it
 * may. Only a LATER deadline passes: a Cube with no deadline (extending would
 * create one) and a deadline that would be earlier (extending would shorten it)
 * are refused. The same rule as `cubes.extendDeleteAfter` in @krovacloud/sdk,
 * which this package does not depend on.
 */
export function checkExtend(
	deleteAt: unknown,
	minutes: number,
	now: number,
): { reason: 'no-deadline' | 'earlier'; message: string } | null {
	const current = typeof deleteAt === 'string' ? Date.parse(deleteAt) : Number.NaN;
	if (!Number.isFinite(current)) {
		return {
			reason: 'no-deadline',
			message:
				'This Cube has no delete deadline, so there is nothing to extend, and extending would create one. To set a deadline, create the Cube with Delete After, or PATCH deleteAfter.',
		};
	}
	if (now + minutes * 60_000 < current) {
		return {
			reason: 'earlier',
			message: `That would move the deadline earlier: the Cube is deleted at ${String(deleteAt)}. Extend only makes a deadline later. To shorten it on purpose, PATCH deleteAfter.`,
		};
	}
	return null;
}

/**
 * Runs before the Extend request is sent: reads the Cube (a GET of the same
 * URL) and stops the node, sending nothing, when the new deadline would create
 * or shorten one. The read and the PATCH are two requests, so a deadline
 * changed in between is not seen.
 */
export async function extendPreSend(
	this: IExecuteSingleFunctions,
	requestOptions: IHttpRequestOptions,
): Promise<IHttpRequestOptions> {
	const minutes = (requestOptions.body as { deleteAfter?: unknown } | undefined)?.deleteAfter;
	if (typeof minutes !== 'number' || !Number.isSafeInteger(minutes)) {
		throw new NodeOperationError(
			this.getNode(),
			'Delete After (Minutes) must be a whole number of minutes.',
		);
	}
	const response = (await this.helpers.httpRequestWithAuthentication.call(this, 'krovaApi', {
		method: 'GET',
		url: requestOptions.url,
		baseURL: requestOptions.baseURL,
		json: true,
	})) as { cube?: { deleteAt?: unknown } } | undefined;
	const refusal = checkExtend(response?.cube?.deleteAt, minutes, Date.now());
	if (refusal) throw new NodeOperationError(this.getNode(), refusal.message);
	return requestOptions;
}
