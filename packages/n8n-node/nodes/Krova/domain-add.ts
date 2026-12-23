import type {
	IExecuteSingleFunctions,
	IN8nHttpFullResponse,
	INodeExecutionData,
	JsonObject,
} from 'n8n-workflow';
import { NodeApiError } from 'n8n-workflow';

/**
 * Fails a refused domain create. n8n shows only the `error` text of a failed request, and the API
 * puts the TXT record that proves ownership beside it, in `errorMeta`, so it is added here.
 */
export async function domainAddPostReceive(
	this: IExecuteSingleFunctions,
	items: INodeExecutionData[],
	response: IN8nHttpFullResponse,
): Promise<INodeExecutionData[]> {
	if (response.statusCode < 400) return items;
	const body = (response.body ?? {}) as JsonObject;
	const meta = body.errorMeta as
		| { needsOwnershipRecord?: boolean; recordHost?: string; recordValue?: string }
		| undefined;
	throw new NodeApiError(this.getNode(), body, {
		httpCode: String(response.statusCode),
		...(meta?.needsOwnershipRecord
			? {
					message: String(body.error),
					description: `Publish a TXT record named ${meta.recordHost} with the value ${meta.recordValue}, then run the node again.`,
				}
			: {}),
	});
}
