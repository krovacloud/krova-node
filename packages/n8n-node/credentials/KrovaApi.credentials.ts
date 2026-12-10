import type {
	IAuthenticate,
	ICredentialTestRequest,
	ICredentialType,
	INodeProperties,
} from 'n8n-workflow';

import { assertSafeBaseUrl } from './base-url';

export class KrovaApi implements ICredentialType {
	name = 'krovaApi';

	displayName = 'Krova Cloud API';

	documentationUrl = 'https://krova.cloud';

	properties: INodeProperties[] = [
		{
			displayName: 'API Key',
			name: 'apiKey',
			type: 'string',
			typeOptions: { password: true },
			default: '',
			required: true,
			description:
				'Your Krova Cloud API key. Keys are scoped per Space and sent in the X-API-KEY header.',
		},
		{
			displayName: 'Base URL',
			name: 'baseUrl',
			type: 'string',
			default: 'https://krova.cloud/api/v1',
			description:
				'The Krova Cloud API base URL. Override only for self-hosted or test endpoints. It must be https, or http only to localhost, 127.0.0.1 or ::1, because the API key is sent with every request.',
		},
		{
			displayName: 'Allow Insecure Base URL',
			name: 'allowInsecureBaseUrl',
			type: 'boolean',
			default: false,
			description:
				'Accept an http:// Base URL to a host other than localhost, such as a test server on a private network. The API key then travels unencrypted, so switch this on only where nobody can read the traffic.',
		},
	];

	// A function rather than the generic header block, so a cleartext Base URL is refused before the
	// key is put on a request (the credential test goes through it too).
	authenticate: IAuthenticate = async (credentials, requestOptions) => {
		const baseUrl = typeof credentials.baseUrl === 'string' ? credentials.baseUrl : '';
		if (baseUrl.trim() !== '') assertSafeBaseUrl(baseUrl, credentials.allowInsecureBaseUrl === true);
		requestOptions.headers = { ...requestOptions.headers, 'X-API-KEY': String(credentials.apiKey ?? '') };
		return requestOptions;
	};

	// Validate against an AUTHENTICATED endpoint. `/space` resolves the Space the
	// key is scoped to and requires a valid X-API-KEY, so a missing/invalid/
	// revoked key fails the test. (The catalog endpoints — /regions, /images,
	// /pricing — are public and would report success for any key, even an empty
	// one.)
	test: ICredentialTestRequest = {
		request: {
			baseURL: '={{ $credentials.baseUrl }}',
			url: '/space',
			method: 'GET',
		},
	};
}
