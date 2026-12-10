import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { test } from 'node:test';

// What the operations that bring the node level with the SDK actually send, built by n8n-core's own
// declarative router (RoutingNode) from the COMPILED node, the way `runNode` does it: parameters
// resolved with their defaults as n8n loads a saved workflow, then every property's routing merged
// into one request. Nothing is sent over the network; the test reads the request n8n would make.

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
	// The body goes out as JSON, which is where an undefined key disappears.
	return {
		method: request.options.method,
		url: request.options.url,
		headers: request.options.headers,
		body: JSON.parse(JSON.stringify(request.options.body)),
	};
}

const cube = { resource: 'cube', spaceId: 'space_1', cubeId: 'cube_1' };
const base = '/spaces/space_1/cubes/cube_1';

test('Pause and Resume post to their own endpoints, and send the idempotency key only when added', () => {
	for (const operation of ['pause', 'resume']) {
		const plain = requestFor({ ...cube, operation });
		assert.equal(plain.method, 'POST');
		assert.equal(plain.url, `${base}/${operation}`);
		assert.deepEqual(plain.body, {});
		assert.equal(plain.headers['Idempotency-Key'], undefined);
		const keyed = requestFor({ ...cube, operation, cubeActionOptions: { idempotencyKey: 'k-1' } });
		assert.equal(keyed.headers['Idempotency-Key'], 'k-1');
	}
});

test('Delete, Restart and Start take the idempotency key too', () => {
	for (const [operation, method, suffix] of [
		['delete', 'DELETE', ''],
		['restart', 'POST', '/restart'],
		['wake', 'POST', '/wake'],
	]) {
		const req = requestFor({ ...cube, operation, cubeActionOptions: { idempotencyKey: 'k-2' } });
		assert.equal(req.method, method);
		assert.equal(req.url, `${base}${suffix}`);
		assert.equal(req.headers['Idempotency-Key'], 'k-2');
	}
});

test('Power Off sends force and the key only when added', () => {
	const plain = requestFor({ ...cube, operation: 'power-off' });
	assert.deepEqual(plain.body, {});
	const forced = requestFor({ ...cube, operation: 'power-off', powerOffOptions: { force: true, idempotencyKey: 'k-3' } });
	assert.deepEqual(forced.body, { force: true });
	assert.equal(forced.headers['Idempotency-Key'], 'k-3');
});

test('Resize sends only the dimensions that were added, under resources', () => {
	const req = requestFor({ ...cube, operation: 'resize', resizeFields: { vcpu: 4, diskGb: 40, idempotencyKey: 'k-4' } });
	assert.equal(req.method, 'POST');
	assert.equal(req.url, `${base}/resize`);
	assert.deepEqual(req.body, { resources: { vcpu: 4, diskGb: 40 } });
	assert.equal(req.headers['Idempotency-Key'], 'k-4');
});

test('Update sends only the settings that were added', () => {
	const req = requestFor({
		...cube,
		operation: 'update',
		cubeUpdateFields: {
			name: 'renamed',
			labels: { label: [{ key: 'team', value: 'ml' }] },
			idleAction: 'pause',
			idleTimeoutMinutes: 30,
			sandbox: false,
			deleteWhenStopped: false,
			autoSnapshots: true,
			backupOnDelete: false,
			terminationProtection: true,
		},
	});
	assert.equal(req.method, 'PATCH');
	assert.equal(req.url, base);
	assert.deepEqual(req.body, {
		name: 'renamed',
		labels: { team: 'ml' },
		idleAction: 'pause',
		idleTimeoutMinutes: 30,
		sandbox: false,
		deleteWhenStopped: false,
		autoSnapshots: true,
		backupOnDelete: false,
		terminationProtection: true,
	});
});

test('Update turns the idle timeout and the deadline off with 0, sets a deadline, and clears labels with none', () => {
	const off = requestFor({ ...cube, operation: 'update', cubeUpdateFields: { idleTimeoutMinutes: 0, deleteAfter: 0 } });
	assert.deepEqual(off.body, { idleTimeoutMinutes: null, deleteAfter: null });
	const set = requestFor({ ...cube, operation: 'update', cubeUpdateFields: { deleteAfter: 90, labels: { label: [] } } });
	assert.deepEqual(set.body, { deleteAfter: 90, labels: {} });
});

