import { apiError, body, handle, json, strings } from '$lib/server/sortify/http.ts';
import { acceptPicks } from '$lib/server/sortify/inbox.ts';
import type { RequestHandler } from './$types';

/**
 * POST {digest: id} or {songs: [song]} — adds each song (a reminder's, or the
 * ones named) to the playlists that would be ticked for it, without turning
 * down the rest, and marks those songs reviewed. What the notification's
 * "Accept picks" does. Answers like POST /sort/apply.
 */
export const POST: RequestHandler = ({ url, request }) =>
	handle(url, async () => {
		const input = await body<{ digest?: unknown; songs?: unknown }>(request);
		const digest = typeof input.digest === 'string' && input.digest ? input.digest : undefined;
		const songs = strings(input.songs);
		if (!digest && songs.length === 0) return apiError(400, 'invalid', 'Name a reminder (digest) or songs.');
		return json(await acceptPicks({ digest, songs: digest ? undefined : songs }));
	});
