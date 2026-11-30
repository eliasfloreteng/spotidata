import { apiError, body, handle } from '$lib/server/sortify/http.ts';
import { registerDevice } from '$lib/server/sortify/inbox.ts';
import type { RequestHandler } from './$types';

/**
 * POST {token, environment: development|production} — this phone wants the
 * weekly reminder. `token` is its APNs device token in hex; `environment`
 * which APNs it belongs to (an Xcode build's is development).
 */
export const POST: RequestHandler = ({ url, request }) =>
	handle(url, async () => {
		const input = await body<{ token?: unknown; environment?: unknown }>(request);
		const token = typeof input.token === 'string' ? input.token.toLowerCase().replace(/[^0-9a-f]/g, '') : '';
		if (token.length < 64) return apiError(400, 'invalid', 'token is an APNs device token in hex.');
		const environment = input.environment === 'production' ? 'production' : 'development';
		await registerDevice(token, environment);
		return new Response(null, { status: 204 });
	});
