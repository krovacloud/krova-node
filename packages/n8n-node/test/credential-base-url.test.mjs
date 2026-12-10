import assert from 'node:assert/strict';
import { test } from 'node:test';

import { KrovaApi } from '../dist/credentials/KrovaApi.credentials.js';
import { assertSafeBaseUrl } from '../dist/credentials/base-url.js';

// The API key goes out with every request, so the credential holds its Base URL to the same rule as the
// SDK, the CLI and the MCP server: https, or http only to a loopback host, unless the credential says
// otherwise. This package does not use @krovacloud/sdk, so the rule is repeated in credentials/base-url.ts.

test('https and http to a loopback host pass', () => {
	for (const url of [
		'https://krova.cloud/api/v1',
		'http://localhost:3007/api/v1',
		'http://127.0.0.1:8080/api/v1',
		'http://127.1.2.3/api/v1',
		'http://[::1]:3000/api/v1',
	]) {
		assert.doesNotThrow(() => assertSafeBaseUrl(url), url);
	}
});

test('http to another host is refused, naming only the scheme and host and how to allow it', () => {
	assert.throws(
		() => assertSafeBaseUrl('http://admin:hunter2@krova.internal/api/v1'),
		(err) => {
			assert.match(err.message, /http:\/\/krova\.internal/);
			assert.match(err.message, /Allow Insecure Base URL/);
			assert.doesNotMatch(err.message, /hunter2|admin/);
			return true;
		},
	);
});

test('a value with no scheme, another scheme or no host is refused even with the allow switch', () => {
	for (const url of ['krova.cloud', 'not a url', 'ftp://krova.cloud/api/v1']) {
		assert.throws(() => assertSafeBaseUrl(url, true), /base URL/i, url);
	}
});

test('the allow switch permits http to another host', () => {
	assert.doesNotThrow(() => assertSafeBaseUrl('http://krova.internal/api/v1', true));
});

test('the credential has an Allow Insecure Base URL field, off by default', () => {
	const field = new KrovaApi().properties.find((p) => p.name === 'allowInsecureBaseUrl');
	assert.ok(field, 'the field exists');
	assert.equal(field.type, 'boolean');
	assert.equal(field.default, false);
	assert.equal(field.displayName, 'Allow Insecure Base URL');
});

test('authenticate adds X-API-KEY and keeps the other headers', async () => {
	const cred = new KrovaApi();
	assert.equal(typeof cred.authenticate, 'function');
	const out = await cred.authenticate(
		{ apiKey: 'kro_x', baseUrl: 'https://krova.cloud/api/v1' },
		{ url: '/space', headers: { Accept: 'application/json' } },
	);
	assert.equal(out.headers['X-API-KEY'], 'kro_x');
	assert.equal(out.headers.Accept, 'application/json');
	assert.equal(out.url, '/space');
});

test('authenticate refuses a cleartext base URL before the key is added to a request', async () => {
	const cred = new KrovaApi();
	const request = { url: '/space', headers: {} };
	await assert.rejects(
		cred.authenticate({ apiKey: 'kro_x', baseUrl: 'http://krova.internal/api/v1' }, request),
		/refusing http:\/\/krova\.internal/,
	);
	assert.equal(request.headers['X-API-KEY'], undefined);
});

test('authenticate lets a cleartext base URL through when the credential allows it, and a loopback one always', async () => {
	const cred = new KrovaApi();
	const allowed = await cred.authenticate(
		{ apiKey: 'kro_x', baseUrl: 'http://krova.internal/api/v1', allowInsecureBaseUrl: true },
		{ url: '/space' },
	);
	assert.equal(allowed.headers['X-API-KEY'], 'kro_x');
	const loopback = await cred.authenticate(
		{ apiKey: 'kro_x', baseUrl: 'http://127.0.0.1:3007/api/v1' },
		{ url: '/space' },
	);
	assert.equal(loopback.headers['X-API-KEY'], 'kro_x');
});

test('a missing API key sends an empty header, never the text "undefined"', async () => {
	const cred = new KrovaApi();
	for (const apiKey of [undefined, null]) {
		const out = await cred.authenticate({ apiKey, baseUrl: 'https://krova.cloud/api/v1' }, { url: '/space' });
		assert.equal(out.headers['X-API-KEY'], '', String(apiKey));
	}
	const real = await cred.authenticate({ apiKey: 'kro_real', baseUrl: 'https://krova.cloud/api/v1' }, { url: '/space' });
	assert.equal(real.headers['X-API-KEY'], 'kro_real');
});

test('a blank base URL is not checked here, and a credential saved before the switch existed is checked', async () => {
	const cred = new KrovaApi();
	const blank = await cred.authenticate({ apiKey: 'kro_x', baseUrl: '  ' }, { url: '/space' });
	assert.equal(blank.headers['X-API-KEY'], 'kro_x');
	// No allowInsecureBaseUrl key at all: the same as off.
	await assert.rejects(cred.authenticate({ apiKey: 'kro_x', baseUrl: 'http://10.0.0.5/api/v1' }, { url: '/space' }), /refusing/);
});
