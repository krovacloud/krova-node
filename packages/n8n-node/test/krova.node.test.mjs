import assert from 'node:assert/strict';
import { test } from 'node:test';

// Import the COMPILED output — this is what n8n actually loads at runtime.
const { Krova } = await import('../dist/nodes/Krova/Krova.node.js');
const { KrovaApi } = await import('../dist/credentials/KrovaApi.credentials.js');

const node = new Krova();
const desc = node.description;

function operationsForResource(resource) {
	// Each resource has its own `operation` property block, shown via displayOptions.
	const blocks = desc.properties.filter(
		(p) =>
			p.name === 'operation' &&
			p.displayOptions?.show?.resource?.includes(resource),
	);
	return blocks.flatMap((b) => b.options.map((o) => o.value));
}

/** The `routing.request` for one operation on one resource. */
function operationRouting(resource, operation) {
	const block = desc.properties.find(
		(p) => p.name === 'operation' && p.displayOptions?.show?.resource?.includes(resource),
	);
	return block.options.find((o) => o.value === operation).routing.request;
}

/** A single property definition by its `name`. */
function propertyByName(name) {
	return desc.properties.find((p) => p.name === name);
}

test('node description is well-formed', () => {
	assert.equal(desc.name, 'krova');
	assert.equal(desc.displayName, 'Krova Cloud');
	assert.deepEqual(desc.version, [1, 2]);
	assert.ok(desc.description.length > 0, 'has a description string');
	assert.equal(desc.icon, 'file:krova.svg');
	assert.deepEqual(desc.defaults, { name: 'Krova Cloud' });
	assert.ok(Array.isArray(desc.inputs) && desc.inputs.length === 1);
	assert.ok(Array.isArray(desc.outputs) && desc.outputs.length === 1);
});

test('node requires the krovaApi credential', () => {
	const cred = desc.credentials.find((c) => c.name === 'krovaApi');
	assert.ok(cred, 'krovaApi credential is declared');
	assert.equal(cred.required, true);
});

test('requestDefaults use the credential base URL', () => {
	assert.equal(desc.requestDefaults.baseURL, '={{ $credentials.baseUrl }}');
});

test('exposes all resources', () => {
	const resourceProp = desc.properties.find((p) => p.name === 'resource');
	assert.ok(resourceProp, 'resource selector exists');
	const values = resourceProp.options.map((o) => o.value);
	assert.deepEqual(values.sort(), [
		'backup',
		'backupShare',
		'catalog',
		'cube',
		'domain',
		'import',
		'pool',
		'preview',
		'snapshot',
		'space',
		'tcpMapping',
		'template',
		'webhook',
	]);
});

test('Cube resource has the expected operations', () => {
	const ops = operationsForResource('cube').sort();
	assert.deepEqual(ops, [
		'cancel', 'convert', 'create', 'delete', 'demote', 'extend', 'get', 'getSsh', 'list', 'migrate', 'pause',
		'power-off', 'promote', 'resize', 'restart', 'resume', 'setSshPort', 'setTerminationProtection',
		'undo-cancel', 'undo-demote', 'update', 'wake',
	]);
});

test('Pool resource has the expected operations', () => {
	assert.deepEqual(operationsForResource('pool').sort(), ['get', 'menu', 'preview', 'set', 'usage']);
});

test('Preview, Import, Space, Template and Snapshot have the expected operations', () => {
	assert.deepEqual(operationsForResource('preview').sort(), ['create', 'delete', 'get', 'list']);
	assert.deepEqual(operationsForResource('import').sort(), ['cancel', 'complete', 'create', 'get']);
	assert.deepEqual(operationsForResource('space'), ['get']);
	assert.deepEqual(operationsForResource('template'), ['list']);
	assert.deepEqual(operationsForResource('snapshot').sort(), ['create', 'delete', 'list', 'restore', 'update']);
});

test('Catalog resource has the expected operations', () => {
	const ops = operationsForResource('catalog').sort();
	assert.deepEqual(ops, ['getImages', 'getPricing', 'getRegions']);
});

