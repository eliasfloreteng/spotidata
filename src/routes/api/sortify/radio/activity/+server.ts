import { getWorkerUtils } from '$lib/server/queue/runner.ts';
import { forgetActivity, registerActivity } from '$lib/server/sortify/activity.ts';
import { apiError, body, handle } from '$lib/server/sortify/http.ts';
import type { RequestHandler } from './$types';

/**
 * POST {token, environment} — the push token of the phone's Live Activity for
 * the radio. Spotidata watches what Spotify plays from then on and pushes each
 * new song (with its best pick) to it, until the radio stops.
 *
 * DELETE — the activity ended on the phone: stop watching.
 */
export const POST: RequestHandler = ({ url, request }) =>
	handle(url, async () => {
		const input = await body<{ token?: unknown; environment?: unknown }>(request);
		if (typeof input.token !== 'string' || !/^[0-9a-f]{32,}$/i.test(input.token)) {
			return apiError(400, 'invalid', 'Send the activity push token as hex.');
		}
		const environment = input.environment === 'production' ? 'production' : 'development';
		await registerActivity(input.token, environment);
		const utils = await getWorkerUtils();
		await utils.addJob('sortify:radio-watch', {}, { jobKey: 'sortify:radio-watch', jobKeyMode: 'replace' });
		return new Response(null, { status: 204 });
	});

export const DELETE: RequestHandler = ({ url }) =>
	handle(url, async () => {
		await forgetActivity();
		return new Response(null, { status: 204 });
	});
