import assert from 'node:assert/strict';
import { test } from 'node:test';

const { Krova } = await import('../dist/nodes/Krova/Krova.node.js');
const { domainAddPostReceive } = await import('../dist/nodes/Krova/domain-add.js');

const node = { id: '1', name: 'Krova', type: 'n8n-nodes-krova.krova', typeVersion: 2, position: [0, 0], parameters: {} };
const run = (statusCode, body) =>
	domainAddPostReceive.call({ getNode: () => node }, [{ json: body }], { statusCode, body, headers: {} });

test('domain create runs the handler, with error statuses passed to it', () => {
	const create = new Krova().description.properties
		.find((p) => p.name === 'operation' && p.displayOptions.show.resource.includes('domain'))
		.options.find((o) => o.value === 'create');
	assert.equal(create.routing.request.ignoreHttpStatusErrors, true);
	assert.deepEqual(create.routing.output.postReceive, [domainAddPostReceive]);
});

test('a 201 passes through', async () => {
	assert.deepEqual(await run(201, { domain: { id: 'd' } }), [{ json: { domain: { id: 'd' } } }]);
});

test('an ownership refusal names the TXT record to publish', async () => {
	await assert.rejects(
		run(409, {
			error: 'example.com is already claimed by another workspace.',
			errorMeta: { needsOwnershipRecord: true, recordHost: '_krova-verify.example.com', recordValue: 'abc123' },
		}),
		(e) => {
			assert.equal(e.message, 'example.com is already claimed by another workspace.');
			assert.match(e.description, /_krova-verify\.example\.com with the value abc123/);
			assert.equal(e.httpCode, '409');
			return true;
		},
	);
});

test('any other refusal still fails the node with the API message', async () => {
	await assert.rejects(run(400, { error: 'Invalid domain' }), (e) => {
		assert.equal(e.httpCode, '400');
		assert.equal(e.description, 'Invalid domain');
		return true;
	});
});