test('Domain resource has list/create/update/delete operations', () => {
	assert.deepEqual(operationsForResource('domain').sort(), [
		'create',
		'delete',
		'list',
		'records',
		'update',
	]);
});

test('Update routes to PATCH on the mapping, and carries the origin scheme', () => {
	// The origin scheme is the only setting the node exposes today, and it is the
	// reason Update exists: a Cube that terminates TLS itself (a control panel
	// holding its own certificate) cannot be reached over cleartext, so an
	// already-attached domain has to be switchable after the fact.
	const update = operationRouting('domain', 'update');
	assert.equal(update.method, 'PATCH');
	assert.match(update.url, /\/domains\/.+$/);

	// One parameter name, two definitions: create offers the two schemes the API
	// accepts; update adds "Leave Unchanged" so an Update can change only the
	// PROXY setting. Same name, so a saved Update keeps its value.
	const fields = desc.properties.filter((p) => p.name === 'originScheme');
	assert.equal(fields.length, 2);
	const createField = fields.find((f) => f.displayOptions.show.operation.includes('create'));
	const updateField = fields.find((f) => f.displayOptions.show.operation.includes('update'));
	assert.deepEqual(createField.displayOptions.show.operation, ['create']);
	assert.deepEqual(updateField.displayOptions.show.operation, ['update']);
	assert.deepEqual(
		createField.options.map((o) => o.value).sort(),
		['http', 'https'],
		'only the two schemes the API accepts may be offered on create',
	);
	assert.deepEqual(updateField.options.map((o) => o.value).sort(), ['http', 'https', 'unchanged']);
	// ⛔ The update default stays http: n8n saves only non-default values, so a
	// saved Update that relied on the default must keep sending http.
	assert.equal(createField.default, 'http', 'cleartext stays the default');
	assert.equal(updateField.default, 'http', 'a saved Update keeps sending what it sent');
	for (const f of fields) assert.equal(f.routing.send.property, 'originScheme');
});

test('Domain create and update take the PROXY protocol as an added field only', () => {
	// A collection is sent only when the user adds it (n8n-core routing-node,
	// `type === 'collection'`), so an Update saved before this field existed
	// sends exactly what it sent then.
	const extra = propertyByName('domainAdditionalFields');
	assert.equal(extra.type, 'collection');
	assert.deepEqual(extra.default, {});
	assert.deepEqual(extra.displayOptions.show.operation.sort(), ['create', 'update']);

	const pp = extra.options.find((o) => o.name === 'proxyProtocol');
	assert.ok(pp, 'proxyProtocol is offered');
	assert.deepEqual(pp.options.map((o) => o.value).sort(), ['off', 'v1', 'v2']);
	assert.equal(pp.routing.send.property, 'proxyProtocol');
	// "Off" must reach the API as null (checked against n8n-workflow's expression
	// engine: the expression below yields null for "off" and the version string
	// otherwise).
	assert.equal(pp.routing.send.value, '={{ $value === "off" ? null : $value }}');

	const confirm = extra.options.find((o) => o.name === 'confirmMixedProxyProtocol');
	assert.ok(confirm, 'the mixed-port confirmation is offered');
	assert.equal(confirm.type, 'boolean');
	assert.equal(confirm.default, false);
	assert.equal(confirm.routing.send.property, 'confirmMixedProxyProtocol');
});

test('Snapshot resource has list/create/delete/restore/update operations', () => {
	assert.deepEqual(operationsForResource('snapshot').sort(), [
		'create',
		'delete',
		'list',
		'restore',
		'update',
	]);
});

test('Backup resource has get/getDownloadLink/list/share operations', () => {
	assert.deepEqual(operationsForResource('backup').sort(), ['get', 'getDownloadLink', 'list', 'share']);
	assert.equal(operationRouting('backup', 'share').method, 'POST');
	// The download link needs no further auth; the operation must say so.
	const download = desc.properties
		.find((p) => p.name === 'operation' && p.displayOptions?.show?.resource?.includes('backup'))
		.options.find((o) => o.value === 'getDownloadLink');
	assert.match(download.description, /secret/);
});

