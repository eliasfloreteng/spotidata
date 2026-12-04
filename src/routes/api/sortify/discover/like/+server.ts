import { likeSongs } from '$lib/server/discover/fresh.ts';
import { apiError, body, handle, json, strings } from '$lib/server/sortify/http.ts';
import type { RequestHandler } from './$types';

/**
 * POST {tracks: [id]} — saves songs of the `discover` feed to Liked Songs and
 * keeps them out of the feed from then on. Answers {tracks}: the ones saved
 * (songs that were never offered are ignored).
 */
export const POST: RequestHandler = ({ url, request }) =>
	handle(url, async () => {
		const tracks = strings((await body<{ tracks?: unknown }>(request)).tracks);
		if (tracks.length === 0) return apiError(400, 'invalid', 'Name the tracks.');
		return json({ tracks: await likeSongs(tracks) });
	});
