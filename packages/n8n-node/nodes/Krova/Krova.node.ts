import type { INodeType, INodeTypeDescription } from 'n8n-workflow';

import { extendPreSend } from './extend';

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
						name: 'Snapshot',
						value: 'snapshot',
					},
					{
						name: 'TCP Mapping',
						value: 'tcpMapping',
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
						name: 'Power Off',
						value: 'power-off',
						action: 'Power off a cube',
						description:
							'Power off a running Cube (preserves data, stops compute billing, frees host RAM). If the Cube has deleteWhenStopped on, powering it off deletes it and its disk, so run Get on the Cube first and check Delete When Stopped.',
						routing: {
							request: {
								method: 'POST',
								url: '=/spaces/{{ encodeURIComponent($parameter["spaceId"]) }}/cubes/{{ encodeURIComponent($parameter["cubeId"]) }}/power-off',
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
						description: 'Start a stopped Cube',
						routing: {
							request: {
								method: 'POST',
								url: '=/spaces/{{ encodeURIComponent($parameter["spaceId"]) }}/cubes/{{ encodeURIComponent($parameter["cubeId"]) }}/wake',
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
						operation: ['get', 'delete', 'extend', 'power-off', 'restart', 'setTerminationProtection', 'wake'],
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
				required: true,
				default: '',
				description:
					'The OS image slug or ID to boot (see the Catalog → Get Images operation for available values)',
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
					'Disk size in gibibytes (minimum 5, in steps of 5). Defaults to a per-space cap of 100 GB, which can be raised for your space.',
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
					{
						displayName: 'Idle Action',
						name: 'idleAction',
						type: 'options',
						default: 'stop',
						description:
							'What happens when the Cube has been idle for the idle timeout. "Delete" needs an Idle Timeout and is not allowed on a Cube with termination protection.',
						options: [
							{ name: 'Delete', value: 'delete', description: 'Delete the Cube' },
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
							'Region slug from the Catalog → Get Regions operation. Leave empty to auto-select.',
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
						description: 'Get per-resource hourly rates and volume pricing tiers',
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
						description: 'Attach a custom domain to a Cube',
						routing: {
							request: {
								method: 'POST',
								url: '=/spaces/{{ encodeURIComponent($parameter["spaceId"]) }}/cubes/{{ encodeURIComponent($parameter["cubeId"]) }}/domains',
							},
						},
					},
					{
						name: 'Update',
						value: 'update',
						action: 'Update domain settings',
						description: "Change a domain's proxy settings, such as the origin scheme",
						routing: {
							request: {
								method: 'PATCH',
								url: '=/spaces/{{ encodeURIComponent($parameter["spaceId"]) }}/cubes/{{ encodeURIComponent($parameter["cubeId"]) }}/domains/{{ encodeURIComponent($parameter["mappingId"]) }}',
							},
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
						name: 'List',
						value: 'list',
						action: 'List domains',
						description: 'List the custom domains attached to a Cube',
						routing: {
							request: {
								method: 'GET',
								url: '=/spaces/{{ encodeURIComponent($parameter["spaceId"]) }}/cubes/{{ encodeURIComponent($parameter["cubeId"]) }}/domains',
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
				options: [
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
						displayName: 'Confirm Mixed PROXY Protocol',
						name: 'confirmMixedProxyProtocol',
						type: 'boolean',
						default: false,
						description:
							'Whether to save even though other domains on the same Cube port use a different PROXY protocol setting. Without it such a save fails with 409, naming the other domains.',
						routing: { send: { type: 'body', property: 'confirmMixedProxyProtocol' } },
					},
				],
			},

			{
				displayName: 'Domain Mapping ID',
				name: 'mappingId',
				type: 'string',
				required: true,
				default: '',
				description: 'The domain mapping ID from the List operation',
				displayOptions: { show: { resource: ['domain'], operation: ['delete', 'update'] } },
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
						routing: { request: { headers: { 'Idempotency-Key': '={{ $value }}' } } },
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
						description: 'Create a snapshot of a Cube disk',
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
				displayOptions: { show: { resource: ['snapshot'], operation: ['delete', 'restore'] } },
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
		],
	};
}