test('Backup Share resource has accept/cancel/decline/list operations, all but list as POST', () => {
	assert.deepEqual(operationsForResource('backupShare').sort(), ['accept', 'cancel', 'decline', 'list']);
	for (const op of ['accept', 'cancel', 'decline']) {
		assert.equal(operationRouting('backupShare', op).method, 'POST', `${op} is a POST`);
	}
	assert.equal(operationRouting('backupShare', 'list').method, 'GET');
});

test('TCP Mapping resource has list/create/delete operations', () => {
	assert.deepEqual(operationsForResource('tcpMapping').sort(), ['create', 'delete', 'list']);
});

test('TCP Mapping Create exposes UDP Enabled as an optional (Additional Fields) property, defaulting to true', () => {
	// UDP is forwarded by default alongside TCP: the API defaults `udpEnabled`
	// to `true` when the field is absent from the request body. Putting the
	// field inside "Additional Fields" (a collection) rather than as a plain
	// top-level boolean is what makes silence possible — n8n only includes a
	// collection entry in the resolved parameters when the user has actually
	// added it via "Add Field", so leaving it out sends nothing at all and
	// lets the server default apply. A plain top-level boolean would always
	// resolve to a value (its default or the override) and get sent on every
	// request, turning every mapping created without an opinion into
	// `udpEnabled: true` explicitly sent — not the same as omitting it, and
	// exactly the kind of drift that broke `whitelistedIps` before.
	// Named distinctly from the Cube resource's own `additionalFields` collection
	// (see the test right below this one) — reusing the same internal `name`
	// across two collections in one node is exactly the kind of key collision
	// that made this test brittle before the rename.
	const additionalFields = desc.properties.filter(
		(p) => p.name === 'tcpMappingAdditionalFields' && p.displayOptions?.show?.resource?.includes('tcpMapping'),
	);
	assert.equal(additionalFields.length, 1, 'tcpMapping create has one Additional Fields collection');
	assert.deepEqual(additionalFields[0].displayOptions.show.operation, ['create']);

	const udpEnabled = additionalFields[0].options.find((o) => o.name === 'udpEnabled');
	assert.ok(udpEnabled, 'udpEnabled option exists inside Additional Fields');
	assert.equal(udpEnabled.type, 'boolean');
	assert.equal(udpEnabled.default, true, 'UDP is on by default');
	assert.equal(udpEnabled.routing.send.type, 'body');
	assert.equal(udpEnabled.routing.send.property, 'udpEnabled');
});

test('Cube Create maps name/image/region/vcpu/ramGb/diskGb to the request body', () => {
	const props = desc.properties.filter((p) =>
		p.displayOptions?.show?.operation?.includes('create'),
	);
	const byName = Object.fromEntries(props.map((p) => [p.name, p]));

	assert.equal(byName.name.routing.send.property, 'name');
	assert.equal(byName.image.routing.send.property, 'image');
	assert.equal(byName.sshPublicKey.routing.send.property, 'sshPublicKey');
	assert.equal(byName.vcpu.routing.send.property, 'resources.vcpu');
	assert.equal(byName.ramGb.routing.send.property, 'resources.ramGb');
	assert.equal(byName.diskGb.routing.send.property, 'resources.diskGb');

	// region is an optional (Additional Fields) property
	const region = byName.additionalFields.options.find((o) => o.name === 'region');
	assert.equal(region.routing.send.property, 'region');
});

test('Cube Create Disk (GB) allows the 5 GB minimum in steps of 5', () => {
	const diskGb = desc.properties.find(
		(p) => p.name === 'diskGb' && p.displayOptions?.show?.operation?.includes('create'),
	);
	assert.equal(diskGb.typeOptions.minValue, 5);
	assert.equal(diskGb.typeOptions.numberStepSize, 5);
});

