import type { INodeType, INodeTypeDescription } from 'n8n-workflow';

import { basicAuthPreSend } from './basic-auth';
import { domainAddPostReceive } from './domain-add';
import { extendPreSend } from './extend';
import { CUBE_BILLING_OPERATION_VALUES, cubeBillingProperties, poolProperties } from './pool';
import { extraResourceProperties } from './resources';
import {
	backupSharesPagination,
	COMMA_LIST,
	idempotencyKeyOption,
	idempotencyKeyPreSend,
	JSON_VALUE,
	labelsOption,
	listPagination,
	listPagingProperties,
} from './shared';

/**
 * Krova Cloud node (declarative style).
 *
 * Talks to the Krova Cloud REST API (https://krova.cloud/api/v1) via n8n's
 * declarative routing — every operation maps to a real endpoint from the
 * published OpenAPI spec. Authentication is the X-API-KEY header, injected by
 * the KrovaApi credential.
 */
export class Krova implements INodeType {
	description: INodeTypeDescription = {
		displayName: 'Krova Cloud',
		name: 'krova',
		icon: 'file:krova.svg',
		group: ['transform'],
		// Version 2 added Return All to Cube List, on by default. A workflow saved at
		// version 1 stores no Return All, and keeps the one request it always made:
		// the version 1 copies of Return All and Limit below default to the old
		// behavior. New nodes are version 2.
		version: [1, 2],
		defaultVersion: 2,
		subtitle: '={{ $parameter["operation"] + ": " + $parameter["resource"] }}',
		description: 'Provision and manage Krova Cloud Cubes and read the platform catalog',
		defaults: {
			name: 'Krova Cloud',
		},
		inputs: ['main'],
		outputs: ['main'],
		credentials: [
			{
				name: 'krovaApi',
				required: true,
			},
		],
		requestDefaults: {
			baseURL: '={{ $credentials.baseUrl }}',
			headers: {
				Accept: 'application/json',
				'Content-Type': 'application/json',
			},
		},
		properties: [
			// ------------------------------------------------------------------
			//         Resource
			// ------------------------------------------------------------------
			{
				displayName: 'Resource',
				name: 'resource',
				type: 'options',
				noDataExpression: true,
				options: [
					{
						name: 'Backup',
						value: 'backup',
					},
					{
						name: 'Backup Share',
						value: 'backupShare',
					},
					{
						name: 'Catalog',
						value: 'catalog',
					},
					{
						name: 'Cube',
						value: 'cube',
					},
					{
						name: 'Domain',
						value: 'domain',
					},
					{
						name: 'Import',
						value: 'import',
					},
					{
						name: 'Pool',
						value: 'pool',
					},
					{
						name: 'Preview',
						value: 'preview',
					},
					{
						name: 'Snapshot',
						value: 'snapshot',
					},
					{
						name: 'Space',
						value: 'space',
					},
					{
						name: 'TCP Mapping',
						value: 'tcpMapping',
					},
					{
						name: 'Template',
						value: 'template',
					},
					{
						name: 'Webhook',
						value: 'webhook',
					},
				],
				default: 'cube',
			},

			// ------------------------------------------------------------------
			//         Cube: Operations
			// ------------------------------------------------------------------
			{
				displayName: 'Operation',
				name: 'operation',
				type: 'options',
				noDataExpression: true,
				displayOptions: {
					show: {
						resource: ['cube'],
					},
				},
				options: [
					{
						name: 'Create',
						value: 'create',
						action: 'Create a cube',
						description: 'Create a new Cube in a Space',
						routing: {
							request: {
								method: 'POST',
								url: '=/spaces/{{ encodeURIComponent($parameter["spaceId"]) }}/cubes',
							},
						},
					},
					{
						name: 'Delete',
						value: 'delete',
						action: 'Delete a cube',
						description: 'Delete a Cube (asynchronous)',
						routing: {
							request: {
								method: 'DELETE',
								url: '=/spaces/{{ encodeURIComponent($parameter["spaceId"]) }}/cubes/{{ encodeURIComponent($parameter["cubeId"]) }}',
							},
						},
					},
					{
						name: 'Extend',
						value: 'extend',
						action: 'Extend a cube deadline',
						description:
							'Move a Cube\'s delete deadline later: set it to a number of minutes from now, from 5 to 43200 (30 days). The new deadline replaces the old one, it is not added to it. It reads the Cube first and stops, sending nothing, when the Cube has no deadline (extending would create one) or when the new deadline would be earlier than the current one (extending would shorten it). Krova sends a cube.expiring webhook when a deadline is less than 10 minutes away, and again if you move it. Not allowed on a Cube with termination protection.',
						routing: {
							request: {
								method: 'PATCH',
								url: '=/spaces/{{ encodeURIComponent($parameter["spaceId"]) }}/cubes/{{ encodeURIComponent($parameter["cubeId"]) }}',
								body: {
									deleteAfter: '={{ $parameter["deleteAfterMinutes"] }}',
								},
							},
							send: {
								preSend: [extendPreSend],
							},
						},
					},
					{
						name: 'Get',
						value: 'get',
						action: 'Get a cube',
						description: 'Retrieve a single Cube by ID',
						routing: {
							request: {
								method: 'GET',
								url: '=/spaces/{{ encodeURIComponent($parameter["spaceId"]) }}/cubes/{{ encodeURIComponent($parameter["cubeId"]) }}',
							},
						},
					},
					{
						name: 'Get SSH Info',
						value: 'getSsh',
						action: 'Get cube SSH info',
						description:
							'Everything needed to SSH into a Cube: host, port, the login user, and any pinned host keys. Read the user here instead of guessing: it is ubuntu or debian on Cubes made from images that ship a default user, and root on older Cubes.',
						routing: {
							request: {
								method: 'GET',
								url: '=/spaces/{{ encodeURIComponent($parameter["spaceId"]) }}/cubes/{{ encodeURIComponent($parameter["cubeId"]) }}/ssh',
							},
						},
					},
					{
						name: 'List',
						value: 'list',
						action: 'List cubes',
						description:
							'List the Cubes in a Space. The API returns 10 a page, so Return All reads every page, 100 at a time, and gives one item per page, each with a cubes list and its pagination. With Return All off, one request returns up to Limit Cubes, at most 100.',
						routing: {
							request: {
								method: 'GET',
								url: '=/spaces/{{ encodeURIComponent($parameter["spaceId"]) }}/cubes',
							},
							operations: {
								pagination: {
									type: 'generic',
									properties: {
										// Each response is one item, `{ cubes, pagination }`. Ask for the
										// next page until the one just read was the last.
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
							},
						},
					},
					{
						name: 'Pause',
						value: 'pause',
						action: 'Pause a cube',
						description:
							'Pause a running Cube with its memory (asynchronous). CPU and RAM are freed (a paused Sandbox gives its vCPU and RAM back to the pool, and its disk plus the memory file still count against it; a monthly Cube keeps its monthly price); Resume carries on where it left off, with processes and in-memory state intact (open network connections reset). While paused, Start, Restart, Resize, Restore and Set SSH Port are refused with 409. A Cube with more than 32 GB of RAM, or in a space with no plan, cannot pause, and a pause lasts at most 7 days, then the Cube is powered off.',
						routing: {
							request: {
								method: 'POST',
								url: '=/spaces/{{ encodeURIComponent($parameter["spaceId"]) }}/cubes/{{ encodeURIComponent($parameter["cubeId"]) }}/pause',
							},
						},
					},
					{
						name: 'Power Off',
						value: 'power-off',
						action: 'Power off a cube',
						description:
							'Power off a running Cube (preserves data, frees host RAM). A powered-off Sandbox gives its vCPU and RAM back to the pool but its disk still counts against it, and a monthly Cube keeps its monthly price, so powering off does not change the bill. A Sandbox stop is refused with 409 stopped_limit when the space already holds the most stopped or paused Sandboxes it may. If the Cube has deleteWhenStopped on, powering it off deletes it and its disk, so run Get on the Cube first and check Delete When Stopped.',
						routing: {
							request: {
								method: 'POST',
								url: '=/spaces/{{ encodeURIComponent($parameter["spaceId"]) }}/cubes/{{ encodeURIComponent($parameter["cubeId"]) }}/power-off',
							},
						},
					},
					{
						name: 'Resize',
						value: 'resize',
						action: 'Resize a cube',
						description:
							'Change a Cube vCPU, RAM and/or disk (asynchronous). Add only the dimensions to change. Disk can only grow. The answer says whether the change is applied live or restarts the Cube. A Sandbox must fit in the Sandbox Pool; a monthly Cube moves between its five sizes, and a bigger size charges the price difference now (needs billing.manage). A monthly Cube made smaller queues nothing: state is scheduled and scheduledFor is when it takes effect. Refused with 409 while the Cube is paused.',
						routing: {
							request: {
								method: 'POST',
								url: '=/spaces/{{ encodeURIComponent($parameter["spaceId"]) }}/cubes/{{ encodeURIComponent($parameter["cubeId"]) }}/resize',
							},
						},
					},
					{
						name: 'Restart',
						value: 'restart',
						action: 'Restart a cube',
						description:
							'Cold-restart a running Cube. Boots against the host current kernel, preserving the disk. The only way to pick up a refreshed guest kernel, as a reboot issued inside the Cube cannot change it. Requires the Cube to be running.',
						routing: {
							request: {
								method: 'POST',
								url: '=/spaces/{{ encodeURIComponent($parameter["spaceId"]) }}/cubes/{{ encodeURIComponent($parameter["cubeId"]) }}/restart',
							},
						},
					},
					{
						name: 'Resume',
						value: 'resume',
						action: 'Resume a paused cube',
						description:
							'Resume a paused Cube (asynchronous). The memory is loaded back and the Cube carries on where it left off. Bills the 60-second start minimum. If the memory cannot be loaded the Cube ends stopped with its disk intact: use Start.',
						routing: {
							request: {
								method: 'POST',
								url: '=/spaces/{{ encodeURIComponent($parameter["spaceId"]) }}/cubes/{{ encodeURIComponent($parameter["cubeId"]) }}/resume',
							},
						},
					},
					{
						name: 'Set SSH Port',
						value: 'setSshPort',
						action: 'Set cube SSH port',
						description:
							'Change the port INSIDE the Cube that SSH is forwarded to (default 22). It is the Cube side of the mapping, not the host port you connect to. A port nothing listens on makes SSH unreachable.',
						routing: {
							request: {
								method: 'PUT',
								url: '=/spaces/{{ encodeURIComponent($parameter["spaceId"]) }}/cubes/{{ encodeURIComponent($parameter["cubeId"]) }}/ssh-port',
							},
						},
					},
					{
						name: 'Set Termination Protection',
						value: 'setTerminationProtection',
						action: 'Set termination protection',
						description:
							'Toggle a Cube\'s termination-protection flag. While enabled, customer-initiated delete calls (this operation included) are refused by the server with HTTP 409 and the flag must be turned off first. Power-off, wake, restart, restore, network-reset, and snapshot operations are not affected by the flag. Idempotent: passing the current value is a server-side no-op.',
						routing: {
							request: {
								method: 'PATCH',
								url: '=/spaces/{{ encodeURIComponent($parameter["spaceId"]) }}/cubes/{{ encodeURIComponent($parameter["cubeId"]) }}',
								body: {
									terminationProtection: '={{ $parameter["terminationProtection"] }}',
								},
							},
						},
					},
					{
						name: 'Start',
						value: 'wake',
						action: 'Start a cube',
						description: 'Start a stopped Cube. A paused Cube is refused with 409: use Resume.',
						routing: {
							request: {
								method: 'POST',
								url: '=/spaces/{{ encodeURIComponent($parameter["spaceId"]) }}/cubes/{{ encodeURIComponent($parameter["cubeId"]) }}/wake',
							},
						},
					},
					{
						name: 'Update',
						value: 'update',
						action: 'Update cube settings',
						description:
							'Change several settings of a Cube in one request: rename it, replace its labels, set the idle timeout and action, turn the sandbox shortcut on or off, set the delete deadline, Delete When Stopped, automatic snapshots, the backup kept on delete, and termination protection. Add only the fields to change; the API checks every field before it applies any. A delete deadline can delete the Cube sooner: to only push one later, use Extend.',
						routing: {
							request: {
								method: 'PATCH',
								url: '=/spaces/{{ encodeURIComponent($parameter["spaceId"]) }}/cubes/{{ encodeURIComponent($parameter["cubeId"]) }}',
							},
						},
					},
					// Monthly and pool billing. Written out here, not spread from pool.ts, because the
					// n8n lint rules read the options of an operation as literal objects.
					{
						name: 'Cancel Monthly',
						value: 'cancel',
						action: 'Cancel a monthly cube',
						description:
							'Cancel a monthly Cube at the end of the month it already paid for: it keeps running until then, is then deleted with its disk, and is not renewed. Nothing is charged or refunded. A monthly Cube cannot be deleted any other way. Undo it with Undo Cancel before then.',
						routing: {
							request: {
								method: 'POST',
								url: '=/spaces/{{ encodeURIComponent($parameter["spaceId"]) }}/cubes/{{ encodeURIComponent($parameter["cubeId"]) }}/cancel',
							},
						},
					},
					{
						name: 'Convert Legacy to Sandbox',
						value: 'convert',
						action: 'Convert a legacy cube to a sandbox',
						description:
							'Move a legacy (hourly) Cube into the Sandbox Pool: one final hourly charge, then none. Refused when the Cube is over the largest Sandbox or the pool has no room. It cannot be undone.',
						routing: {
							request: {
								method: 'POST',
								url: '=/spaces/{{ encodeURIComponent($parameter["spaceId"]) }}/cubes/{{ encodeURIComponent($parameter["cubeId"]) }}/convert',
							},
						},
					},
					{
						name: 'Demote Monthly to Sandbox',
						value: 'demote',
						action: 'Demote a monthly cube to a sandbox',
						description:
							'Move a monthly Cube into the Sandbox Pool when its paid month ends, with no refund. Checked again then: with no room in the pool the Cube stays monthly. Undo it with Undo Demote before then.',
						routing: {
							request: {
								method: 'POST',
								url: '=/spaces/{{ encodeURIComponent($parameter["spaceId"]) }}/cubes/{{ encodeURIComponent($parameter["cubeId"]) }}/demote',
							},
						},
					},
					{
						name: 'Migrate Legacy to Monthly',
						value: 'migrate',
						action: 'Migrate a legacy cube to monthly billing',
						description: 'Move a legacy (hourly) Cube to monthly billing at its exact size: one final hourly charge, then the flat monthly price charged now',
						routing: {
							request: {
								method: 'POST',
								url: '=/spaces/{{ encodeURIComponent($parameter["spaceId"]) }}/cubes/{{ encodeURIComponent($parameter["cubeId"]) }}/migrate',
							},
						},
					},
					{
						name: 'Promote Sandbox to Monthly',
						value: 'promote',
						action: 'Promote a sandbox to a monthly cube',
						description: 'Move a Sandbox out of the pool to a monthly Cube: the full monthly price of its size is charged now (plan credit, then the balance, then the saved card)',
						routing: {
							request: {
								method: 'POST',
								url: '=/spaces/{{ encodeURIComponent($parameter["spaceId"]) }}/cubes/{{ encodeURIComponent($parameter["cubeId"]) }}/promote',
							},
						},
					},
					{
						name: 'Undo Cancel',
						value: 'undo-cancel',
						action: 'Undo the cancel of a monthly cube',
						description: 'Take back a scheduled cancel, so the monthly Cube renews at the end of its paid month',
						routing: {
							request: {
								method: 'POST',
								url: '=/spaces/{{ encodeURIComponent($parameter["spaceId"]) }}/cubes/{{ encodeURIComponent($parameter["cubeId"]) }}/undo-cancel',
							},
						},
					},
					{
						name: 'Undo Demote',
						value: 'undo-demote',
						action: 'Undo the demote of a monthly cube',
						description: 'Clear a scheduled demote. It does nothing when none is scheduled.',
						routing: {
							request: {
								method: 'DELETE',
								url: '=/spaces/{{ encodeURIComponent($parameter["spaceId"]) }}/cubes/{{ encodeURIComponent($parameter["cubeId"]) }}/demote',
							},
						},
					},
				],
				default: 'list',
			},

			// ------------------------------------------------------------------
			//         Cube: Shared fields
			// ------------------------------------------------------------------
			{
				displayName: 'Space ID',
				name: 'spaceId',
				type: 'string',
				required: true,
				default: '',
				description: 'The ID of the Space that owns the Cube',
				displayOptions: {
					show: {
						resource: ['cube'],
					},
				},
			},
			{
				displayName: 'Cube ID',
				name: 'cubeId',
				type: 'string',
				required: true,
				default: '',
				description: 'The ID of the Cube to act on',
				displayOptions: {
					show: {
						resource: ['cube'],
						operation: [
							'get',
							'getSsh',
							'delete',
							'extend',
							'pause',
							'power-off',
							'resize',
							'restart',
							'resume',
							'setSshPort',
							'setTerminationProtection',
							'update',
							'wake',
							...CUBE_BILLING_OPERATION_VALUES,
						],
					},
				},
			},

			// ------------------------------------------------------------------
			//         Cube: List fields
			// ------------------------------------------------------------------
			// Return All and Limit are declared twice, once for node version 1 and once
			// for version 2, because n8n has no per-version default. The two copies of a
			// name never show together, so n8n picks the one for the node's version.
			// Version 1 (a workflow saved before Return All existed) defaults Return All
			// to off and Limit to 10, the API's own page size: one request, the first 10
			// Cubes, exactly what that node returned before.
			{
				displayName: 'Return All',
				name: 'returnAll',
				type: 'boolean',
				default: false,
				description: 'Whether to return all results or only up to a given limit',
				displayOptions: { show: { '@version': [1], resource: ['cube'], operation: ['list'] } },
				routing: { send: { paginate: '={{ $value }}' } },
			},
			{
				displayName: 'Limit',
				name: 'limit',
				type: 'number',
				// The linter wants 50 on every Limit. This one is 10 on purpose: it is the
				// API's page size, so a node saved before Return All existed returns the same
				// 10 Cubes it always did.
				// eslint-disable-next-line n8n-nodes-base/node-param-default-wrong-for-limit
				default: 10,
				typeOptions: { minValue: 1, numberStepSize: 1 },
				description: 'Max number of results to return',
				displayOptions: {
					show: { '@version': [1], resource: ['cube'], operation: ['list'], returnAll: [false] },
				},
				// The API gives at most 100 Cubes on a page, so a larger Limit is sent as 100.
				routing: { send: { type: 'query', property: 'limit', value: '={{ Math.min($value, 100) }}' } },
			},
			{
				displayName: 'Return All',
				name: 'returnAll',
				type: 'boolean',
				default: true,
				description: 'Whether to return all results or only up to a given limit',
				displayOptions: {
					show: { '@version': [{ _cnd: { gte: 2 } }], resource: ['cube'], operation: ['list'] },
				},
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
					show: { '@version': [{ _cnd: { gte: 2 } }], resource: ['cube'], operation: ['list'], returnAll: [false] },
				},
				// The API gives at most 100 Cubes on a page, so a larger Limit is sent as 100.
				routing: { send: { type: 'query', property: 'limit', value: '={{ Math.min($value, 100) }}' } },
			},

			// ------------------------------------------------------------------
			//         Cube: Create fields
			// ------------------------------------------------------------------
			{
				displayName: 'Name',
				name: 'name',
				type: 'string',
				required: true,
				default: '',
				description: 'A human-readable name for the Cube',
				displayOptions: {
					show: {
						resource: ['cube'],
						operation: ['create'],
					},
				},
				routing: {
					send: {
						type: 'body',
						property: 'name',
					},
				},
			},
			{
				displayName: 'Image',
				name: 'image',
				type: 'string',
				default: '',
				description:
					'The OS image slug or ID to boot (see the Catalog → Get Images operation for available values). Required unless you add a Snapshot ID under Additional Fields, which takes the snapshot image: leave this empty then, because sending both is a 400.',
				displayOptions: {
					show: {
						resource: ['cube'],
						operation: ['create'],
					},
				},
				routing: {
					send: {
						type: 'body',
						property: 'image',
						// An empty Image is not sent, so a Cube made from a snapshot sends no image.
						value: '={{ $value === "" ? undefined : $value }}',
					},
				},
			},
			{
				displayName: 'SSH Public Key',
				name: 'sshPublicKey',
				type: 'string',
				required: true,
				default: '',
				description:
					'SSH public key written to /root/.ssh/authorized_keys at boot. Must start with ssh-ed25519, ssh-rsa, ecdsa-sha2-*, ssh-dss, or sk-*@openssh.com.',
				displayOptions: {
					show: {
						resource: ['cube'],
						operation: ['create'],
					},
				},
				routing: {
					send: {
						type: 'body',
						property: 'sshPublicKey',
					},
				},
			},
			{
				displayName: 'vCPU',
				name: 'vcpu',
				type: 'number',
				required: true,
				default: 1,
				typeOptions: {
					minValue: 1,
					numberStepSize: 1,
				},
				description:
					'Number of virtual CPUs. Defaults to a per-space cap of 16, which can be raised for your space.',
				displayOptions: {
					show: {
						resource: ['cube'],
						operation: ['create'],
					},
				},
				routing: {
					send: {
						type: 'body',
						property: 'resources.vcpu',
					},
				},
			},
			{
				displayName: 'RAM (GB)',
				name: 'ramGb',
				type: 'number',
				required: true,
				default: 1,
				typeOptions: {
					minValue: 1,
					numberStepSize: 1,
				},
				description:
					'Amount of RAM in whole gibibytes. Defaults to a per-space cap of 32 GB, which can be raised for your space.',
				displayOptions: {
					show: {
						resource: ['cube'],
						operation: ['create'],
					},
				},
				routing: {
					send: {
						type: 'body',
						property: 'resources.ramGb',
					},
				},
			},
			{
				displayName: 'Disk (GB)',
				name: 'diskGb',
				type: 'number',
				required: true,
				default: 10,
				typeOptions: {
					minValue: 5,
					numberStepSize: 5,
				},
				description:
					'Disk size in gibibytes (minimum 5, in steps of 5). Defaults to a per-space cap of 100 GB, which can be raised for your space. For a Cube made from a snapshot it cannot be smaller than the source Cube disk.',
				displayOptions: {
					show: {
						resource: ['cube'],
						operation: ['create'],
					},
				},
				routing: {
					send: {
						type: 'body',
						property: 'resources.diskGb',
					},
				},
			},
			{
				displayName: 'Additional Fields',
				name: 'additionalFields',
				type: 'collection',
				placeholder: 'Add Field',
				default: {},
				displayOptions: {
					show: {
						resource: ['cube'],
						operation: ['create'],
					},
				},
				options: [
					// The sandbox options. Each is sent only when added, so a Create saved
					// before they existed sends exactly what it sent then. The wording is
					// the API's own, trimmed to what a Create can do.
					{
						displayName: 'Auto Snapshots',
						name: 'autoSnapshots',
						type: 'boolean',
						default: false,
						description:
							"Whether to take automatic snapshots of the Cube on your plan's schedule. The API default is on, so add this field only to turn them off (set to false).",
						routing: { send: { type: 'body', property: 'autoSnapshots' } },
					},
					{
						displayName: 'Backup On Delete',
						name: 'backupOnDelete',
						type: 'boolean',
						default: false,
						description:
							'Whether to keep a backup of the Cube when Krova deletes it for you (Delete After, Delete When Stopped or an idle delete). The API default is on, so add this field only to turn it off (set to false). Backups are billed by stored size.',
						routing: { send: { type: 'body', property: 'backupOnDelete' } },
					},
					{
						displayName: 'Billing',
						name: 'billing',
						type: 'options',
						options: [
							{
								name: 'Monthly',
								value: 'monthly',
								description:
									'A Cube with a flat monthly price, charged now. Its size must be one of the five sizes in Catalog → Get Pricing (cubeSizes). Needs billing.manage as well.',
							},
							{
								name: 'Sandbox Pool',
								value: 'pool',
								description: "A Sandbox drawn from the space's Sandbox Pool. It has no price of its own.",
							},
						],
						default: 'pool',
						description:
							'Which rail pays for the Cube. Leave it out to let the space decide.',
						routing: { send: { type: 'body', property: 'billing' } },
					},
					{
						displayName: 'Delete After (Minutes)',
						name: 'deleteAfter',
						type: 'number',
						typeOptions: {
							minValue: 5,
							maxValue: 43200,
							numberStepSize: 1,
						},
						default: 1440,
						description:
							'Delete the Cube this many whole minutes from now, from 5 to 43200 (30 days). The response returns the deadline as deleteAt. Not allowed on a Cube with termination protection.',
						routing: {
							send: {
								type: 'body',
								property: 'deleteAfter',
							},
						},
					},
					{
						displayName: 'Delete When Stopped',
						name: 'deleteWhenStopped',
						type: 'boolean',
						default: true,
						description:
							'Whether to delete the Cube when it stops, instead of keeping it stopped. Not allowed on a Cube with termination protection.',
						routing: {
							send: {
								type: 'body',
								property: 'deleteWhenStopped',
							},
						},
					},
					idempotencyKeyOption,
					{
						displayName: 'Idle Action',
						name: 'idleAction',
						type: 'options',
						default: 'stop',
						description:
							'What happens when the Cube has been idle for the idle timeout. "Delete" needs an Idle Timeout and is not allowed on a Cube with termination protection. "Pause" needs an Idle Timeout too and is not available in a space with no plan.',
						options: [
							{ name: 'Delete', value: 'delete', description: 'Delete the Cube' },
							{
								name: 'Pause',
								value: 'pause',
								description:
									'Pause the Cube with its memory (if the pause fails three times the Cube is powered off instead)',
							},
							{ name: 'Stop', value: 'stop', description: 'Power the Cube off (the default)' },
						],
						routing: {
							send: {
								type: 'body',
								property: 'idleAction',
							},
						},
					},
					{
						displayName: 'Idle Timeout (Minutes)',
						name: 'idleTimeoutMinutes',
						type: 'number',
						typeOptions: {
							minValue: 10,
							maxValue: 10080,
							numberStepSize: 1,
						},
						default: 60,
						description:
							'Minutes without activity after which Krova powers the Cube off, or deletes it when Idle Action is Delete. A Cube counts as idle when no web terminal or SSH session is open and its CPU stays under 5% busy with a 5-minute load average under 0.1. From 10 to 10080 (7 days).',
						routing: {
							send: {
								type: 'body',
								property: 'idleTimeoutMinutes',
							},
						},
					},
					{
						displayName: 'Labels',
						name: 'labels',
						type: 'fixedCollection',
						typeOptions: {
							multipleValues: true,
						},
						placeholder: 'Add Label',
						default: {},
						description:
							'Key/value labels, up to 32 per Cube. Keys use lowercase letters, digits, dots, underscores and hyphens, 1 to 63 characters, start and end with a letter or digit, and can\'t start with "krova.". Values use letters, digits, dots, underscores and hyphens, up to 63 characters, and can be empty.',
						options: [
							{
								displayName: 'Label',
								name: 'label',
								values: [
									{
										displayName: 'Key',
										name: 'key',
										type: 'string',
										default: '',
									},
									{
										displayName: 'Value',
										name: 'value',
										type: 'string',
										default: '',
									},
								],
							},
						],
						routing: {
							send: {
								type: 'body',
								property: 'labels',
								// The pairs as one object. Built with a Map so a key like __proto__ stays a key.
								value:
									'={{ Object.fromEntries(new Map(($value.label ?? []).map(l => [l.key, l.value]))) }}',
							},
						},
					},
					{
						displayName: 'Region',
						name: 'region',
						type: 'string',
						default: '',
						description:
							'Region slug from the Catalog → Get Regions operation. Leave empty, or enter auto, to let Krova pick any region with capacity.',
						routing: {
							send: {
								type: 'body',
								property: 'region',
							},
						},
					},
					{
						displayName: 'Sandbox',
						name: 'sandbox',
						type: 'boolean',
						default: true,
						description:
							'Whether to make this a disposable Cube. It deletes itself after 24 hours, and automatic snapshots and the backup kept on delete are off. Anything else you send in the same request wins over the shortcut, but a sandbox must still delete itself: keep the 24-hour deadline, or send Delete When Stopped or Idle Action Delete in place of it.',
						routing: {
							send: {
								type: 'body',
								property: 'sandbox',
							},
						},
					},
					{
						displayName: 'Snapshot ID',
						name: 'snapshotId',
						type: 'string',
						default: '',
						description:
							'Create the Cube from this completed snapshot or template (see Template → List) instead of from an image. The Cube takes the snapshot image, so leave Image empty. Disk (GB) cannot be smaller than the source Cube disk, and User Data cannot be sent with it.',
						routing: { send: { type: 'body', property: 'snapshotId' } },
					},
					{
						displayName: 'Termination Protection',
						name: 'terminationProtection',
						type: 'boolean',
						default: true,
						description:
							'Whether to create the Cube with termination protection already on, so it is never briefly deletable. While on, a delete call returns 409 until it is turned off.',
						routing: { send: { type: 'body', property: 'terminationProtection' } },
					},
					{
						displayName: 'User Data',
						name: 'userData',
						type: 'string',
						typeOptions: {
							rows: 4,
						},
						default: '',
						description: 'Cloud-init script run at first boot (max 16 KB)',
						routing: {
							send: {
								type: 'body',
								property: 'userData',
							},
						},
					},
				],
			},

			// ------------------------------------------------------------------
			//         Cube: Action options (idempotency key, force)
			// ------------------------------------------------------------------
			{
				displayName: 'Options',
				name: 'cubeActionOptions',
				type: 'collection',
				placeholder: 'Add Option',
				default: {},
				displayOptions: {
					show: {
						resource: ['cube'],
						operation: ['delete', 'pause', 'restart', 'resume', 'wake', ...CUBE_BILLING_OPERATION_VALUES],
					},
				},
				options: [idempotencyKeyOption],
			},
			...cubeBillingProperties,
			{
				displayName: 'Options',
				name: 'powerOffOptions',
				type: 'collection',
				placeholder: 'Add Option',
				default: {},
				displayOptions: { show: { resource: ['cube'], operation: ['power-off'] } },
				options: [
					{
						displayName: 'Force',
						name: 'force',
						type: 'boolean',
						default: true,
						description:
							'Whether to kill the Cube process at once instead of asking the guest to shut down and waiting about 30 seconds. The guest gets no chance to unmount its disk, so the next start may run a filesystem check. A forced request while a power-off is already queued or running is refused with 409. Add it only when a normal power-off did not work.',
						routing: { send: { type: 'body', property: 'force' } },
					},
					idempotencyKeyOption,
				],
			},

			// ------------------------------------------------------------------
			//         Cube: Resize fields
			// ------------------------------------------------------------------
			{
				displayName: 'Resize To',
				name: 'resizeFields',
				type: 'collection',
				placeholder: 'Add Dimension',
				default: {},
				description: 'Add at least one of vCPU, RAM and Disk; the others keep their size',
				displayOptions: { show: { resource: ['cube'], operation: ['resize'] } },
				options: [
					{
						displayName: 'Disk (GB)',
						name: 'diskGb',
						type: 'number',
						default: 10,
						typeOptions: { minValue: 5, numberStepSize: 5 },
						description: 'New disk in GB. It can only grow.',
						routing: { send: { type: 'body', property: 'resources.diskGb' } },
					},
					idempotencyKeyOption,
					{
						displayName: 'RAM (GB)',
						name: 'ramGb',
						type: 'number',
						default: 1,
						typeOptions: { minValue: 1, numberStepSize: 1 },
						description: 'New RAM in whole gibibytes',
						routing: { send: { type: 'body', property: 'resources.ramGb' } },
					},
					{
						displayName: 'vCPU',
						name: 'vcpu',
						type: 'number',
						default: 1,
						typeOptions: { minValue: 1, numberStepSize: 1 },
						description: 'New number of virtual CPUs',
						routing: { send: { type: 'body', property: 'resources.vcpu' } },
					},
				],
			},

			// ------------------------------------------------------------------
			//         Cube: Set SSH Port field
			// ------------------------------------------------------------------
			{
				displayName: 'Cube Port',
				name: 'sshCubePort',
				type: 'number',
				required: true,
				default: 22,
				typeOptions: { minValue: 1, maxValue: 65535 },
				description: 'The port inside the Cube that sshd listens on',
				displayOptions: { show: { resource: ['cube'], operation: ['setSshPort'] } },
				routing: { send: { type: 'body', property: 'cubePort' } },
			},

			// ------------------------------------------------------------------
			//         Cube: Update fields
			// ------------------------------------------------------------------
			{
				displayName: 'Update Fields',
				name: 'cubeUpdateFields',
				type: 'collection',
				placeholder: 'Add Field',
				default: {},
				description: 'Add at least one field; a field you leave out keeps its value',
				displayOptions: { show: { resource: ['cube'], operation: ['update'] } },
				options: [
					{
						displayName: 'Auto Snapshots',
						name: 'autoSnapshots',
						type: 'boolean',
						default: true,
						description: "Whether to take automatic snapshots of the Cube on your plan's schedule",
						routing: { send: { type: 'body', property: 'autoSnapshots' } },
					},
					{
						displayName: 'Backup On Delete',
						name: 'backupOnDelete',
						type: 'boolean',
						default: true,
						description:
							'Whether to keep a backup of the Cube when Krova deletes it for you (Delete After, Delete When Stopped or an idle delete). Backups are billed by stored size.',
						routing: { send: { type: 'body', property: 'backupOnDelete' } },
					},
					{
						displayName: 'Delete After (Minutes)',
						name: 'deleteAfter',
						type: 'number',
						default: 1440,
						typeOptions: { minValue: 0, maxValue: 43200, numberStepSize: 1 },
						description:
							'Delete the Cube this many whole minutes from now, from 5 to 43200 (30 days). The deadline is counted from this request, not added to the old one, so it can delete the Cube sooner. 0 removes the deadline. Not allowed on a Cube with termination protection.',
						routing: {
							send: { type: 'body', property: 'deleteAfter', value: '={{ $value === 0 ? null : $value }}' },
						},
					},
					{
						displayName: 'Delete When Stopped',
						name: 'deleteWhenStopped',
						type: 'boolean',
						default: false,
						description:
							'Whether to delete the Cube when it stops, instead of keeping it stopped. Not allowed on a Cube with termination protection.',
						routing: { send: { type: 'body', property: 'deleteWhenStopped' } },
					},
					{
						displayName: 'Idle Action',
						name: 'idleAction',
						type: 'options',
						default: 'stop',
						description:
							'What happens when the Cube has been idle for the idle timeout. "Delete" and "Pause" need an Idle Timeout on the Cube; "Delete" is not allowed on a Cube with termination protection, and "Pause" is not available in a space with no plan.',
						options: [
							{ name: 'Delete', value: 'delete', description: 'Delete the Cube' },
							{ name: 'Pause', value: 'pause', description: 'Pause the Cube with its memory' },
							{ name: 'Stop', value: 'stop', description: 'Power the Cube off (the default)' },
						],
						routing: { send: { type: 'body', property: 'idleAction' } },
					},
					{
						displayName: 'Idle Timeout (Minutes)',
						name: 'idleTimeoutMinutes',
						type: 'number',
						default: 60,
						typeOptions: { minValue: 0, maxValue: 10080, numberStepSize: 1 },
						description:
							'Minutes without activity after which Krova powers the Cube off (or deletes or pauses it, by Idle Action), from 10 to 10080 (7 days). 0 turns the idle timeout off.',
						routing: {
							send: {
								type: 'body',
								property: 'idleTimeoutMinutes',
								value: '={{ $value === 0 ? null : $value }}',
							},
						},
					},
					labelsOption(
						'Key/value labels, up to 32 per Cube. This REPLACES all existing labels, so add every label you want to keep; with no pairs it clears them. Keys use lowercase letters, digits, dots, underscores and hyphens, 1 to 63 characters, start and end with a letter or digit, and can\'t start with "krova.". Values use letters, digits, dots, underscores and hyphens, up to 63 characters, and can be empty.',
					),
					{
						displayName: 'Name',
						name: 'name',
						type: 'string',
						default: '',
						description:
							'New display name, 1 to 64 printable characters. It does not have to be unique. The hostname inside a running Cube changes on its next cold restart.',
						routing: { send: { type: 'body', property: 'name' } },
					},
					{
						displayName: 'Sandbox',
						name: 'sandbox',
						type: 'boolean',
						default: false,
						description:
							'Whether the Cube is a disposable sandbox. True sets a 24-hour deadline and turns automatic snapshots and the delete backup off. False makes the Cube permanent: the auto-delete is removed and snapshots and the delete backup are turned back on. False cannot be sent with Delete After, Delete When Stopped or Idle Action Delete.',
						routing: { send: { type: 'body', property: 'sandbox' } },
					},
					{
						displayName: 'Termination Protection',
						name: 'terminationProtection',
						type: 'boolean',
						default: true,
						description:
							'Whether to opt the Cube out of customer-initiated deletion. While true, a delete call returns 409 until turned off.',
						routing: { send: { type: 'body', property: 'terminationProtection' } },
					},
				],
			},

			// ------------------------------------------------------------------
			//         Cube: Extend field
			// ------------------------------------------------------------------
			{
				displayName: 'Delete After (Minutes)',
				name: 'deleteAfterMinutes',
				type: 'number',
				required: true,
				default: 60,
				typeOptions: {
					minValue: 5,
					maxValue: 43200,
					numberStepSize: 1,
				},
				description:
					'The new deadline, in whole minutes from now, from 5 to 43200 (30 days). It replaces the current deadline and must be later than it.',
				displayOptions: {
					show: {
						resource: ['cube'],
						operation: ['extend'],
					},
				},
			},

			// ------------------------------------------------------------------
			//         Cube: Set Termination Protection field
			// ------------------------------------------------------------------
			{
				displayName: 'Termination Protection',
				name: 'terminationProtection',
				type: 'boolean',
				required: true,
				default: false,
				description:
					'Whether to opt the Cube out of customer-initiated destruction. While true, a delete call returns 409 until turned off. Idempotent: passing the current value is a no-op.',
				displayOptions: {
					show: {
						resource: ['cube'],
						operation: ['setTerminationProtection'],
					},
				},
			},

			// ------------------------------------------------------------------
			//         Catalog: Operations
			// ------------------------------------------------------------------
			{
				displayName: 'Operation',
				name: 'operation',
				type: 'options',
				noDataExpression: true,
				displayOptions: {
					show: {
						resource: ['catalog'],
					},
				},
				options: [
					{
						name: 'Get Regions',
						value: 'getRegions',
						action: 'Get regions',
						description: 'List regions with available capacity',
						routing: {
							request: {
								method: 'GET',
								url: '/regions',
							},
						},
					},
					{
						name: 'Get Images',
						value: 'getImages',
						action: 'Get images',
						description: 'List available OS images',
						routing: {
							request: {
								method: 'GET',
								url: '/images',
							},
						},
					},
					{
						name: 'Get Pricing',
						value: 'getPricing',
						action: 'Get pricing',
						description:
							'Get the paid plans, the Sandbox Pool prices, the five monthly Cube sizes and the hourly rates of legacy Cubes',
						routing: {
							request: {
								method: 'GET',
								url: '/pricing',
							},
						},
					},
				],
				default: 'getRegions',
			},

			{
				displayName: 'Operation',
				name: 'operation',
				type: 'options',
				noDataExpression: true,
				displayOptions: { show: { resource: ['domain'] } },
				options: [
					{
						name: 'Create',
						value: 'create',
						action: 'Attach domain',
						description:
							'Attach a custom domain to a Cube. A wildcard is refused until you have published the TXT record named in the error.',
						routing: {
							request: {
								method: 'POST',
								url: '=/spaces/{{ encodeURIComponent($parameter["spaceId"]) }}/cubes/{{ encodeURIComponent($parameter["cubeId"]) }}/domains',
								ignoreHttpStatusErrors: true,
							},
							send: { preSend: [basicAuthPreSend] },
							output: { postReceive: [domainAddPostReceive] },
						},
					},
					{
						name: 'Delete',
						value: 'delete',
						action: 'Detach domain',
						description: 'Detach a custom domain from a Cube',
						routing: {
							request: {
								method: 'DELETE',
								url: '=/spaces/{{ encodeURIComponent($parameter["spaceId"]) }}/cubes/{{ encodeURIComponent($parameter["cubeId"]) }}/domains/{{ encodeURIComponent($parameter["mappingId"]) }}',
							},
						},
					},
					{
						name: 'Get DNS Records',
						value: 'records',
						action: 'Get domain DNS records',
						description:
							'The DNS records a domain needs, each checked against live DNS. missing means not published yet, which is the expected state before you create it, never an error; mismatch means something else is there; unknown means Krova could not complete the lookup, which says nothing about your DNS. summary.complete is true once every record is found. Each call does real DNS lookups and is rate limited, so do not run it in a tight loop.',
						routing: {
							request: {
								method: 'GET',
								url: '=/spaces/{{ encodeURIComponent($parameter["spaceId"]) }}/cubes/{{ encodeURIComponent($parameter["cubeId"]) }}/domains/{{ encodeURIComponent($parameter["mappingId"]) }}/records',
							},
						},
					},
					{
						name: 'List',
						value: 'list',
						action: 'List domains',
						description: 'List the custom domains attached to a Cube',
						routing: {
							request: {
								method: 'GET',
								url: '=/spaces/{{ encodeURIComponent($parameter["spaceId"]) }}/cubes/{{ encodeURIComponent($parameter["cubeId"]) }}/domains',
							},
							operations: listPagination(),
						},
					},
					{
						name: 'Update',
						value: 'update',
						action: 'Update domain settings',
						description:
							"Change a domain's settings: the origin scheme, the PROXY protocol, security headers, timeout, request body limit, compression, visitor IP lists, Basic Auth, CORS and header rewrites",
						routing: {
							request: {
								method: 'PATCH',
								url: '=/spaces/{{ encodeURIComponent($parameter["spaceId"]) }}/cubes/{{ encodeURIComponent($parameter["cubeId"]) }}/domains/{{ encodeURIComponent($parameter["mappingId"]) }}',
							},
							send: { preSend: [basicAuthPreSend] },
						},
					},
				],
				default: 'list',
			},

			{
				displayName: 'Space ID',
				name: 'spaceId',
				type: 'string',
				required: true,
				default: '',
				description: 'The ID of the Space that owns the Cube',
				displayOptions: { show: { resource: ['domain'] } },
			},

			{
				displayName: 'Cube ID',
				name: 'cubeId',
				type: 'string',
				required: true,
				default: '',
				description: 'The ID of the Cube',
				displayOptions: { show: { resource: ['domain'] } },
			},

			{
				displayName: 'Domain',
				name: 'domain',
				type: 'string',
				required: true,
				default: '',
				description: 'The domain name to attach, e.g. app.example.com',
				displayOptions: { show: { resource: ['domain'], operation: ['create'] } },
				routing: { send: { type: 'body', property: 'domain' } },
			},

			{
				displayName: 'Port',
				name: 'port',
				type: 'number',
				required: true,
				default: 8080,
				description: 'The in-Cube port to route the domain to',
				typeOptions: { minValue: 1, maxValue: 65535 },
				displayOptions: { show: { resource: ['domain'], operation: ['create'] } },
				routing: { send: { type: 'body', property: 'port' } },
			},

			{
				displayName: 'Origin Scheme',
				name: 'originScheme',
				type: 'options',
				default: 'http',
				description:
					'The transport the edge uses to reach the Cube. Leave as HTTP unless the Cube terminates TLS itself — a control panel holding its own certificate, or an app listening on HTTPS. Visitors are on HTTPS either way.',
				options: [
					{ name: 'HTTP', value: 'http', description: 'Cleartext to the Cube (default)' },
					{ name: 'HTTPS', value: 'https', description: 'The Cube terminates TLS itself' },
				],
				displayOptions: { show: { resource: ['domain'], operation: ['create'] } },
				routing: { send: { type: 'body', property: 'originScheme' } },
			},

			{
				// Same parameter name as the create field above, so a saved Update keeps
				// its value. The default stays HTTP: n8n saves only values that differ
				// from the default, so a saved Update that relied on it must keep
				// sending http. "Leave Unchanged" sends nothing (undefined is dropped
				// from the JSON body), so an Update can change only the PROXY setting.
				displayName: 'Origin Scheme',
				name: 'originScheme',
				type: 'options',
				default: 'http',
				description:
					'The transport the edge uses to reach the Cube. Choose Leave Unchanged to change only other settings; HTTP here switches a Cube that terminates TLS itself back to cleartext.',
				options: [
					{ name: 'HTTP', value: 'http', description: 'Cleartext to the Cube (default)' },
					{ name: 'HTTPS', value: 'https', description: 'The Cube terminates TLS itself' },
					{ name: 'Leave Unchanged', value: 'unchanged', description: 'Do not send the origin scheme' },
				],
				displayOptions: { show: { resource: ['domain'], operation: ['update'] } },
				routing: {
					send: {
						type: 'body',
						property: 'originScheme',
						value: '={{ $value === "unchanged" ? undefined : $value }}',
					},
				},
			},

			{
				// A collection, so a field is sent only when it is added: an Update
				// that existed before these fields sends exactly what it sent then.
				displayName: 'Additional Fields',
				name: 'domainAdditionalFields',
				type: 'collection',
				placeholder: 'Add Field',
				default: {},
				displayOptions: { show: { resource: ['domain'], operation: ['create', 'update'] } },
				// Alphabetical by name, as the n8n lint rule asks.
				options: [
					{
						displayName: 'Basic Auth Password',
						name: 'basicAuthPassword',
						type: 'string',
						typeOptions: { password: true },
						default: '',
						description:
							'The Basic Auth password in plain text, up to 256 characters. Krova hashes it and never returns or stores it. Needs Basic Auth User.',
						routing: { send: { type: 'body', property: 'basicAuthPassword' } },
					},
					{
						displayName: 'Basic Auth User',
						name: 'basicAuthUser',
						type: 'string',
						default: '',
						description:
							'HTTP Basic Auth user name for every request to the domain. Setting it needs Basic Auth Password. Type off, with no password, to remove Basic Auth; off with a password is a user called off.',
						routing: {
							send: {
								type: 'body',
								property: 'basicAuthUser',
								value:
									'={{ $value === "off" && !$parameter["domainAdditionalFields"]?.basicAuthPassword ? null : $value }}',
							},
						},
					},
					{
						displayName: 'Confirm Mixed PROXY Protocol',
						name: 'confirmMixedProxyProtocol',
						type: 'boolean',
						default: false,
						description:
							'Whether to save even though other domains on the same Cube port use a different PROXY protocol setting. Without it such a save fails with 409, naming the other domains.',
						routing: { send: { type: 'body', property: 'confirmMixedProxyProtocol' } },
					},
					{
						displayName: 'CORS Config',
						name: 'corsConfig',
						type: 'json',
						default: '{"allowedOrigins":["https://app.example.com"]}',
						description:
							'Per-domain CORS policy as JSON, applied at the edge: allowedOrigins (exact scheme://host[:port] origins, or ["*"], which cannot be used with allowCredentials), and optional allowedMethods, allowedHeaders, exposedHeaders, allowCredentials and maxAgeSeconds (0 to 86400). The edge answers preflights itself. Type null to turn CORS off.',
						routing: { send: { type: 'body', property: 'corsConfig', value: JSON_VALUE } },
					},
					{
						displayName: 'IP Allow List',
						name: 'ipAllowList',
						type: 'string',
						default: '',
						placeholder: '203.0.113.0/24, 198.51.100.7',
						description:
							'Comma-separated visitor IPs or CIDRs (IPv4 and IPv6), at most 50. When it is not empty only these addresses reach the app. Empty removes the list.',
						routing: { send: { type: 'body', property: 'ipAllowList', value: COMMA_LIST } },
					},
					{
						displayName: 'IP Deny List',
						name: 'ipDenyList',
						type: 'string',
						default: '',
						placeholder: '192.0.2.1',
						description:
							'Comma-separated visitor IPs or CIDRs (IPv4 and IPv6), at most 50. A visitor on it gets a 403. Empty removes the list.',
						routing: { send: { type: 'body', property: 'ipDenyList', value: COMMA_LIST } },
					},
					{
						displayName: 'Max Request Body (MB)',
						name: 'maxRequestBodyMb',
						type: 'number',
						default: 100,
						typeOptions: { minValue: 0, maxValue: 10240, numberStepSize: 1 },
						description:
							'Largest request body the edge accepts, in MB, from 1 to 10240. 0 means no limit (the default).',
						routing: {
							send: { type: 'body', property: 'maxRequestBodyMb', value: '={{ $value === 0 ? null : $value }}' },
						},
					},
					{
						displayName: 'PROXY Protocol',
						name: 'proxyProtocol',
						type: 'options',
						default: 'off',
						description:
							'Send a PROXY protocol header naming the visitor at the start of every connection to the Cube, so the app reads the visitor address from the connection itself. The app must accept PROXY protocol on this port first, or every request to the domain fails. Every domain on the same Cube port needs the same setting.',
						options: [
							{ name: 'Off', value: 'off', description: 'No header (the default)' },
							{ name: 'V1', value: 'v1', description: 'PROXY protocol v1, a line of text' },
							{ name: 'V2', value: 'v2', description: 'PROXY protocol v2, binary' },
						],
						routing: {
							send: {
								type: 'body',
								property: 'proxyProtocol',
								// "Off" is sent as null, which clears the setting.
								value: '={{ $value === "off" ? null : $value }}',
							},
						},
					},
					{
						displayName: 'Request Header Overrides',
						name: 'requestHeaderOverrides',
						type: 'json',
						default: '{"set":{},"remove":[]}',
						description:
							'Rewrites of the request headers as JSON: set adds or overwrites, remove deletes. Type null to clear all of them.',
						routing: { send: { type: 'body', property: 'requestHeaderOverrides', value: JSON_VALUE } },
					},
					{
						displayName: 'Response Compression',
						name: 'responseCompression',
						type: 'boolean',
						default: true,
						description:
							'Whether the edge compresses responses with gzip and zstd. The default is off (a domain behind a CDN is already compressed there).',
						routing: { send: { type: 'body', property: 'responseCompression' } },
					},
					{
						displayName: 'Response Header Overrides',
						name: 'responseHeaderOverrides',
						type: 'json',
						default: '{"set":{},"remove":[]}',
						description:
							'Rewrites of the response headers as JSON: set adds or overwrites, remove deletes. Type null to clear all of them.',
						routing: { send: { type: 'body', property: 'responseHeaderOverrides', value: JSON_VALUE } },
					},
					{
						displayName: 'Response Header Timeout (Seconds)',
						name: 'responseHeaderTimeoutSecs',
						type: 'number',
						default: 300,
						typeOptions: { minValue: 10, maxValue: 3600, numberStepSize: 1 },
						description:
							'Seconds the app may take to send its response headers, from 10 to 3600 (streaming is unaffected). The default is 300.',
						routing: { send: { type: 'body', property: 'responseHeaderTimeoutSecs' } },
					},
					{
						displayName: 'Security Headers Mode',
						name: 'securityHeadersMode',
						type: 'options',
						default: 'enforced',
						description:
							'Whether the edge sets the platform security headers (HSTS, X-Frame-Options and others) or lets the app own them',
						options: [
							{ name: 'App Managed', value: 'app_managed', description: "The app's own headers pass through" },
							{ name: 'Enforced', value: 'enforced', description: 'The edge sets the platform security headers (the default)' },
						],
						routing: { send: { type: 'body', property: 'securityHeadersMode' } },
					},
				],
			},

			{
				displayName: 'Options',
				name: 'domainCreateOptions',
				type: 'collection',
				placeholder: 'Add Option',
				default: {},
				displayOptions: { show: { resource: ['domain'], operation: ['create'] } },
				options: [idempotencyKeyOption],
			},

			{
				displayName: 'Domain Mapping ID',
				name: 'mappingId',
				type: 'string',
				required: true,
				default: '',
				description: 'The domain mapping ID from the List operation',
				displayOptions: { show: { resource: ['domain'], operation: ['delete', 'records', 'update'] } },
			},

			{
				displayName: 'Operation',
				name: 'operation',
				type: 'options',
				noDataExpression: true,
				displayOptions: { show: { resource: ['backup'] } },
				options: [
					{
						name: 'Get',
						value: 'get',
						action: 'Get backup',
						description: 'Get one backup',
						routing: {
							request: {
								method: 'GET',
								url: '=/spaces/{{ encodeURIComponent($parameter["spaceId"]) }}/backups/{{ encodeURIComponent($parameter["backupId"]) }}',
							},
						},
					},
					{
						name: 'Get Download Link',
						value: 'getDownloadLink',
						action: 'Get backup download link',
						description:
							'Get a link to download the backup .cube archive. It is valid for 15 minutes and needs no further authentication, so treat it as a secret.',
						routing: {
							request: {
								method: 'GET',
								url: '=/spaces/{{ encodeURIComponent($parameter["spaceId"]) }}/backups/{{ encodeURIComponent($parameter["backupId"]) }}/download',
							},
						},
					},
					{
						name: 'List',
						value: 'list',
						action: 'List backups',
						description: 'List the space backups, newest first, including copies shared into it',
						routing: {
							request: {
								method: 'GET',
								url: '=/spaces/{{ encodeURIComponent($parameter["spaceId"]) }}/backups',
							},
							operations: listPagination(),
						},
					},
					{
						name: 'Share',
						value: 'share',
						action: 'Share backup',
						description:
							'Offer a copy of a backup to another space. Nothing is copied until it accepts, within 48 hours; the copy is then its own and billed to it.',
						routing: {
							request: {
								method: 'POST',
								url: '=/spaces/{{ encodeURIComponent($parameter["spaceId"]) }}/backups/{{ encodeURIComponent($parameter["backupId"]) }}/shares',
							},
						},
					},
				],
				default: 'list',
			},

			{
				displayName: 'Space ID',
				name: 'spaceId',
				type: 'string',
				required: true,
				default: '',
				description: 'The ID of the Space that holds the backups. The API key needs the View Backups permission to read and Manage Backups to share.',
				displayOptions: { show: { resource: ['backup'] } },
			},

			{
				displayName: 'Backup ID',
				name: 'backupId',
				type: 'string',
				required: true,
				default: '',
				description: 'The backup ID from the List operation',
				displayOptions: { show: { resource: ['backup'], operation: ['get', 'getDownloadLink', 'share'] } },
			},

			{
				displayName: 'Destination Space ID',
				name: 'destinationSpaceId',
				type: 'string',
				required: true,
				default: '',
				description: 'The space to offer a copy to. Its owner, or a member there who can manage backups, accepts it.',
				displayOptions: { show: { resource: ['backup'], operation: ['share'] } },
				routing: { send: { type: 'body', property: 'destinationSpaceId' } },
			},

			{
				displayName: 'Additional Fields',
				name: 'backupShareAdditionalFields',
				type: 'collection',
				placeholder: 'Add Field',
				default: {},
				displayOptions: { show: { resource: ['backup'], operation: ['share'] } },
				options: [
					{
						displayName: 'Idempotency Key',
						name: 'idempotencyKey',
						type: 'string',
						default: '',
						description:
							'A unique key (max 255 characters). Running the share again with the same key returns the original request instead of making a new one.',
						routing: {
							request: { headers: { 'Idempotency-Key': '={{ $value }}' } },
							send: { preSend: [idempotencyKeyPreSend] },
						},
					},
				],
			},

			{
				displayName: 'Operation',
				name: 'operation',
				type: 'options',
				noDataExpression: true,
				displayOptions: { show: { resource: ['backupShare'] } },
				options: [
					{
						name: 'Accept',
						value: 'accept',
						action: 'Accept backup share',
						description:
							'Accept a backup shared with this space. The space pays backup storage for its copy from now. Needs the owner or Manage Backups.',
						routing: {
							request: {
								method: 'POST',
								url: '=/spaces/{{ encodeURIComponent($parameter["spaceId"]) }}/backup-shares/{{ encodeURIComponent($parameter["shareId"]) }}/accept',
							},
						},
					},
					{
						name: 'Cancel',
						value: 'cancel',
						action: 'Cancel backup share',
						description: 'Withdraw a pending share this space offered',
						routing: {
							request: {
								method: 'POST',
								url: '=/spaces/{{ encodeURIComponent($parameter["spaceId"]) }}/backup-shares/{{ encodeURIComponent($parameter["shareId"]) }}/cancel',
							},
						},
					},
					{
						name: 'Decline',
						value: 'decline',
						action: 'Decline backup share',
						description: 'Decline a backup shared with this space. Nothing is copied.',
						routing: {
							request: {
								method: 'POST',
								url: '=/spaces/{{ encodeURIComponent($parameter["spaceId"]) }}/backup-shares/{{ encodeURIComponent($parameter["shareId"]) }}/decline',
							},
						},
					},
					{
						name: 'List',
						value: 'list',
						action: 'List backup shares',
						description: 'List pending backup shares into (incoming) and out of (outgoing) this space',
						routing: {
							request: {
								method: 'GET',
								url: '=/spaces/{{ encodeURIComponent($parameter["spaceId"]) }}/backup-shares',
							},
							operations: backupSharesPagination(),
						},
					},
				],
				default: 'list',
			},

			{
				displayName: 'Space ID',
				name: 'spaceId',
				type: 'string',
				required: true,
				default: '',
				description: 'The ID of the Space whose shares to list or answer',
				displayOptions: { show: { resource: ['backupShare'] } },
			},

			{
				displayName: 'Share ID',
				name: 'shareId',
				type: 'string',
				required: true,
				default: '',
				description: 'The backup share ID from the List operation',
				displayOptions: { show: { resource: ['backupShare'], operation: ['accept', 'cancel', 'decline'] } },
			},

			{
				displayName: 'Operation',
				name: 'operation',
				type: 'options',
				noDataExpression: true,
				displayOptions: { show: { resource: ['snapshot'] } },
				options: [
					{
						name: 'Create',
						value: 'create',
						action: 'Create snapshot',
						description: 'Create a snapshot of a Cube disk. A running Cube keeps writing while it is read, so for a consistent copy, pause it first and resume only after the snapshot completes.',
						routing: {
							request: {
								method: 'POST',
								url: '=/spaces/{{ encodeURIComponent($parameter["spaceId"]) }}/cubes/{{ encodeURIComponent($parameter["cubeId"]) }}/snapshots',
							},
						},
					},
					{
						name: 'Delete',
						value: 'delete',
						action: 'Delete snapshot',
						description: 'Delete a snapshot',
						routing: {
							request: {
								method: 'DELETE',
								url: '=/spaces/{{ encodeURIComponent($parameter["spaceId"]) }}/cubes/{{ encodeURIComponent($parameter["cubeId"]) }}/snapshots/{{ encodeURIComponent($parameter["snapshotId"]) }}',
							},
						},
					},
					{
						name: 'List',
						value: 'list',
						action: 'List snapshots',
						description: 'List the disk snapshots for a Cube',
						routing: {
							request: {
								method: 'GET',
								url: '=/spaces/{{ encodeURIComponent($parameter["spaceId"]) }}/cubes/{{ encodeURIComponent($parameter["cubeId"]) }}/snapshots',
							},
							operations: listPagination(),
						},
					},
					{
						name: 'Restore',
						value: 'restore',
						action: 'Restore cube',
						description: 'Restore a Cube disk from a snapshot, replacing the current disk',
						routing: {
							request: {
								method: 'POST',
								url: '=/spaces/{{ encodeURIComponent($parameter["spaceId"]) }}/cubes/{{ encodeURIComponent($parameter["cubeId"]) }}/restore',
								body: { snapshotId: '={{ $parameter["snapshotId"] }}' },
							},
						},
					},
					{
						name: 'Update',
						value: 'update',
						action: 'Update snapshot',
						description:
							'Mark a snapshot as a template (a snapshot you can create new Cubes from, found again with Template → List), clear that mark, and/or set its labels, in one request. Add at least one field. Labels REPLACE the whole label set, and when the template change is refused (the snapshot is not manual or not complete) the labels of the same request are not saved either. A template is never removed by retention or automatic pruning, and is deleted with its source Cube.',
						routing: {
							request: {
								method: 'PATCH',
								url: '=/spaces/{{ encodeURIComponent($parameter["spaceId"]) }}/cubes/{{ encodeURIComponent($parameter["cubeId"]) }}/snapshots/{{ encodeURIComponent($parameter["snapshotId"]) }}',
							},
						},
					},
				],
				default: 'list',
			},

			{
				displayName: 'Space ID',
				name: 'spaceId',
				type: 'string',
				required: true,
				default: '',
				description: 'The ID of the Space that owns the Cube',
				displayOptions: { show: { resource: ['snapshot'] } },
			},

			{
				displayName: 'Cube ID',
				name: 'cubeId',
				type: 'string',
				required: true,
				default: '',
				description: 'The ID of the Cube',
				displayOptions: { show: { resource: ['snapshot'] } },
			},

			{
				displayName: 'Name',
				name: 'name',
				type: 'string',
				default: '',
				description: 'Optional name for the snapshot',
				displayOptions: { show: { resource: ['snapshot'], operation: ['create'] } },
				routing: { send: { type: 'body', property: 'name' } },
			},

			{
				displayName: 'Snapshot ID',
				name: 'snapshotId',
				type: 'string',
				required: true,
				default: '',
				description: 'The snapshot ID from the List operation',
				displayOptions: { show: { resource: ['snapshot'], operation: ['delete', 'restore', 'update'] } },
			},

			{
				displayName: 'Options',
				name: 'snapshotActionOptions',
				type: 'collection',
				placeholder: 'Add Option',
				default: {},
				displayOptions: { show: { resource: ['snapshot'], operation: ['create', 'restore'] } },
				options: [idempotencyKeyOption],
			},

			{
				displayName: 'Update Fields',
				name: 'snapshotUpdateFields',
				type: 'collection',
				placeholder: 'Add Field',
				default: {},
				description: 'Add at least one field',
				displayOptions: { show: { resource: ['snapshot'], operation: ['update'] } },
				options: [
					{
						displayName: 'Is Template',
						name: 'isTemplate',
						type: 'boolean',
						default: true,
						description: 'Whether the snapshot is a template: true marks it, false clears the mark',
						routing: { send: { type: 'body', property: 'isTemplate' } },
					},
					labelsOption(
						"The snapshot's labels, REPLACING the whole set; with no pairs they are cleared. At most 32 pairs, lowercase keys, values up to 63 characters, no key starting with \"krova.\".",
					),
				],
			},

			{
				displayName: 'Operation',
				name: 'operation',
				type: 'options',
				noDataExpression: true,
				displayOptions: { show: { resource: ['tcpMapping'] } },
				options: [
					{
						name: 'Create',
						value: 'create',
						action: 'Create TCP mapping',
						description: 'Expose a Cube TCP port on the host',
						routing: {
							request: {
								method: 'POST',
								url: '=/spaces/{{ encodeURIComponent($parameter["spaceId"]) }}/cubes/{{ encodeURIComponent($parameter["cubeId"]) }}/tcp-mappings',
							},
						},
					},
					{
						name: 'Delete',
						value: 'delete',
						action: 'Delete TCP mapping',
						description: 'Remove a TCP port mapping',
						routing: {
							request: {
								method: 'DELETE',
								url: '=/spaces/{{ encodeURIComponent($parameter["spaceId"]) }}/cubes/{{ encodeURIComponent($parameter["cubeId"]) }}/tcp-mappings/{{ encodeURIComponent($parameter["mappingId"]) }}',
							},
						},
					},
					{
						name: 'List',
						value: 'list',
						action: 'List TCP mappings',
						description: 'List the TCP port mappings for a Cube',
						routing: {
							request: {
								method: 'GET',
								url: '=/spaces/{{ encodeURIComponent($parameter["spaceId"]) }}/cubes/{{ encodeURIComponent($parameter["cubeId"]) }}/tcp-mappings',
							},
							operations: listPagination(),
						},
					},
				],
				default: 'list',
			},

			{
				displayName: 'Space ID',
				name: 'spaceId',
				type: 'string',
				required: true,
				default: '',
				description: 'The ID of the Space that owns the Cube',
				displayOptions: { show: { resource: ['tcpMapping'] } },
			},

			{
				displayName: 'Cube ID',
				name: 'cubeId',
				type: 'string',
				required: true,
				default: '',
				description: 'The ID of the Cube',
				displayOptions: { show: { resource: ['tcpMapping'] } },
			},

			{
				displayName: 'Cube Port',
				name: 'cubePort',
				type: 'number',
				required: true,
				default: 8080,
				description: 'The in-Cube port to expose',
				typeOptions: { minValue: 1, maxValue: 65535 },
				displayOptions: { show: { resource: ['tcpMapping'], operation: ['create'] } },
				routing: { send: { type: 'body', property: 'cubePort' } },
			},

			{
				displayName: 'Additional Fields',
				name: 'tcpMappingAdditionalFields',
				type: 'collection',
				placeholder: 'Add Field',
				default: {},
				displayOptions: { show: { resource: ['tcpMapping'], operation: ['create'] } },
				options: [
					idempotencyKeyOption,
					{
						displayName: 'Label',
						name: 'label',
						type: 'string',
						default: '',
						description: 'Optional human label for the mapping, up to 100 characters',
						routing: { send: { type: 'body', property: 'label' } },
					},
					{
						displayName: 'UDP Enabled',
						name: 'udpEnabled',
						type: 'boolean',
						default: true,
						description:
							'Whether to also forward UDP traffic on the same host port, in addition to TCP. UDP is forwarded by default, so leave this field out entirely to get it — the API defaults udpEnabled to true when the request omits it. Add this field only to turn UDP off (set to false).',
						routing: {
							send: {
								type: 'body',
								property: 'udpEnabled',
							},
						},
					},
					{
						displayName: 'Whitelisted IPs',
						name: 'whitelistedIps',
						type: 'string',
						default: '',
						placeholder: '203.0.113.0/24, 198.51.100.7',
						description:
							'Comma-separated IPs or CIDRs allowed to reach the published port; the allow-list applies to both TCP and UDP. Leave this field out and the port is open to the whole internet.',
						routing: { send: { type: 'body', property: 'whitelistedIps', value: COMMA_LIST } },
					},
				],
			},

			{
				displayName: 'Mapping ID',
				name: 'mappingId',
				type: 'string',
				required: true,
				default: '',
				description: 'The mapping ID from the List operation',
				displayOptions: { show: { resource: ['tcpMapping'], operation: ['delete'] } },
			},

			// ------------------------------------------------------------------
			//         Webhook: Operations
			// ------------------------------------------------------------------
			{
				displayName: 'Operation',
				name: 'operation',
				type: 'options',
				noDataExpression: true,
				displayOptions: { show: { resource: ['webhook'] } },
				options: [
					{
						name: 'Create',
						value: 'create',
						action: 'Create webhook',
						description:
							'Create a webhook endpoint. The signing secret is returned only on Create. Persist it before the node finishes, as it cannot be retrieved later.',
						routing: {
							request: {
								method: 'POST',
								url: '=/spaces/{{ encodeURIComponent($parameter["spaceId"]) }}/webhooks',
							},
						},
					},
					{
						name: 'Delete',
						value: 'delete',
						action: 'Delete webhook',
						description: 'Delete a webhook endpoint',
						routing: {
							request: {
								method: 'DELETE',
								url: '=/spaces/{{ encodeURIComponent($parameter["spaceId"]) }}/webhooks/{{ encodeURIComponent($parameter["endpointId"]) }}',
							},
						},
					},
					{
						name: 'Get',
						value: 'get',
						action: 'Get webhook',
						description: 'Retrieve a single webhook endpoint by ID',
						routing: {
							request: {
								method: 'GET',
								url: '=/spaces/{{ encodeURIComponent($parameter["spaceId"]) }}/webhooks/{{ encodeURIComponent($parameter["endpointId"]) }}',
							},
						},
					},
					{
						name: 'List',
						value: 'list',
						action: 'List webhooks',
						description: 'List the webhook endpoints in a Space',
						routing: {
							request: {
								method: 'GET',
								url: '=/spaces/{{ encodeURIComponent($parameter["spaceId"]) }}/webhooks',
							},
							operations: listPagination(),
						},
					},
					{
						name: 'List Deliveries',
						value: 'listDeliveries',
						action: 'List webhook deliveries',
						description: 'List the recent delivery attempts for a webhook endpoint',
						routing: {
							request: {
								method: 'GET',
								url: '=/spaces/{{ encodeURIComponent($parameter["spaceId"]) }}/webhooks/{{ encodeURIComponent($parameter["endpointId"]) }}/deliveries',
							},
						},
					},
				],
				default: 'list',
			},

			// ------------------------------------------------------------------
			//         Webhook: Shared fields
			// ------------------------------------------------------------------
			{
				displayName: 'Space ID',
				name: 'spaceId',
				type: 'string',
				required: true,
				default: '',
				description: 'The ID of the Space that owns the webhook endpoints',
				displayOptions: { show: { resource: ['webhook'] } },
			},

			{
				displayName: 'Endpoint ID',
				name: 'endpointId',
				type: 'string',
				required: true,
				default: '',
				description: 'The webhook endpoint ID from the List operation',
				displayOptions: {
					show: {
						resource: ['webhook'],
						operation: ['get', 'delete', 'listDeliveries'],
					},
				},
			},

			// ------------------------------------------------------------------
			//         Webhook: Create fields
			// ------------------------------------------------------------------
			{
				displayName: 'URL',
				name: 'url',
				type: 'string',
				required: true,
				default: '',
				description: 'The HTTPS URL the platform will POST events to',
				displayOptions: { show: { resource: ['webhook'], operation: ['create'] } },
				routing: { send: { type: 'body', property: 'url' } },
			},

			{
				displayName: 'Events',
				name: 'events',
				type: 'string',
				required: true,
				default: '',
				description:
					'Comma-separated list of webhook event names to subscribe to, e.g. cube.running, cube.stopped',
				displayOptions: { show: { resource: ['webhook'], operation: ['create'] } },
				routing: {
					send: {
						type: 'body',
						property: 'events',
						value:
							'={{ $parameter["events"].split(",").map(s => s.trim()).filter(s => s.length > 0) }}',
					},
				},
			},

			{
				displayName: 'Description',
				name: 'description',
				type: 'string',
				default: '',
				description: 'Optional human-readable description for the endpoint',
				displayOptions: { show: { resource: ['webhook'], operation: ['create'] } },
				routing: { send: { type: 'body', property: 'description' } },
			},

			// ------------------------------------------------------------------
			//         Webhook: List Deliveries field
			// ------------------------------------------------------------------
			{
				displayName: 'Limit',
				name: 'limit',
				type: 'number',
				default: 50,
				typeOptions: { minValue: 1, numberStepSize: 1 },
				description: 'Max number of results to return',
				displayOptions: {
					show: {
						resource: ['webhook'],
						operation: ['listDeliveries'],
					},
				},
				routing: {
					request: {
						qs: {
							limit: '={{ $parameter["limit"] }}',
						},
					},
				},
			},

			// ------------------------------------------------------------------
			//         Import, Preview, Space and Template (see resources.ts)
			// ------------------------------------------------------------------
			...extraResourceProperties,
			...poolProperties,

			// ------------------------------------------------------------------
			//         List paging fields for every paginated list resource
			// ------------------------------------------------------------------
			...(
				[
					'domain',
					'backup',
					'backupShare',
					'snapshot',
					'tcpMapping',
					'webhook',
					'preview',
					'template',
				] as const
			).flatMap((resource) => listPagingProperties(resource)),
		],
	};
}
