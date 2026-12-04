import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { test } from 'node:test';

// Cube List and the API's page size. The API returns 10 Cubes a page unless
// asked for more, so a List that sent one request returned 10 Cubes of a Space
// that has 25. These tests build the request with n8n-core's own declarative
// router (RoutingNode) from the COMPILED node, then run n8n's own pagination
// loop (`makeRequest`) against a fake API that pages like the real one. Nothing
// goes over the network. Same harness as sandbox-routing.test.mjs.

const require = createRequire(import.meta.url);
const { NodeHelpers, Workflow } = require('n8n-workflow');
const { RoutingNode } = require(
	join(dirname(require.resolve('n8n-core')), 'execution-engine', 'routing-node.js'),
);
const { Krova } = await import('../dist/nodes/Krova/Krova.node.js');

const nodeType = new Krova();
const desc = nodeType.description;

/** n8n's routing for these saved parameters: the merged request, and the router that built it. */
function build(saved) {
	const parameters = NodeHelpers.getNodeParameters(desc.properties, saved, true, false, { typeVersion: 1 }, desc);
	const node = { id: '1', name: 'Krova', type: 'n8n-nodes-krova.krova', typeVersion: 1, position: [0, 0], parameters };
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
			routing.getRequestOptionsFromParameters(single, property, 0, 0, '', { $value: value, $version: 1 }),
		);
	}
	return { request, routing, single };
}

const LIST = { resource: 'cube', operation: 'list', spaceId: 'space_1' };

/** A fake API with `total` Cubes that pages like the real one: 10 a page by default, at most 100. */
function fakeApi(total) {
	const seen = [];
	const respond = (qs) => {
		seen.push({ ...qs });
		const page = Math.max(1, Number(qs.page ?? 1));
		const limit = Math.min(100, Math.max(1, Number(qs.limit ?? 10)));
		const start = (page - 1) * limit;
		const cubes = Array.from({ length: Math.max(0, Math.min(limit, total - start)) }, (_, i) => ({ id: `cube_${start + i + 1}` }));
		return { body: { cubes, pagination: { page, limit, total, totalPages: Math.ceil(total / limit) } }, headers: {}, statusCode: 200 };
	};
	return { seen, respond };
}

/** Run the request the way n8n does: its own pagination loop, with the HTTP call replaced. */
async function run(saved, total) {
	const { request, routing, single } = build(saved);
	const api = fakeApi(total);
	routing.rawRoutingRequest = async (_fns, data) => api.respond(data.options.qs ?? {});
	const items = await routing.makeRequest(request, single, 0, 0, undefined, request.requestOperations, undefined);
	return { api, items: [items].flat() };
}

const cubesIn = (items) => items.flatMap((item) => (item.json ?? item).cubes);

test('List reads every page by default, 100 Cubes at a time', async () => {
	const { api, items } = await run(LIST, 250);
	assert.equal(cubesIn(items).length, 250);
	assert.equal(cubesIn(items)[249].id, 'cube_250');
	assert.deepEqual(
		api.seen.map((qs) => [qs.page, qs.limit]),
		[
			[1, 100],
			[2, 100],
			[3, 100],
		],
	);
});

test('List with every Cube on one page makes one request', async () => {
	const { api, items } = await run(LIST, 7);
	assert.equal(cubesIn(items).length, 7);
	assert.equal(api.seen.length, 1);
});

test('List with no Cubes makes one request and returns the empty page', async () => {
	const { api, items } = await run(LIST, 0);
	assert.equal(cubesIn(items).length, 0);
	assert.equal(api.seen.length, 1);
});

test('List with Return All off sends one request for the first Limit Cubes', async () => {
	const { api, items } = await run({ ...LIST, returnAll: false, limit: 5 }, 250);
	assert.deepEqual(api.seen, [{ limit: 5 }]);
	assert.deepEqual(
		cubesIn(items).map((c) => c.id),
		['cube_1', 'cube_2', 'cube_3', 'cube_4', 'cube_5'],
	);
});

test('List with Return All off uses a Limit of 50 by default, and never asks for more than the API gives', async () => {
	const unchanged = await run({ ...LIST, returnAll: false }, 250);
	assert.deepEqual(unchanged.api.seen, [{ limit: 50 }]);
	const tooMany = await run({ ...LIST, returnAll: false, limit: 500 }, 250);
	assert.deepEqual(tooMany.api.seen, [{ limit: 100 }]);
});

test('List still GETs the Space cubes path', () => {
	const { request } = build(LIST);
	assert.equal(request.options.method, 'GET');
	assert.equal(request.options.url, '/spaces/space_1/cubes');
});

test('Return All and Limit show only on Cube List, and Limit only when Return All is off', () => {
	const prop = (name, resource) =>
		desc.properties.find((p) => p.name === name && p.displayOptions?.show?.resource?.includes(resource));
	const returnAll = prop('returnAll', 'cube');
	assert.ok(returnAll, 'Cube has a Return All');
	assert.deepEqual(returnAll.displayOptions.show.operation, ['list']);
	assert.equal(returnAll.default, true);
	const limit = prop('limit', 'cube');
	assert.ok(limit, 'Cube List has a Limit');
	assert.deepEqual(limit.displayOptions.show.operation, ['list']);
	assert.deepEqual(limit.displayOptions.show.returnAll, [false]);
	// The Webhook List Deliveries Limit is a different field and stays as it was.
	assert.deepEqual(prop('limit', 'webhook').displayOptions.show.operation, ['listDeliveries']);
});