test('Cube operations route to the correct space-scoped endpoints', () => {
	const opProp = desc.properties.find(
		(p) => p.name === 'operation' && p.displayOptions?.show?.resource?.includes('cube'),
	);
	const routes = Object.fromEntries(
		opProp.options.map((o) => [o.value, o.routing.request]),
	);
	assert.equal(routes.list.method, 'GET');
	assert.match(routes.list.url, /\/spaces\/.*\/cubes$/);
	assert.equal(routes.create.method, 'POST');
	assert.equal(routes.delete.method, 'DELETE');
	assert.equal(routes['power-off'].method, 'POST');
	assert.match(routes['power-off'].url, /\/power-off$/);
	assert.equal(routes.wake.method, 'POST');
	assert.match(routes.wake.url, /\/wake$/);
	assert.equal(routes.restart.method, 'POST');
	assert.match(routes.restart.url, /\/restart$/);
});

// Restart is the only way a Cube picks up a refreshed guest kernel, and it acts
// on a RUNNING Cube — so it needs the Cube ID field, which renders only for the
// operations listed in that field's displayOptions. Omit it there and the
// operation still appears in the dropdown and is then unusable, with nothing in
// the node to say why.
test('Restart renders the Cube ID field and is not confusable with Start', () => {
	const cubeId = desc.properties.find(
		(p) => p.name === 'cubeId' && p.displayOptions?.show?.resource?.includes('cube'),
	);
	assert.ok(
		cubeId.displayOptions.show.operation.includes('restart'),
		'restart must be in the Cube ID field displayOptions or the field never renders',
	);

	const opProp = desc.properties.find(
		(p) => p.name === 'operation' && p.displayOptions?.show?.resource?.includes('cube'),
	);
	const restart = opProp.options.find((o) => o.value === 'restart');
	// The description is the only thing distinguishing this from Start in the UI.
	assert.match(restart.description, /cold-restart/i);
	assert.match(restart.description, /kernel/i);
	assert.match(restart.description, /running/i);
});

test('Cube Set Termination Protection is a PATCH that carries the flag in the body', () => {
	// The flag is the customer-facing gate against accidental deletion — exposed
	// as its own PATCH operation so the existing Cube Update surface stays
	// narrow. The flag is sent as `terminationProtection: <bool>` in the body,
	// matching the v1 PATCH contract — same path, same key, no second schema.
	const opProp = desc.properties.find(
		(p) => p.name === 'operation' && p.displayOptions?.show?.resource?.includes('cube'),
	);
	const op = opProp.options.find((o) => o.value === 'setTerminationProtection');
	assert.equal(op.routing.request.method, 'PATCH');
	assert.match(
		op.routing.request.url,
		/\/spaces\/\{\{ encodeURIComponent\(\$parameter\["spaceId"\]\) \}\}\/cubes\/\{\{ encodeURIComponent\(\$parameter\["cubeId"\]\) \}\}$/,
	);
	assert.deepEqual(op.routing.request.body, {
		terminationProtection: '={{ $parameter["terminationProtection"] }}',
	});

	// The boolean input field renders only for this operation; omit it from
	// displayOptions and the form sends nothing, the PATCH carries no flag,
	// and the server treats it as a no-op.
	const flagField = propertyByName('terminationProtection');
	assert.ok(flagField, 'terminationProtection field is declared');
	assert.equal(flagField.type, 'boolean');
	assert.equal(flagField.default, false);
	assert.deepEqual(flagField.displayOptions.show.operation, ['setTerminationProtection']);

	// The Cube ID field is in the same display list (the toggle is per-cube).
	const cubeId = desc.properties.find(
		(p) => p.name === 'cubeId' && p.displayOptions?.show?.resource?.includes('cube'),
	);
	assert.ok(
		cubeId.displayOptions.show.operation.includes('setTerminationProtection'),
		'Cube ID field must render for setTerminationProtection or the operation is unusable',
	);
});

