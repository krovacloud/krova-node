import type { IExecuteSingleFunctions, IHttpRequestOptions, INodeProperties, INodePropertyRouting } from 'n8n-workflow';
import { NodeOperationError } from 'n8n-workflow';

const MAX_IDEMPOTENCY_KEY_LENGTH = 255;

/**
 * The key as header text: a string as it is, a finite number or a bigint as its
 * digits (an expression such as `={{ $json.orderId }}` hands over a number, and
 * that was sent before this check existed). Anything else, an object, an array or
 * a boolean, is not a key and gives `null`.
 */
function idempotencyKeyText(key: unknown): string | null {
	if (typeof key === 'string') return key;
	if ((typeof key === 'number' && Number.isFinite(key)) || typeof key === 'bigint') return String(key);
	return null;
}

/**
 * Why an Idempotency Key may not be sent, or `null` when it may. The API ignores
 * a key that is empty or longer than 255 characters (after trimming) without an
 * error, so the action would run with no dedupe. The same rule as
 * `idempotencyParams` in @krovacloud/sdk, which this package does not depend on.
 */
export function checkIdempotencyKey(key: unknown): string | null {
	const text = idempotencyKeyText(key);
	if (text === null) return 'Idempotency Key must be text or a number.';
	const length = text.trim().length;
	if (length >= 1 && length <= MAX_IDEMPOTENCY_KEY_LENGTH) return null;
	return `Idempotency Key must be 1 to ${MAX_IDEMPOTENCY_KEY_LENGTH} characters (got ${length}): the API ignores any other key and the action would run with no dedupe.`;
}

/** Runs before a request that carries an Idempotency Key: stops the node, sending nothing, for a key the API would ignore. */
export async function idempotencyKeyPreSend(
	this: IExecuteSingleFunctions,
	requestOptions: IHttpRequestOptions,
): Promise<IHttpRequestOptions> {
	const key = requestOptions.headers?.['Idempotency-Key'];
	if (key === undefined) return requestOptions;
	const problem = checkIdempotencyKey(key);
	if (problem) throw new NodeOperationError(this.getNode(), problem);
	// A number or bigint goes out as its text, as the header always was.
	requestOptions.headers = { ...requestOptions.headers, 'Idempotency-Key': idempotencyKeyText(key) as string };
	return requestOptions;
}

/**
 * The Idempotency-Key header as a field of an Additional Fields or Options
 * collection: it is sent only when the field is added, so a node saved before it
 * existed sends exactly what it sent then. A repeat with the same key returns the
 * first response instead of running the action again (kept 24 hours, scoped to
 * the Space, 1 to 255 characters; a key outside that stops the node, because the
 * API would ignore it).
 */
export const idempotencyKeyOption: INodeProperties = {
	displayName: 'Idempotency Key',
	name: 'idempotencyKey',
	type: 'string',
	default: '',
	description:
		'A unique key (max 255 characters). Running this again with the same key returns the first response instead of running it twice. Kept for 24 hours and scoped to the Space. A key belongs to the first request that used it: using it for a different request is refused with 422.',
	routing: {
		request: { headers: { 'Idempotency-Key': '={{ $value }}' } },
		send: { preSend: [idempotencyKeyPreSend] },
	},
};

/**
 * Key/value labels, built into one object. A Map keeps a key like __proto__ as a
 * key. With no pairs the object is empty, which REPLACES the labels with none.
 */
export function labelsOption(description: string): INodeProperties {
	return {
		displayName: 'Labels',
		name: 'labels',
		type: 'fixedCollection',
		typeOptions: { multipleValues: true },
		placeholder: 'Add Label',
		default: {},
		description,
		options: [
			{
				displayName: 'Label',
				name: 'label',
				values: [
					{ displayName: 'Key', name: 'key', type: 'string', default: '' },
					{ displayName: 'Value', name: 'value', type: 'string', default: '' },
				],
			},
		],
		routing: {
			send: {
				type: 'body',
				property: 'labels',
				value: '={{ Object.fromEntries(new Map(($value.label ?? []).map(l => [l.key, l.value]))) }}',
			},
		},
	};
}

/**
 * n8n declarative pagination for a list response that carries a top-level
 * `pagination` (`page`, `limit`, `total`, `totalPages`). The API returns 10
 * items per page unless asked for more, so every list operation that used to
 * rely on an unbounded answer asks for 100 a page and follows `totalPages`.
 */
export function listPagination(): NonNullable<INodePropertyRouting['operations']> {
	return {
		pagination: {
			type: 'generic',
			properties: {
				continue:
					'={{ ($response.body?.pagination?.page ?? 0) < ($response.body?.pagination?.totalPages ?? 0) }}',
				request: {
					qs: {
						page: '={{ ($response.body?.pagination?.page ?? 0) + 1 }}',
						limit: 100,
					},
				},
			},
		},
	};
}

/**
 * Backup Shares paginate incoming and outgoing independently under
 * `pagination.incoming` and `pagination.outgoing`; both advance on the same
 * `page`, so keep reading until each direction's `totalPages` is reached.
 */
export function backupSharesPagination(): NonNullable<INodePropertyRouting['operations']> {
	return {
		pagination: {
			type: 'generic',
			properties: {
				continue:
					'={{ ($response.body?.pagination?.incoming?.page ?? $response.body?.pagination?.outgoing?.page ?? 0) < Math.max($response.body?.pagination?.incoming?.totalPages ?? 0, $response.body?.pagination?.outgoing?.totalPages ?? 0) }}',
				request: {
					qs: {
						page: '={{ ($response.body?.pagination?.incoming?.page ?? $response.body?.pagination?.outgoing?.page ?? 0) + 1 }}',
						limit: 100,
					},
				},
			},
		},
	};
}

/** Return All (on by default) and Limit fields for a resource's list operation. */
export function listPagingProperties(resource: string): INodeProperties[] {
	return [
		{
			displayName: 'Return All',
			name: 'returnAll',
			type: 'boolean',
			default: true,
			description: 'Whether to return all results or only up to a given limit',
			displayOptions: { show: { resource: [resource], operation: ['list'] } },
			routing: { send: { paginate: '={{ $value }}' } },
		},
		{
			displayName: 'Limit',
			name: 'limit',
			type: 'number',
			default: 50,
			typeOptions: { minValue: 1, numberStepSize: 1 },
			description: 'Max number of results to return',
			displayOptions: {
				show: { resource: [resource], operation: ['list'], returnAll: [false] },
			},
			routing: { send: { type: 'query', property: 'limit', value: '={{ Math.min($value, 100) }}' } },
		},
	];
}

/** `a, b` as `["a","b"]` (blank entries dropped). An empty text gives `[]`, which the API reads as "none". */
export const COMMA_LIST = '={{ $value.split(",").map(s => s.trim()).filter(s => s.length > 0) }}';

/** JSON text (or an object from an expression) as the value. The text `null` is sent as null. */
export const JSON_VALUE = '={{ typeof $value === "string" ? JSON.parse($value) : $value }}';