test('Set SSH Port is a PUT of the in-Cube port, and Get SSH Info a GET', () => {
	const put = requestFor({ ...cube, operation: 'setSshPort', sshCubePort: 2200 });
	assert.equal(put.method, 'PUT');
	assert.equal(put.url, `${base}/ssh-port`);
	assert.deepEqual(put.body, { cubePort: 2200 });
	const get = requestFor({ ...cube, operation: 'getSsh' });
	assert.equal(get.method, 'GET');
	assert.equal(get.url, `${base}/ssh`);
});

test('Create from a snapshot sends no image, and carries the new fields only when added', () => {
	const plain = requestFor({
		resource: 'cube', operation: 'create', spaceId: 'space_1', name: 'a', image: 'ubuntu-24.04',
		sshPublicKey: 'ssh-ed25519 AAAA', vcpu: 1, ramGb: 1, diskGb: 10,
	});
	assert.deepEqual(plain.body, {
		name: 'a', image: 'ubuntu-24.04', sshPublicKey: 'ssh-ed25519 AAAA', resources: { vcpu: 1, ramGb: 1, diskGb: 10 },
	});
	assert.equal(plain.headers['Idempotency-Key'], undefined);

	const fromSnapshot = requestFor({
		resource: 'cube', operation: 'create', spaceId: 'space_1', name: 'a', image: '',
		sshPublicKey: 'ssh-ed25519 AAAA', vcpu: 1, ramGb: 1, diskGb: 20,
		additionalFields: {
			snapshotId: 'snap_1', terminationProtection: true, autoSnapshots: false, backupOnDelete: false,
			idleAction: 'pause', idleTimeoutMinutes: 15, idempotencyKey: 'k-5',
		},
	});
	assert.equal('image' in fromSnapshot.body, false, 'an empty image is not sent');
	assert.deepEqual(fromSnapshot.body, {
		name: 'a', sshPublicKey: 'ssh-ed25519 AAAA', resources: { vcpu: 1, ramGb: 1, diskGb: 20 },
		snapshotId: 'snap_1', terminationProtection: true, autoSnapshots: false, backupOnDelete: false,
		idleAction: 'pause', idleTimeoutMinutes: 15,
	});
	assert.equal(fromSnapshot.headers['Idempotency-Key'], 'k-5');
});

test('Idle Action offers Pause on Create', () => {
	const extra = desc.properties.find((p) => p.name === 'additionalFields' && p.displayOptions.show.operation.includes('create') && p.displayOptions.show.resource.includes('cube'));
	const idle = extra.options.find((o) => o.name === 'idleAction');
	assert.deepEqual(idle.options.map((o) => o.value).sort(), ['delete', 'pause', 'stop']);
});

test('Preview List, Create, Get and Delete', () => {
	const ids = { resource: 'preview', spaceId: 'space_1', cubeId: 'cube_1' };
	const list = requestFor({ ...ids, operation: 'list' });
	assert.equal(list.method, 'GET');
	assert.equal(list.url, `${base}/previews`);

	const plain = requestFor({ ...ids, operation: 'create', previewPort: 3000 });
	assert.equal(plain.method, 'POST');
	assert.equal(plain.url, `${base}/previews`);
	assert.deepEqual(plain.body, { port: 3000 });
	assert.equal(plain.headers['Idempotency-Key'], undefined);

	const full = requestFor({ ...ids, operation: 'create', previewPort: 3000, previewOptions: { ttlSeconds: 600, mode: 'control', idempotencyKey: 'k-6' } });
	assert.deepEqual(full.body, { port: 3000, ttlSeconds: 600, mode: 'control' });
	assert.equal(full.headers['Idempotency-Key'], 'k-6');

	const get = requestFor({ ...ids, operation: 'get', previewId: 'pv_1' });
	assert.equal(get.method, 'GET');
	assert.equal(get.url, `${base}/previews/pv_1`);
	const del = requestFor({ ...ids, operation: 'delete', previewId: 'pv_1' });
	assert.equal(del.method, 'DELETE');
	assert.equal(del.url, `${base}/previews/pv_1`);
});

test('Preview Create warns that the link is shown once', () => {
	const block = desc.properties.find((p) => p.name === 'operation' && p.displayOptions?.show?.resource?.includes('preview'));
	const create = block.options.find((o) => o.value === 'create');
	assert.match(create.description, /once/i);
	assert.match(create.description, /password/i);
});

test('Space Get reads /space', () => {
	const req = requestFor({ resource: 'space', operation: 'get' });
	assert.equal(req.method, 'GET');
	assert.equal(req.url, '/space');
});

