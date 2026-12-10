import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { test } from 'node:test';

// The API ignores an Idempotency-Key longer than 255 characters without an error, so the action runs with
// no dedupe. The node stops before it sends one, the same rule as the SDK (this package does not depend
// on the SDK). The request is built by n8n-core's own declarative router, and each preSend it collected
// is run on it the way `runNode` does.

const require = createRequire(import.meta.url);
const { NodeHelpers, Workflow } = require('n8n-workflow');
const { RoutingNode } = require(
	join(dirname(require.resolve('n8n-core')), 'execution-engine', 'routing-node.js'),
);
const { Krova } = await import('../dist/nodes/Krova/Krova.node.js');
const { checkIdempotencyKey } = await import('../dist/nodes/Krova/shared.js');

const nodeType = new Krova();
const desc = nodeType.description;

/** The request n8n builds for these saved parameters, with the preSend functions it would run. */
function requestFor(saved) {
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
		getNode: () => node,
	};
	const request = { options: { qs: {}, body: {}, headers: {} }, preSend: [], postReceive: [], requestOperations: {} };
	for (const property of desc.properties) {
		const value = parameters[property.name];
		routing.mergeOptions(
			request,
			routing.getRequestOptionsFromParameters(single, property, 0, 0, '', { $value: value, $version: 2 }),
		);
	}
	return { request, single };
}

/** Run the collected preSend functions; resolves to the request options, or rejects with what the node would show. */
async function send(saved) {
	const { request, single } = requestFor(saved);
	let options = request.options;
	for (const preSend of request.preSend) options = await preSend.call(single, options);
	return options;
}

const cube = { resource: 'cube', spaceId: 'space_1', cubeId: 'cube_1', operation: 'pause' };

test('checkIdempotencyKey accepts 1 to 255 characters and refuses the rest', () => {
	assert.equal(checkIdempotencyKey('k'), null);
	assert.equal(checkIdempotencyKey('k'.repeat(255)), null);
	assert.match(checkIdempotencyKey('k'.repeat(256)), /Idempotency Key must be 1 to 255 characters \(got 256\)/);
	assert.match(checkIdempotencyKey(''), /1 to 255 characters \(got 0\)/);
	assert.match(checkIdempotencyKey('   '), /1 to 255 characters \(got 0\)/);
	assert.match(checkIdempotencyKey({}), /must be text or a number/);
});

test('a key of 255 characters goes out as the Idempotency-Key header', async () => {
	const options = await send({ ...cube, cubeActionOptions: { idempotencyKey: 'k'.repeat(255) } });
	assert.equal(options.headers['Idempotency-Key'], 'k'.repeat(255));
});

test('a key over 255 characters stops the node before the request, with a clear message', async () => {
	await assert.rejects(
		send({ ...cube, cubeActionOptions: { idempotencyKey: 'k'.repeat(256) } }),
		/Idempotency Key must be 1 to 255 characters \(got 256\)/,
	);
});

test('a numeric key, as ={{ $json.orderId }} hands over, is sent as its text', async () => {
	assert.equal(checkIdempotencyKey(12345), null);
	assert.equal(checkIdempotencyKey(12345n), null);
	const options = await send({ ...cube, cubeActionOptions: { idempotencyKey: 12345 } });
	assert.equal(options.headers['Idempotency-Key'], '12345');
});

test('an object, an array or a boolean is still refused as a key', () => {
	for (const key of [{ a: 1 }, ['k'], true, false, null, Number.NaN, Number.POSITIVE_INFINITY]) {
		assert.match(checkIdempotencyKey(key), /must be text or a number/, String(key));
	}
});

test('an empty key stops the node too, since the API would ignore it', async () => {
	await assert.rejects(
		send({ ...cube, cubeActionOptions: { idempotencyKey: '' } }),
		/1 to 255 characters \(got 0\)/,
	);
});

test('with no key added, nothing is checked and no header is sent', async () => {
	const options = await send(cube);
	assert.equal(options.headers['Idempotency-Key'], undefined);
});

test('every place that takes an Idempotency Key carries the check', () => {
	const seen = [];
	const walk = (props) => {
		for (const p of props ?? []) {
			if (p.name === 'idempotencyKey') seen.push(p);
			walk(p.options);
			walk(p.values);
		}
	};
	walk(desc.properties);
	assert.ok(seen.length >= 8, `found ${seen.length}`);
	for (const p of seen) assert.equal(p.routing?.send?.preSend?.length, 1, JSON.stringify(p.displayName));
});
