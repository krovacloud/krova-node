import type { INodeProperties } from 'n8n-workflow';

import { idempotencyKeyOption, JSON_VALUE, listPagination } from './shared';

const SPACE = '{{ encodeURIComponent($parameter["spaceId"]) }}';
const CUBE = '{{ encodeURIComponent($parameter["cubeId"]) }}';

/**
 * The properties of the Space, Template, Preview and Import resources. Each
 * operation maps one-to-one to an operation of the published OpenAPI spec
 * (GET /space, GET /spaces/{spaceId}/templates, the previews of a Cube, and the
 * .cube imports). The node adds them to its resource list and its properties.
 */
export const extraResourceProperties: INodeProperties[] = [
	// ------------------------------------------------------------------
	//         Space
	// ------------------------------------------------------------------
	{
		displayName: 'Operation',
		name: 'operation',
		type: 'options',
		noDataExpression: true,
		displayOptions: { show: { resource: ['space'] } },
		options: [
			{
				name: 'Get',
				value: 'get',
				action: 'Get the space',
				description:
					'Resolve the Space this API key is scoped to: its ID, name and details. Use it to learn the Space ID the other operations ask for.',
				routing: { request: { method: 'GET', url: '/space' } },
			},
		],
		default: 'get',
	},

	// ------------------------------------------------------------------
	//         Template
	// ------------------------------------------------------------------
	{
		displayName: 'Operation',
		name: 'operation',
		type: 'options',
		noDataExpression: true,
		displayOptions: { show: { resource: ['template'] } },
		options: [
			{
				name: 'List',
				value: 'list',
				action: 'List templates',
				description:
					'List the Space templates: snapshots kept to create new Cubes from. Pass a template ID as Snapshot ID in Cube → Create. A template is deleted with its source Cube.',
				routing: {
					request: {
						method: 'GET',
						// Each label is its own label=key=value parameter, built here so the request
						// repeats the parameter (the API takes up to 10).
						url:
							'=/spaces/' +
							SPACE +
							'/templates{{ (($parameter["templateOptions"] ?? {}).labelFilter ?? "").split(",").map(s => s.trim()).filter(s => s.length > 0).map((s, i) => (i === 0 ? "?" : "&") + "label=" + encodeURIComponent(s)).join("") }}',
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
		description: 'The ID of the Space whose templates to list',
		displayOptions: { show: { resource: ['template'] } },
	},
	{
		displayName: 'Options',
		name: 'templateOptions',
		type: 'collection',
		placeholder: 'Add Option',
		default: {},
		displayOptions: { show: { resource: ['template'], operation: ['list'] } },
		options: [
			{
				displayName: 'Label Filter',
				name: 'labelFilter',
				type: 'string',
				default: '',
				placeholder: 'team=ml, env=ci',
				description:
					'Only return templates that carry every one of these labels, matched exactly: comma-separated key=value pairs, at most 10. A malformed filter is a 400, and a 503 means Krova is still applying the update that adds snapshot labels, so run it again shortly.',
			},
		],
	},

	// ------------------------------------------------------------------
	//         Preview
	// ------------------------------------------------------------------
	{
		displayName: 'Operation',
		name: 'operation',
		type: 'options',
		noDataExpression: true,
		displayOptions: { show: { resource: ['preview'] } },
		options: [
			{
				name: 'Create',
				value: 'create',
				action: 'Create a preview link',
				description:
					'Make a private link to one port of a Cube. The link is in this response once and is never shown again: anyone who holds it can open the port until it expires or is revoked, so treat it like a password and store it before the node finishes. It works once the preview status is ready (see Get).',
				routing: {
					request: { method: 'POST', url: '=/spaces/' + SPACE + '/cubes/' + CUBE + '/previews' },
				},
			},
			{
				name: 'Delete',
				value: 'delete',
				action: 'Revoke a preview link',
				description:
					'Revoke a preview link. The host is told first, so the answer can read revoking for a short while before it is revoked. Repeating it answers the same.',
				routing: {
					request: {
						method: 'DELETE',
						url:
							'=/spaces/' + SPACE + '/cubes/' + CUBE + '/previews/{{ encodeURIComponent($parameter["previewId"]) }}',
					},
				},
			},
			{
				name: 'Get',
				value: 'get',
				action: 'Get a preview',
				description: 'Get one preview: hostname, port, status and expiry. It never shows the link.',
				routing: {
					request: {
						method: 'GET',
						url:
							'=/spaces/' + SPACE + '/cubes/' + CUBE + '/previews/{{ encodeURIComponent($parameter["previewId"]) }}',
					},
				},
			},
			{
				name: 'List',
				value: 'list',
				action: 'List previews',
				description:
					"List a Cube's preview links, newest first (paginated: 10 a page by default, Return All reads every page). A read never shows the link.",
				routing: {
					request: { method: 'GET', url: '=/spaces/' + SPACE + '/cubes/' + CUBE + '/previews' },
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
		displayOptions: { show: { resource: ['preview'] } },
	},
	{
		displayName: 'Cube ID',
		name: 'cubeId',
		type: 'string',
		required: true,
		default: '',
		description: 'The ID of the Cube',
		displayOptions: { show: { resource: ['preview'] } },
	},
	{
		displayName: 'Preview ID',
		name: 'previewId',
		type: 'string',
		required: true,
		default: '',
		description: 'The preview ID from the List operation',
		displayOptions: { show: { resource: ['preview'], operation: ['get', 'delete'] } },
	},
	{
		displayName: 'Port',
		name: 'previewPort',
		type: 'number',
		required: true,
		default: 3000,
		typeOptions: { minValue: 1, maxValue: 65535 },
		description:
			'The Cube port the link opens. Ports 22, 2019, 2822, 2823, 2824, 2825 and 2826 are refused, and so is a Cube whose SSH port was changed.',
		displayOptions: { show: { resource: ['preview'], operation: ['create'] } },
		routing: { send: { type: 'body', property: 'port' } },
	},
	{
		displayName: 'Options',
		name: 'previewOptions',
		type: 'collection',
		placeholder: 'Add Option',
		default: {},
		displayOptions: { show: { resource: ['preview'], operation: ['create'] } },
		options: [
			{
				displayName: 'Mode',
				name: 'mode',
				type: 'options',
				default: 'view',
				description: 'Metadata shown with the preview. It does not restrict a visitor.',
				options: [
					{ name: 'Control', value: 'control' },
					{ name: 'View', value: 'view' },
				],
				routing: { send: { type: 'body', property: 'mode' } },
			},
			{
				displayName: 'TTL (Seconds)',
				name: 'ttlSeconds',
				type: 'number',
				default: 3600,
				typeOptions: { minValue: 60, maxValue: 604800, numberStepSize: 1 },
				description: 'How long the link lasts, from 60 seconds to 7 days (604800). The default is 3600, one hour.',
				routing: { send: { type: 'body', property: 'ttlSeconds' } },
			},
			idempotencyKeyOption,
		],
	},

	// ------------------------------------------------------------------
	//         Import
	// ------------------------------------------------------------------
	{
		displayName: 'Operation',
		name: 'operation',
		type: 'options',
		noDataExpression: true,
		displayOptions: { show: { resource: ['import'] } },
		options: [
			{
				name: 'Cancel',
				value: 'cancel',
				action: 'Cancel an import',
				description:
					'Cancel an import whose upload is still in progress. An import that is finishing or provisioning cannot be canceled (409).',
				routing: {
					request: {
						method: 'DELETE',
						url: '=/spaces/' + SPACE + '/cubes/imports/{{ encodeURIComponent($parameter["importId"]) }}',
					},
				},
			},
			{
				name: 'Complete',
				value: 'complete',
				action: 'Finish an import',
				description:
					'Finish an import after the archive was uploaded: assembles the parts, creates the Cube and queues its provisioning. Billable. Check Get before running it again after an error.',
				routing: {
					request: {
						method: 'POST',
						url: '=/spaces/' + SPACE + '/cubes/imports/{{ encodeURIComponent($parameter["importId"]) }}/complete',
					},
				},
			},
			{
				name: 'Create',
				value: 'create',
				action: 'Start an import',
				description:
					'Start importing a .cube archive into a new Cube. The answer holds a presigned upload URL for each part of the archive. Those URLs let anyone who holds them write to the import storage until they expire, so treat them as secret. This node uploads nothing: another step has to PUT each part and keep its ETag, then Complete finishes the import.',
				routing: { request: { method: 'POST', url: '=/spaces/' + SPACE + '/cubes/imports' } },
			},
			{
				name: 'Get',
				value: 'get',
				action: 'Get an import',
				description:
					'Get an import state: status (uploading, finalizing, provisioning, complete, failed or expired), the Cube it creates and why it failed',
				routing: {
					request: {
						method: 'GET',
						url: '=/spaces/' + SPACE + '/cubes/imports/{{ encodeURIComponent($parameter["importId"]) }}',
					},
				},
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
		description: 'The ID of the Space that owns the import',
		displayOptions: { show: { resource: ['import'] } },
	},
	{
		displayName: 'Import ID',
		name: 'importId',
		type: 'string',
		required: true,
		default: '',
		description: 'The import ID from the Create operation',
		displayOptions: { show: { resource: ['import'], operation: ['cancel', 'complete', 'get'] } },
	},
	{
		displayName: 'Name',
		name: 'importName',
		type: 'string',
		required: true,
		default: '',
		description: 'Name for the new Cube, 1 to 64 characters',
		displayOptions: { show: { resource: ['import'], operation: ['create'] } },
		routing: { send: { type: 'body', property: 'name' } },
	},
	{
		displayName: 'File Size (Bytes)',
		name: 'fileSizeBytes',
		type: 'number',
		required: true,
		default: 1048576,
		typeOptions: { minValue: 1048576, numberStepSize: 1 },
		description: 'Size of the .cube archive in bytes, at least 1 MiB',
		displayOptions: { show: { resource: ['import'], operation: ['create'] } },
		routing: { send: { type: 'body', property: 'fileSizeBytes' } },
	},
	{
		displayName: 'SSH Key Mode',
		name: 'sshKeyMode',
		type: 'options',
		default: 'replace',
		description:
			'What to do with SSH access on the imported archive. Replace writes the SSH public key below. Keep leaves the image keys alone, so you must already hold a key it accepts.',
		options: [
			{ name: 'Keep', value: 'keep', description: "Leave the image's own SSH keys alone" },
			{ name: 'Replace', value: 'replace', description: 'Write the SSH public key below' },
		],
		displayOptions: { show: { resource: ['import'], operation: ['create'] } },
		routing: { send: { type: 'body', property: 'sshKeyMode' } },
	},
	{
		displayName: 'SSH Public Key',
		name: 'importSshPublicKey',
		type: 'string',
		required: true,
		default: '',
		description: "Public key written to the login user's authorized_keys",
		displayOptions: { show: { resource: ['import'], operation: ['create'], sshKeyMode: ['replace'] } },
		routing: { send: { type: 'body', property: 'sshPublicKey' } },
	},
	{
		displayName: 'Additional Fields',
		name: 'importOptions',
		type: 'collection',
		placeholder: 'Add Field',
		default: {},
		displayOptions: { show: { resource: ['import'], operation: ['create'] } },
		options: [
			{
				displayName: 'Disk Override (GB)',
				name: 'diskGbOverride',
				type: 'number',
				default: 10,
				typeOptions: { minValue: 1, numberStepSize: 1 },
				description: "Disk for the new Cube, when not the archive's. It cannot be smaller than the archive's disk.",
				routing: { send: { type: 'body', property: 'diskGbOverride' } },
			},
			{
				displayName: 'Expected Config',
				name: 'expectedConfig',
				type: 'json',
				default: '{"vcpus":1,"ramMb":1024,"diskLimitGb":10}',
				description:
					"The archive's own vcpus, ramMb and diskLimitGb as read from its manifest, so the API can check that the overrides are consistent",
				routing: { send: { type: 'body', property: 'expectedConfig', value: JSON_VALUE } },
			},
			{
				displayName: 'RAM Override (MB)',
				name: 'ramMbOverride',
				type: 'number',
				default: 1024,
				typeOptions: { minValue: 1, numberStepSize: 1 },
				description: "RAM for the new Cube in MB, when not the archive's",
				routing: { send: { type: 'body', property: 'ramMbOverride' } },
			},
			{
				displayName: 'Region',
				name: 'region',
				type: 'string',
				default: '',
				description: 'Region slug from Catalog → Get Regions. Leave empty, or enter auto, to let Krova pick any region with capacity.',
				routing: { send: { type: 'body', property: 'region' } },
			},
			{
				displayName: 'User Data',
				name: 'userData',
				type: 'string',
				typeOptions: { rows: 4 },
				default: '',
				description: 'Cloud-init script run at first boot (max 16 KB)',
				routing: { send: { type: 'body', property: 'userData' } },
			},
			{
				displayName: 'vCPU Override',
				name: 'vcpusOverride',
				type: 'number',
				default: 1,
				typeOptions: { minValue: 1, numberStepSize: 1 },
				description: "Number of vCPUs for the new Cube, when not the archive's",
				routing: { send: { type: 'body', property: 'vcpusOverride' } },
			},
		],
	},
	{
		displayName: 'Parts',
		name: 'importParts',
		type: 'json',
		required: true,
		default: '[{"partNumber":1,"etag":""}]',
		description: 'Every uploaded part as JSON: its partNumber and the ETag the storage returned for it',
		displayOptions: { show: { resource: ['import'], operation: ['complete'] } },
		routing: { send: { type: 'body', property: 'parts', value: JSON_VALUE } },
	},
	{
		displayName: 'vCPUs',
		name: 'completeVcpus',
		type: 'number',
		required: true,
		default: 1,
		typeOptions: { minValue: 1, numberStepSize: 1 },
		description: 'Number of vCPUs the new Cube gets',
		displayOptions: { show: { resource: ['import'], operation: ['complete'] } },
		routing: { send: { type: 'body', property: 'config.vcpus' } },
	},
	{
		displayName: 'RAM (MB)',
		name: 'completeRamMb',
		type: 'number',
		required: true,
		default: 1024,
		typeOptions: { minValue: 1, numberStepSize: 1 },
		description: 'RAM in MB the new Cube gets',
		displayOptions: { show: { resource: ['import'], operation: ['complete'] } },
		routing: { send: { type: 'body', property: 'config.ramMb' } },
	},
	{
		displayName: 'Disk Limit (GB)',
		name: 'completeDiskLimitGb',
		type: 'number',
		required: true,
		default: 10,
		typeOptions: { minValue: 1, numberStepSize: 1 },
		description: "Disk in GB the new Cube gets. It cannot be smaller than the archive's disk.",
		displayOptions: { show: { resource: ['import'], operation: ['complete'] } },
		routing: { send: { type: 'body', property: 'config.diskLimitGb' } },
	},
	{
		displayName: 'Image ID',
		name: 'completeImageId',
		type: 'string',
		required: true,
		default: '',
		description: 'The OS image slug the Cube is recorded as (see Catalog → Get Images)',
		displayOptions: { show: { resource: ['import'], operation: ['complete'] } },
		routing: { send: { type: 'body', property: 'config.imageId' } },
	},
	{
		displayName: 'User Data',
		name: 'completeUserData',
		type: 'string',
		typeOptions: { rows: 4 },
		default: '',
		description: 'Cloud-init script for the new Cube (max 16 KB). Leave empty for none.',
		displayOptions: { show: { resource: ['import'], operation: ['complete'] } },
		routing: {
			send: { type: 'body', property: 'config.userData', value: '={{ $value === "" ? null : $value }}' },
		},
	},
];