test('Template List reads the templates, with each label as its own label parameter', () => {
	const plain = requestFor({ resource: 'template', operation: 'list', spaceId: 'space_1' });
	assert.equal(plain.method, 'GET');
	assert.equal(plain.url, '/spaces/space_1/templates');
	const filtered = requestFor({
		resource: 'template', operation: 'list', spaceId: 'space_1',
		templateOptions: { labelFilter: 'team=ml, env=ci' },
	});
	assert.equal(filtered.url, '/spaces/space_1/templates?label=team%3Dml&label=env%3Dci');
});

test('Snapshot Update marks a template and sets labels in one PATCH', () => {
	const ids = { resource: 'snapshot', spaceId: 'space_1', cubeId: 'cube_1', snapshotId: 'snap_1' };
	const req = requestFor({
		...ids, operation: 'update',
		snapshotUpdateFields: { isTemplate: true, labels: { label: [{ key: 'os', value: 'ubuntu' }] } },
	});
	assert.equal(req.method, 'PATCH');
	assert.equal(req.url, `${base}/snapshots/snap_1`);
	assert.deepEqual(req.body, { isTemplate: true, labels: { os: 'ubuntu' } });
	const clear = requestFor({ ...ids, operation: 'update', snapshotUpdateFields: { isTemplate: false } });
	assert.deepEqual(clear.body, { isTemplate: false });
});

test('Snapshot Create and Restore take the idempotency key', () => {
	const ids = { resource: 'snapshot', spaceId: 'space_1', cubeId: 'cube_1' };
	const create = requestFor({ ...ids, operation: 'create', snapshotActionOptions: { idempotencyKey: 'k-7' } });
	assert.equal(create.headers['Idempotency-Key'], 'k-7');
	const restore = requestFor({ ...ids, operation: 'restore', snapshotId: 'snap_1', snapshotActionOptions: { idempotencyKey: 'k-8' } });
	assert.equal(restore.url, `${base}/restore`);
	assert.deepEqual(restore.body, { snapshotId: 'snap_1' });
	assert.equal(restore.headers['Idempotency-Key'], 'k-8');
});

test('Domain Records reads the DNS records of a mapping', () => {
	const req = requestFor({ resource: 'domain', operation: 'records', spaceId: 'space_1', cubeId: 'cube_1', mappingId: 'm_1' });
	assert.equal(req.method, 'GET');
	assert.equal(req.url, `${base}/domains/m_1/records`);
});

test('Domain settings are sent only when added, as the API names them', () => {
	const ids = { resource: 'domain', spaceId: 'space_1', cubeId: 'cube_1', mappingId: 'm_1', originScheme: 'unchanged' };
	const req = requestFor({
		...ids, operation: 'update',
		domainAdditionalFields: {
			securityHeadersMode: 'app_managed',
			responseHeaderTimeoutSecs: 120,
			maxRequestBodyMb: 50,
			responseCompression: true,
			ipAllowList: '203.0.113.0/24, 198.51.100.7',
			ipDenyList: '192.0.2.1',
			basicAuthUser: 'admin',
			basicAuthPassword: 'pw-1234',
			corsConfig: '{"allowedOrigins":["https://app.example.com"]}',
			responseHeaderOverrides: '{"set":{"X-A":"1"},"remove":["Server"]}',
			requestHeaderOverrides: '{"set":{"X-B":"2"}}',
		},
	});
	assert.deepEqual(req.body, {
		securityHeadersMode: 'app_managed',
		responseHeaderTimeoutSecs: 120,
		maxRequestBodyMb: 50,
		responseCompression: true,
		ipAllowList: ['203.0.113.0/24', '198.51.100.7'],
		ipDenyList: ['192.0.2.1'],
		basicAuthUser: 'admin',
		basicAuthPassword: 'pw-1234',
		corsConfig: { allowedOrigins: ['https://app.example.com'] },
		responseHeaderOverrides: { set: { 'X-A': '1' }, remove: ['Server'] },
		requestHeaderOverrides: { set: { 'X-B': '2' } },
	});
});

test('Domain settings turn off with an empty list, 0, off and null', () => {
	const req = requestFor({
		resource: 'domain', operation: 'update', spaceId: 'space_1', cubeId: 'cube_1', mappingId: 'm_1', originScheme: 'unchanged',
		domainAdditionalFields: {
			ipAllowList: '', ipDenyList: '', maxRequestBodyMb: 0, basicAuthUser: 'off',
			corsConfig: 'null', responseHeaderOverrides: 'null', requestHeaderOverrides: 'null',
		},
	});
	assert.deepEqual(req.body, {
		ipAllowList: [], ipDenyList: [], maxRequestBodyMb: null, basicAuthUser: null,
		corsConfig: null, responseHeaderOverrides: null, requestHeaderOverrides: null,
	});
});

