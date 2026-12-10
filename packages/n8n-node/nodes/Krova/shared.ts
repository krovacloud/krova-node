import type { INodeProperties } from 'n8n-workflow';

/**
 * The Idempotency-Key header as a field of an Additional Fields or Options
 * collection: it is sent only when the field is added, so a node saved before it
 * existed sends exactly what it sent then. A repeat with the same key returns the
 * first response instead of running the action again (kept 24 hours, scoped to
 * the Space, 1 to 255 characters).
 */
export const idempotencyKeyOption: INodeProperties = {
	displayName: 'Idempotency Key',
	name: 'idempotencyKey',
	type: 'string',
	default: '',
	description:
		'A unique key (max 255 characters). Running this again with the same key returns the first response instead of running it twice. Kept for 24 hours and scoped to the Space. A key belongs to the first request that used it: using it for a different request is refused with 422.',
	routing: { request: { headers: { 'Idempotency-Key': '={{ $value }}' } } },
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

/** `a, b` as `["a","b"]` (blank entries dropped). An empty text gives `[]`, which the API reads as "none". */
export const COMMA_LIST = '={{ $value.split(",").map(s => s.trim()).filter(s => s.length > 0) }}';

/** JSON text (or an object from an expression) as the value. The text `null` is sent as null. */
export const JSON_VALUE = '={{ typeof $value === "string" ? JSON.parse($value) : $value }}';
