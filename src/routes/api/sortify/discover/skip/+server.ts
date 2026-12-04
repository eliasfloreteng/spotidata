import { skipSongs } from '$lib/server/discover/fresh.ts';
import { apiError, body, handle, json, strings } from '$lib/server/sortify/http.ts';
import type { RequestHandler } from './$types';

/**
 * POST {tracks: [id], skipped?: false} — turns songs of the `discover` feed
 * down, or takes that back: a skipped song is never sent to the batch's
 * playlist or offered again. Answers {tracks}.
 */
export const POST: RequestHandler = ({ url, request }) =>
	handle(url, async () => {
		const input = await body<{ tracks?: unknown; skipped?: unknown }>(request);
		const tracks = strings(input.tracks);
		if (tracks.length === 0) return apiError(400, 'invalid', 'Name the tracks.');
		await skipSongs(tracks, input.skipped !== false);
		return json({ tracks });
	});