test('Domain Create takes the idempotency key, and Update has no such field', () => {
	const ids = { resource: 'domain', spaceId: 'space_1', cubeId: 'cube_1' };
	const req = requestFor({ ...ids, operation: 'create', domain: 'a.example.com', port: 80, domainCreateOptions: { idempotencyKey: 'k-9' } });
	assert.equal(req.headers['Idempotency-Key'], 'k-9');
	const field = desc.properties.find((p) => p.name === 'domainCreateOptions');
	assert.deepEqual(field.displayOptions.show.operation, ['create']);
});

test('TCP Mapping Create sends the label, the allow-list and the key only when added', () => {
	const ids = { resource: 'tcpMapping', spaceId: 'space_1', cubeId: 'cube_1', cubePort: 5432, operation: 'create' };
	const plain = requestFor(ids);
	assert.deepEqual(plain.body, { cubePort: 5432 });
	const full = requestFor({
		...ids,
		tcpMappingAdditionalFields: { label: 'postgres', whitelistedIps: '203.0.113.0/24, 198.51.100.7', idempotencyKey: 'k-10' },
	});
	assert.deepEqual(full.body, { cubePort: 5432, label: 'postgres', whitelistedIps: ['203.0.113.0/24', '198.51.100.7'] });
	assert.equal(full.headers['Idempotency-Key'], 'k-10');
});

test('Import Create, Get, Complete and Cancel', () => {
	const ids = { resource: 'import', spaceId: 'space_1' };
	const create = requestFor({
		...ids, operation: 'create', importName: 'restored', fileSizeBytes: 5_000_000,
		sshKeyMode: 'replace', importSshPublicKey: 'ssh-ed25519 AAAA',
		importOptions: { region: 'us-east', vcpusOverride: 2, ramMbOverride: 2048, diskGbOverride: 20, userData: '#!/bin/sh', expectedConfig: '{"vcpus":1,"ramMb":1024,"diskLimitGb":10}' },
	});
	assert.equal(create.method, 'POST');
	assert.equal(create.url, '/spaces/space_1/cubes/imports');
	assert.deepEqual(create.body, {
		name: 'restored', fileSizeBytes: 5_000_000, sshKeyMode: 'replace', sshPublicKey: 'ssh-ed25519 AAAA',
		region: 'us-east', vcpusOverride: 2, ramMbOverride: 2048, diskGbOverride: 20, userData: '#!/bin/sh',
		expectedConfig: { vcpus: 1, ramMb: 1024, diskLimitGb: 10 },
	});

	const keep = requestFor({ ...ids, operation: 'create', importName: 'restored', fileSizeBytes: 5_000_000, sshKeyMode: 'keep' });
	assert.deepEqual(keep.body, { name: 'restored', fileSizeBytes: 5_000_000, sshKeyMode: 'keep' });

	const get = requestFor({ ...ids, operation: 'get', importId: 'im_1' });
	assert.equal(get.method, 'GET');
	assert.equal(get.url, '/spaces/space_1/cubes/imports/im_1');

	const complete = requestFor({
		...ids, operation: 'complete', importId: 'im_1',
		importParts: '[{"partNumber":1,"etag":"abc"}]',
		completeVcpus: 1, completeRamMb: 1024, completeDiskLimitGb: 10, completeImageId: 'ubuntu-24.04',
	});
	assert.equal(complete.method, 'POST');
	assert.equal(complete.url, '/spaces/space_1/cubes/imports/im_1/complete');
	assert.deepEqual(complete.body, {
		parts: [{ partNumber: 1, etag: 'abc' }],
		config: { vcpus: 1, ramMb: 1024, diskLimitGb: 10, imageId: 'ubuntu-24.04', userData: null },
	});

	const cancel = requestFor({ ...ids, operation: 'cancel', importId: 'im_1' });
	assert.equal(cancel.method, 'DELETE');
	assert.equal(cancel.url, '/spaces/space_1/cubes/imports/im_1');
});

test('Import Create warns that the upload parts are credentials and that it uploads nothing', () => {
	const block = desc.properties.find((p) => p.name === 'operation' && p.displayOptions?.show?.resource?.includes('import'));
	const create = block.options.find((o) => o.value === 'create');
	assert.match(create.description, /upload/i);
	assert.match(create.description, /secret/i);
});
