import type { INodeProperties } from 'n8n-workflow';

import { idempotencyKeyOption } from './shared';

const SPACE = '{{ encodeURIComponent($parameter["spaceId"]) }}';
/**
 * The values of the Cube operations for monthly and pool billing (cancel, undo a cancel, promote,
 * demote, undo a demote, convert, migrate). The operations themselves are written out in
 * Krova.node.ts, because the n8n lint rules read the options of an operation as literal objects;
 * this list is what the fields they share (the Cube ID, the Idempotency Key) are shown for.
 */
export const CUBE_BILLING_OPERATION_VALUES = [
	'cancel',
	'convert',
	'demote',
	'migrate',
	'promote',
	'undo-cancel',
	'undo-demote',
];

/** The fields only the Cancel operation has. */
export const cubeBillingProperties: INodeProperties[] = [
	{
		displayName: 'Keep Backup',
		name: 'keepBackup',
		type: 'boolean',
		default: false,
		description:
			"Whether to keep a backup of the Cube's disk when it is deleted at the end of the month. Refused with 422 when the plan keeps no backups of deleted Cubes.",
		displayOptions: { show: { resource: ['cube'], operation: ['cancel'] } },
		routing: { send: { type: 'body', property: 'keepBackup' } },
	},
];

const poolSize = (operations: string[]): INodeProperties[] => [
	{
		displayName: 'vCPU',
		name: 'poolVcpu',
		type: 'number',
		required: true,
		default: 2,
		typeOptions: { minValue: 0, numberStepSize: 1 },
		description: 'VCPU in the pool, a whole number within the bounds in Pool → Get Menu. RAM is 2 GB per vCPU. 0 with Disk (GB) 0 cancels the pool at the end of the period.',
		displayOptions: { show: { resource: ['pool'], operation: operations } },
		routing: { send: { type: 'body', property: 'vcpu' } },
	},
	{
		displayName: 'Disk (GB)',
		name: 'poolDiskGb',
		type: 'number',
		required: true,
		default: 40,
		typeOptions: { minValue: 0, numberStepSize: 1 },
		description: 'GB of disk in the pool, a whole number within the bounds in Pool → Get Menu',
		displayOptions: { show: { resource: ['pool'], operation: operations } },
		routing: { send: { type: 'body', property: 'diskGb' } },
	},
];

/**
 * The Sandbox Pool resource: the space's pool, what its Sandbox Cubes use of it, the fixed sizes
 * and a price preview, and buying or resizing it. Each operation maps to one operation of the
 * published OpenAPI spec under /spaces/{spaceId}/pool.
 */
export const poolProperties: INodeProperties[] = [
	{
		displayName: 'Operation',
		name: 'operation',
		type: 'options',
		noDataExpression: true,
		displayOptions: { show: { resource: ['pool'] } },
		options: [
			{
				name: 'Get',
				value: 'get',
				action: 'Get the sandbox pool',
				description:
					"The space's billing state (exempt, no_plan, no_pool or active) and its Sandbox Pool: size, monthly price, period and any change scheduled for the end of it. A plan gives credit and features, never a pool. Needs billing.view.",
				routing: { request: { method: 'GET', url: `=/spaces/${SPACE}/pool` } },
			},
			{
				name: 'Get Menu',
				value: 'menu',
				action: 'Get the sandbox pool menu',
				description:
					'The fixed pool sizes with their monthly price, and the bounds a custom size must stay within. Needs billing.view.',
				routing: { request: { method: 'GET', url: `=/spaces/${SPACE}/pool/menu` } },
			},
			{
				name: 'Get Usage',
				value: 'usage',
				action: 'Get the sandbox pool usage',
				description:
					'What the space Sandbox Cubes use of the pool against what is bought, the Cube counts and the stopped-Cube limit. Needs billing.view.',
				routing: { request: { method: 'GET', url: `=/spaces/${SPACE}/pool/usage` } },
			},
			{
				name: 'Preview Change',
				value: 'preview',
				action: 'Preview a sandbox pool change',
				description:
					'Price a pool size without changing anything: what it charges now, at the end of the period and at the next renewal. Needs billing.view.',
				routing: { request: { method: 'POST', url: `=/spaces/${SPACE}/pool/preview` } },
			},
			{
				name: 'Set',
				value: 'set',
				action: 'Buy or resize the sandbox pool',
				description:
					'Buy the first pool or resize it. This moves money: an increase is charged now, prorated to the day. A decrease takes effect at the end of the period and is refused while the space uses more than the new size. vCPU 0 with Disk 0 cancels the pool at the end of the period. Needs billing.manage.',
				routing: { request: { method: 'PUT', url: `=/spaces/${SPACE}/pool` } },
			},
		],
		default: 'get',
	},
	{
		displayName: 'Space ID',
		name: 'spaceId',
		type: 'string',
		required: true,
		default: '',
		description: 'The ID of the Space whose pool to read or change',
		displayOptions: { show: { resource: ['pool'] } },
	},
	...poolSize(['preview', 'set']),
	{
		displayName: 'Options',
		name: 'poolSetOptions',
		type: 'collection',
		placeholder: 'Add Option',
		default: {},
		displayOptions: { show: { resource: ['pool'], operation: ['set'] } },
		options: [
			{
				displayName: 'Request ID',
				name: 'requestId',
				type: 'string',
				default: '',
				description:
					'A unique ID of 8 to 64 characters for this change. Running it again with the same ID never charges an increase twice.',
				routing: { send: { type: 'body', property: 'requestId' } },
			},
			idempotencyKeyOption,
		],
	},
];
