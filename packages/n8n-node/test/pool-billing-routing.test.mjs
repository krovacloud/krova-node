import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { test } from 'node:test';

// The request the declarative router builds for the Sandbox Pool resource and the monthly and pool
// billing operations of a Cube, from the COMPILED node. Same harness as parity-routing.test.mjs:
// nothing is sent over the network.

const require = createRequire(import.meta.url);
const { NodeHelpers, Workflow } = require('n8n-workflow');
const { RoutingNode } = require(
	join(dirname(require.resolve('n8n-core')), 'execution-engine', 'routing-node.js'),
);
const { Krova } = await import('../dist/nodes/Krova/Krova.node.js');

const nodeType = new Krova();
const desc = nodeType.description;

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
	};
	const request = { options: { qs: {}, body: {}, headers: {} }, preSend: [], postReceive: [], requestOperations: {} };
	for (const property of desc.properties) {
		const value = parameters[property.name];
		routing.mergeOptions(
			request,
			routing.getRequestOptionsFromParameters(single, property, 0, 0, '', { $value: value, $version: 2 }),
		);
	}
	return {
		method: request.options.method,
		url: request.options.url,
		headers: request.options.headers,
		body: JSON.parse(JSON.stringify(request.options.body)),
	};
}

const pool = { resource: 'pool', spaceId: 'space_1' };
const cube = { resource: 'cube', spaceId: 'space_1', cubeId: 'cube_1' };
const base = '/spaces/space_1/cubes/cube_1';

test('Pool Get, Get Menu and Get Usage are GETs with no body', () => {
	for (const [operation, suffix] of [
		['get', ''],
		['menu', '/menu'],
		['usage', '/usage'],
	]) {
		const req = requestFor({ ...pool, operation });
		assert.equal(req.method, 'GET', operation);
		assert.equal(req.url, `/spaces/space_1/pool${suffix}`, operation);
		assert.deepEqual(req.body, {}, operation);
	}
});

test('Pool Preview Change posts the size', () => {
	const req = requestFor({ ...pool, operation: 'preview', poolVcpu: 4, poolDiskGb: 80 });
	assert.equal(req.method, 'POST');
	assert.equal(req.url, '/spaces/space_1/pool/preview');
	assert.deepEqual(req.body, { vcpu: 4, diskGb: 80 });
});

test('Pool Set puts the size, and sends the request ID and the key only when added', () => {
	const plain = requestFor({ ...pool, operation: 'set', poolVcpu: 4, poolDiskGb: 80 });
	assert.equal(plain.method, 'PUT');
	assert.equal(plain.url, '/spaces/space_1/pool');
	assert.deepEqual(plain.body, { vcpu: 4, diskGb: 80 });
	assert.equal(plain.headers['Idempotency-Key'], undefined);

	const keyed = requestFor({
		...pool,
		operation: 'set',
		poolVcpu: 0,
		poolDiskGb: 0,
		poolSetOptions: { requestId: 'req-12345678', idempotencyKey: 'k-1' },
	});
	assert.deepEqual(keyed.body, { vcpu: 0, diskGb: 0, requestId: 'req-12345678' });
	assert.equal(keyed.headers['Idempotency-Key'], 'k-1');
});

test('the Cube billing operations post or delete their own route, with the key only when added', () => {
	for (const [operation, method, suffix] of [
		['cancel', 'POST', '/cancel'],
		['undo-cancel', 'POST', '/undo-cancel'],
		['promote', 'POST', '/promote'],
		['demote', 'POST', '/demote'],
		['undo-demote', 'DELETE', '/demote'],
		['convert', 'POST', '/convert'],
		['migrate', 'POST', '/migrate'],
	]) {
		const plain = requestFor({ ...cube, operation });
		assert.equal(plain.method, method, operation);
		assert.equal(plain.url, `${base}${suffix}`, operation);
		assert.equal(plain.headers['Idempotency-Key'], undefined, operation);
		const keyed = requestFor({ ...cube, operation, cubeActionOptions: { idempotencyKey: 'k-2' } });
		assert.equal(keyed.headers['Idempotency-Key'], 'k-2', operation);
	}
});

test('Cancel Monthly sends keepBackup, and only Cancel does', () => {
	assert.deepEqual(requestFor({ ...cube, operation: 'cancel' }).body, { keepBackup: false });
	assert.deepEqual(requestFor({ ...cube, operation: 'cancel', keepBackup: true }).body, { keepBackup: true });
	assert.deepEqual(requestFor({ ...cube, operation: 'promote', keepBackup: true }).body, {});
});

test('Create sends billing only when it is added', () => {
	const fields = { name: 'web', image: 'ubuntu-24.04', vcpu: 1, ramGb: 1, diskGb: 20, sshPublicKey: 'ssh-ed25519 AAAA' };
	const plain = requestFor({ ...cube, operation: 'create', ...fields });
	assert.equal('billing' in plain.body, false);
	const monthly = requestFor({ ...cube, operation: 'create', ...fields, additionalFields: { billing: 'monthly' } });
	assert.equal(monthly.body.billing, 'monthly');
});

test('Pool is a resource, and the new Cube operations are listed', () => {
	const resource = desc.properties.find((p) => p.name === 'resource');
	assert.ok(resource.options.some((o) => o.value === 'pool'));
	const cubeOps = desc.properties.find((p) => p.name === 'operation' && p.displayOptions?.show?.resource?.[0] === 'cube');
	for (const value of ['cancel', 'undo-cancel', 'promote', 'demote', 'undo-demote', 'convert', 'migrate']) {
		assert.ok(cubeOps.options.some((o) => o.value === value), value);
	}
});
