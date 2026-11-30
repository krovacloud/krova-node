import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { test } from 'node:test';

// What Cube Create and Extend actually send, built by n8n-core's own
// declarative router (RoutingNode) from the COMPILED node, the way `runNode`
// does it: parameters resolved with their defaults as n8n loads a saved
// workflow, then every property's routing merged into one request. Nothing is
// sent over the network; the test reads the request n8n would make. Same
// harness as domain-routing.test.mjs.

const require = createRequire(import.meta.url);
const { NodeHelpers, Workflow } = require('n8n-workflow');
const { RoutingNode } = require(
	join(dirname(require.resolve('n8n-core')), 'execution-engine', 'routing-node.js'),
);
const { Krova } = await import('../dist/nodes/Krova/Krova.node.js');

const nodeType = new Krova();
const desc = nodeType.description;

/** The request n8n builds for these saved parameters. */
function requestFor(saved) {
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
	// The body goes out as JSON, which is where an undefined key disappears.
	return { method: request.options.method, url: request.options.url, body: JSON.parse(JSON.stringify(request.options.body)) };
}

const CREATE = {
	resource: 'cube',
	operation: 'create',
	spaceId: 'space_1',
	name: 'ci-1',
	image: 'ubuntu-24.04',
	sshPublicKey: 'ssh-ed25519 AAAA',
	vcpu: 1,
	ramGb: 1,
	diskGb: 10,
};

const BASE_BODY = {
	name: 'ci-1',
	image: 'ubuntu-24.04',
	sshPublicKey: 'ssh-ed25519 AAAA',
	resources: { vcpu: 1, ramGb: 1, diskGb: 10 },
};

test('a Create saved before the sandbox options sends exactly what it sent before', () => {
	const req = requestFor(CREATE);
	assert.equal(req.method, 'POST');
	assert.equal(req.url, '/spaces/space_1/cubes');
	assert.deepEqual(req.body, BASE_BODY);
});

test('Create sends each sandbox option only when it is added', () => {
	const sandbox = requestFor({ ...CREATE, additionalFields: { sandbox: true } });
	assert.deepEqual(sandbox.body, { ...BASE_BODY, sandbox: true });

	const all = requestFor({
		...CREATE,
		additionalFields: {
			deleteAfter: 120,
			deleteWhenStopped: true,
			idleTimeoutMinutes: 30,
			idleAction: 'delete',
			region: 'us-east',
		},
	});
	assert.deepEqual(all.body, {
		...BASE_BODY,
		deleteAfter: 120,
		deleteWhenStopped: true,
		idleTimeoutMinutes: 30,
		idleAction: 'delete',
		region: 'us-east',
	});
});

test('Create turns the Labels pairs into one object', () => {
	const req = requestFor({
		...CREATE,
		additionalFields: {
			labels: { label: [{ key: 'team', value: 'ml' }, { key: 'env', value: 'ci' }, { key: 'empty', value: '' }] },
		},
	});
	assert.deepEqual(req.body.labels, { team: 'ml', env: 'ci', empty: '' });
});

test('Create keeps a __proto__ label key as a key, so the server rejects it instead of it vanishing', () => {
	const req = requestFor({
		...CREATE,
		additionalFields: { labels: { label: [{ key: '__proto__', value: 'x' }] } },
	});
	assert.deepEqual(Object.keys(req.body.labels), ['__proto__']);
});

test('Create with Labels added but no pairs sends an empty labels object, never an error', () => {
	const req = requestFor({ ...CREATE, additionalFields: { labels: {} } });
	assert.deepEqual(req.body.labels, {});
});

test('the sandbox options are offered with the API limits', () => {
	const extra = desc.properties.find((p) => p.name === 'additionalFields');
	const option = (name) => extra.options.find((o) => o.name === name);
	assert.equal(option('deleteAfter').typeOptions.minValue, 5);
	assert.equal(option('deleteAfter').typeOptions.maxValue, 43200);
	assert.equal(option('idleTimeoutMinutes').typeOptions.minValue, 10);
	assert.equal(option('idleTimeoutMinutes').typeOptions.maxValue, 10080);
	assert.deepEqual(option('idleAction').options.map((o) => o.value).sort(), ['delete', 'stop']);
	// The collection stays alphabetical (the n8n lint rule), so no option is hidden down the list.
	const names = extra.options.map((o) => o.displayName);
	assert.deepEqual(names, [...names].sort());
});

test('Extend PATCHes { deleteAfter } to the Cube, as a number', () => {
	const req = requestFor({
		resource: 'cube',
		operation: 'extend',
		spaceId: 'space_1',
		cubeId: 'cube_1',
		deleteAfterMinutes: 90,
	});
	assert.equal(req.method, 'PATCH');
	assert.equal(req.url, '/spaces/space_1/cubes/cube_1');
	assert.deepEqual(req.body, { deleteAfter: 90 });
	assert.equal(typeof req.body.deleteAfter, 'number');
});

test('Extend shows the Cube ID and the minutes, and offers the 5 minute to 30 day range', () => {
	const cubeId = desc.properties.find((p) => p.name === 'cubeId' && p.displayOptions?.show?.resource?.includes('cube'));
	assert.ok(cubeId.displayOptions.show.operation.includes('extend'), 'Extend needs a Cube ID');
	const minutes = desc.properties.find((p) => p.name === 'deleteAfterMinutes');
	assert.deepEqual(minutes.displayOptions.show.operation, ['extend']);
	assert.equal(minutes.required, true);
	assert.equal(minutes.typeOptions.minValue, 5);
	assert.equal(minutes.typeOptions.maxValue, 43200);
});

test('Extend says the deadline replaces the old one and names the cube.expiring webhook', () => {
	const op = desc.properties
		.find((p) => p.name === 'operation' && p.displayOptions?.show?.resource?.includes('cube'))
		.options.find((o) => o.value === 'extend');
	assert.match(op.description, /replaces the old one, it is not added to it/);
	assert.match(op.description, /cube\.expiring webhook when a deadline is less than 10 minutes away/);
});
