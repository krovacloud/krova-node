import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { test } from 'node:test';

// Basic Auth on a domain: the user and the password go together, as the MCP server's update_domain checks
// them, and the user name `off` removes Basic Auth only when no password comes with it, so a real user
// called `off` is still possible. The request is built by n8n-core's own declarative router and each
// preSend it collected is run on it, the way `runNode` does.

const require = createRequire(import.meta.url);
const { NodeHelpers, Workflow } = require('n8n-workflow');
const { RoutingNode } = require(
	join(dirname(require.resolve('n8n-core')), 'execution-engine', 'routing-node.js'),
);
const { Krova } = await import('../dist/nodes/Krova/Krova.node.js');
const { checkBasicAuth } = await import('../dist/nodes/Krova/basic-auth.js');

const nodeType = new Krova();
const desc = nodeType.description;

async function send(saved) {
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
	let options = request.options;
	for (const preSend of request.preSend) options = await preSend.call(single, options);
	return JSON.parse(JSON.stringify(options.body));
}

const ids = { resource: 'domain', spaceId: 'space_1', cubeId: 'cube_1', mappingId: 'm_1', originScheme: 'unchanged' };
const update = (fields) => send({ ...ids, operation: 'update', domainAdditionalFields: fields });

test('checkBasicAuth: a user and a password go together', () => {
	assert.equal(checkBasicAuth({}), null);
	assert.equal(checkBasicAuth({ basicAuthUser: 'admin', basicAuthPassword: 'pw' }), null);
	assert.equal(checkBasicAuth({ basicAuthUser: null }), null);
	assert.equal(checkBasicAuth({ basicAuthUser: '', basicAuthPassword: '' }), null);
	assert.match(checkBasicAuth({ basicAuthUser: 'admin' }), /Basic Auth User needs Basic Auth Password/);
	assert.match(checkBasicAuth({ basicAuthUser: 'admin', basicAuthPassword: '' }), /needs Basic Auth Password/);
	assert.match(checkBasicAuth({ basicAuthPassword: 'pw' }), /Basic Auth Password needs Basic Auth User/);
	assert.match(checkBasicAuth({ basicAuthUser: null, basicAuthPassword: 'pw' }), /not with off/);
});

test('a user and a password sent together go out as they are', async () => {
	assert.deepEqual(await update({ basicAuthUser: 'admin', basicAuthPassword: 'pw-1234' }), {
		basicAuthUser: 'admin',
		basicAuthPassword: 'pw-1234',
	});
});

test('a user without a password, or a password without a user, stops the node before the request', async () => {
	await assert.rejects(update({ basicAuthUser: 'admin' }), /Basic Auth User needs Basic Auth Password/);
	await assert.rejects(update({ basicAuthPassword: 'pw-1234' }), /Basic Auth Password needs Basic Auth User/);
});

test('the same check runs on Create', async () => {
	const create = { resource: 'domain', operation: 'create', spaceId: 'space_1', cubeId: 'cube_1', domain: 'a.example.com', port: 80 };
	await assert.rejects(
		send({ ...create, domainAdditionalFields: { basicAuthUser: 'admin' } }),
		/Basic Auth User needs Basic Auth Password/,
	);
	const ok = await send({ ...create, domainAdditionalFields: { basicAuthUser: 'admin', basicAuthPassword: 'pw' } });
	assert.equal(ok.basicAuthUser, 'admin');
});

test('off alone still removes Basic Auth', async () => {
	assert.deepEqual(await update({ basicAuthUser: 'off' }), { basicAuthUser: null });
});

test('off with a password is a real user called off', async () => {
	assert.deepEqual(await update({ basicAuthUser: 'off', basicAuthPassword: 'pw-1234' }), {
		basicAuthUser: 'off',
		basicAuthPassword: 'pw-1234',
	});
});

test('no Basic Auth fields: the request is unchanged', async () => {
	assert.deepEqual(await update({ responseCompression: true }), { responseCompression: true });
});