test('Cube Delete surfaces a 409 from the server without swallowing the body', () => {
	// n8n's declarative HTTP routing does NOT swallow non-2xx bodies — the
	// node surfaces the server's 409 verbatim to the workflow, which is what
	// every consumer of `cube / Delete` (this node included) relies on to
	// branch on `error.code = "termination_protected"`. The Delete operation
	// therefore MUST NOT carry an `errorHandling` or response-mapping that
	// hides the 409; pin that here so a future "make it nicer" refactor
	// doesn't quietly break the contract.
	const opProp = desc.properties.find(
		(p) => p.name === 'operation' && p.displayOptions?.show?.resource?.includes('cube'),
	);
	const del = opProp.options.find((o) => o.value === 'delete');
	assert.equal(del.routing.request.method, 'DELETE');
	assert.match(del.routing.request.url, /\/cubes\/.*$/);
	assert.equal(
		del.routing.errorHandling,
		undefined,
		'Cube Delete must not declare an errorHandling override — the 409 body has to reach the workflow',
	);
});

test('path params (spaceId/cubeId) are URL-encoded to prevent path-segment injection', () => {
	// A spaceId/cubeId containing `?`, `#`, `/`, or spaces must not be able to
	// alter the request path/query. n8n interpolates routing URLs unencoded, so
	// every ID interpolation MUST be wrapped in encodeURIComponent(). Without it,
	// e.g. spaceId="x?evil=1" would inject a query string and swallow the intended
	// `/cubes` suffix (same host — the X-API-KEY host stays pinned — but the wrong
	// endpoint is hit).
	const opProp = desc.properties.find(
		(p) => p.name === 'operation' && p.displayOptions?.show?.resource?.includes('cube'),
	);
	for (const option of opProp.options) {
		const url = option.routing.request.url;
		if (url.includes('spaceId')) {
			assert.match(
				url,
				/encodeURIComponent\(\$parameter\["spaceId"\]\)/,
				`operation "${option.value}" must encode spaceId, got: ${url}`,
			);
			assert.doesNotMatch(
				url,
				/\{\{ \$parameter\["spaceId"\] \}\}/,
				`operation "${option.value}" must NOT interpolate spaceId raw`,
			);
		}
		if (url.includes('cubeId')) {
			assert.match(
				url,
				/encodeURIComponent\(\$parameter\["cubeId"\]\)/,
				`operation "${option.value}" must encode cubeId, got: ${url}`,
			);
			assert.doesNotMatch(
				url,
				/\{\{ \$parameter\["cubeId"\] \}\}/,
				`operation "${option.value}" must NOT interpolate cubeId raw`,
			);
		}
	}
});

test('the node never echoes the API key in any static config surface', () => {
	// Defense-in-depth: the compiled node description must not contain the raw
	// credential value anywhere except the credential-injection expression. The
	// key is only ever referenced as `$credentials.apiKey` inside the credential
	// class — never in the node's output mapping, subtitle, or routing.
	const serialized = JSON.stringify(desc);
	assert.doesNotMatch(serialized, /apiKey/, 'node description must not reference apiKey');
	assert.doesNotMatch(serialized, /X-API-KEY/i, 'node must not hardcode the auth header');
});

test('credential injects X-API-KEY and tests against an authenticated endpoint', async () => {
	const cred = new KrovaApi();
	assert.equal(cred.name, 'krovaApi');

	const apiKeyField = cred.properties.find((p) => p.name === 'apiKey');
	assert.ok(apiKeyField, 'apiKey field exists');
	assert.equal(apiKeyField.typeOptions.password, true);

	const baseUrlField = cred.properties.find((p) => p.name === 'baseUrl');
	assert.equal(baseUrlField.default, 'https://krova.cloud/api/v1');

	// authenticate injects the X-API-KEY header (a function, so it can refuse a cleartext base URL first)
	const authed = await cred.authenticate(
		{ apiKey: 'kro_x', baseUrl: 'https://krova.cloud/api/v1' },
		{ url: '/space', headers: {} },
	);
	assert.equal(authed.headers['X-API-KEY'], 'kro_x');

	// The credential test MUST hit an authenticated endpoint so an invalid key
	// fails. /space requires X-API-KEY; the catalog endpoints are public and
	// would pass for any key.
	assert.equal(cred.test.request.url, '/space');
	assert.equal(cred.test.request.method, 'GET');
});
