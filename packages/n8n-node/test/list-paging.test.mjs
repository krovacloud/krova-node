import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { test } from 'node:test';

// Every paginated list resource other than Cube, against the API's real paging
// rules: 10 items a page by default, at most 100. Return All is on by default,
// so the node walks every page instead of silently stopping at the first 10.
// Same harness as cube-list-paging.test.mjs.

const require = createRequire(import.meta.url);
const { NodeHelpers, Workflow } = require('n8n-workflow');
const { RoutingNode } = require(
	join(dirname(require.resolve('n8n-core')), 'execution-engine', 'routing-node.js'),
);
const { Krova } = await import('../dist/nodes/Krova/Krova.node.js');

const nodeType = new Krova();
const desc = nodeType.description;

function build(saved) {
	const parameters = NodeHelpers.getNodeParameters(desc.properties, saved, true, false, { typeVersion: 2 }, desc);
	const node = { id: '1', name: 'Krova', type: 'n8n-nodes-krova.krova', typeVersion: 2, position: [0, 0], parameters };
	const workflow = new Workflow({
		id: 't',
		nodes: [node],
		connections: {},
		active: false,
		nodeTypes: { getByName: () => nodeType, getByNameAndVersion: () => nodeType, getKnownTypes: () => ({}) },
	});
	const routing = new RoutingNode(
		{ node, nodeType, workflow, mode: 'manual', runExecutionData: null, connectionInputData: [], runIndex: 0 },
		nodeType,
	);
	const single = {
		getNodeParameter: (path, fallback) => NodeHelpers.getParameterValueByPath(parameters, path, '') ?? fallback,
		getExecuteData: () => undefined,
	};
	const request = { options: { qs: {}, body: {}, headers: {} }, preSend: [], postReceive: [], requestOperations: {} };
	for (const property of desc.properties) {
		const value = parameters[property.name];
		routing.mergeOptions(
			request,
			routing.getRequestOptionsFromParameters(single, property, 0, 0, '', { $value: value, $version: 2 }),
		);
	}
	return { request, routing, single };
}

const slice = (prefix, total, page, limit) => {
	const start = (page - 1) * limit;
	return Array.from(
		{ length: Math.max(0, Math.min(limit, total - start)) },
		(_, i) => ({ id: `${prefix}_${start + i + 1}` }),
	);
};

/** A fake API that pages like the real one; backup shares page both directions. */
function fakeApi(resource, total) {
	const seen = [];
	const respond = (data) => {
		const qs = data.options.qs ?? {};
		seen.push({ url: data.options.url, ...qs });
		const page = Math.max(1, Number(qs.page ?? 1));
		const limit = Math.min(100, Math.max(1, Number(qs.limit ?? 10)));
		const pages = (n) => Math.ceil(n / limit);
		if (resource === 'backupShare') {
			const incoming = slice('in', total.incoming, page, limit);
			const outgoing = slice('out', total.outgoing, page, limit);
			return {
				body: {
					incoming,
					outgoing,
					pagination: {
						incoming: { page, limit, total: total.incoming, totalPages: pages(total.incoming) },
						outgoing: { page, limit, total: total.outgoing, totalPages: pages(total.outgoing) },
					},
				},
				headers: {},
				statusCode: 200,
			};
		}
		const key = KEYS[resource];
		return {
			body: { [key]: slice(key, total, page, limit), pagination: { page, limit, total, totalPages: pages(total) } },
			headers: {},
			statusCode: 200,
		};
	};
	return { seen, respond };
}

const KEYS = {
	domain: 'domains',
	backup: 'backups',
	snapshot: 'snapshots',
	tcpMapping: 'tcpMappings',
	webhook: 'webhooks',
	preview: 'previews',
	template: 'templates',
};

const RESOURCES = [
	['domain', '/spaces/space_1/cubes/cube_1/domains', { resource: 'domain', operation: 'list', spaceId: 'space_1', cubeId: 'cube_1' }],
	['backup', '/spaces/space_1/backups', { resource: 'backup', operation: 'list', spaceId: 'space_1' }],
	['backupShare', '/spaces/space_1/backup-shares', { resource: 'backupShare', operation: 'list', spaceId: 'space_1' }],
	['snapshot', '/spaces/space_1/cubes/cube_1/snapshots', { resource: 'snapshot', operation: 'list', spaceId: 'space_1', cubeId: 'cube_1' }],
	['tcpMapping', '/spaces/space_1/cubes/cube_1/tcp-mappings', { resource: 'tcpMapping', operation: 'list', spaceId: 'space_1', cubeId: 'cube_1' }],
	['webhook', '/spaces/space_1/webhooks', { resource: 'webhook', operation: 'list', spaceId: 'space_1' }],
	['preview', '/spaces/space_1/cubes/cube_1/previews', { resource: 'preview', operation: 'list', spaceId: 'space_1', cubeId: 'cube_1' }],
	['template', '/spaces/space_1/templates', { resource: 'template', operation: 'list', spaceId: 'space_1' }],
];

async function run(saved, resource, total) {
	const { request, routing, single } = build(saved);
	const api = fakeApi(resource, total);
	routing.rawRoutingRequest = async (_fns, data) => api.respond(data);
	const items = await routing.makeRequest(request, single, 0, 0, undefined, request.requestOperations, undefined);
	return { api, items: [items].flat() };
}

const itemsOf = (items, key) => items.flatMap((item) => (item.json ?? item)[key] ?? []);

for (const [resource, path, saved] of RESOURCES) {
	const total = resource === 'backupShare' ? { incoming: 150, outgoing: 250 } : 250;

	test(`${resource} List reads every page by default, 100 at a time`, async () => {
		const { api, items } = await run(saved, resource, total);
		assert.deepEqual(
			api.seen.map((q) => [q.url, q.page, q.limit]),
			[
				[path, 1, 100],
				[path, 2, 100],
				[path, 3, 100],
			],
		);
		if (resource === 'backupShare') {
			assert.equal(itemsOf(items, 'incoming').length, 150);
			assert.equal(itemsOf(items, 'incoming')[149].id, 'in_150');
			assert.equal(itemsOf(items, 'outgoing').length, 250);
			assert.equal(itemsOf(items, 'outgoing')[249].id, 'out_250');
		} else {
			const key = KEYS[resource];
			assert.equal(itemsOf(items, key).length, 250);
			assert.equal(itemsOf(items, key)[249].id, `${key}_250`);
		}
	});

	test(`${resource} List with Return All off makes one request for its Limit`, async () => {
		const { api, items } = await run({ ...saved, returnAll: false, limit: 5 }, resource, total);
		assert.deepEqual(api.seen.map((q) => q.limit), [5]);
		assert.equal(items.length, 1);
	});
}
