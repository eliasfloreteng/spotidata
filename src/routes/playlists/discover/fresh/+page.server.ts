import { fail } from '@sveltejs/kit';
import {
	BATCH_SIZE,
	freshBatches,
	freshBatchSongs,
	freshNextUp,
	freshStatus,
	sendBatch,
	skipSongs,
	TOP_PLAYLISTS
} from '$lib/server/discover/fresh.ts';
import { getWorkerUtils } from '$lib/server/queue/runner.ts';
import { canWritePlaylists, readAuthState } from '$lib/server/spotify/auth.ts';
import { PlaylistScopeError, SpotifyForbidden, SpotifyRateLimited } from '$lib/server/spotify/errors.ts';
import type { Actions, PageServerLoad } from './$types';

/** How much of next week's ranking the page previews. */
const NEXT_UP = 15;

const WEEK = /^\d{4}-\d{2}-\d{2}$/;

export const load: PageServerLoad = async ({ url }) => {
	const [batches, status, nextUp, auth] = await Promise.all([
		freshBatches(),
		freshStatus(),
		freshNextUp(NEXT_UP),
		readAuthState()
	]);
	const asked = url.searchParams.get('week');
	const batch = batches.find((b) => b.week === asked) ?? batches[0] ?? null;
	const songs = batch ? await freshBatchSongs(batch.week) : [];
	return {
		batches,
		batch,
		songs,
		nextUp,
		status,
		topPlaylists: TOP_PLAYLISTS,
		batchSize: BATCH_SIZE,
		canWrite: canWritePlaylists(auth?.scope) && !auth?.needsReauth
	};
};

function trackId(form: FormData): string | null {
	const id = String(form.get('id') ?? '');
	return /^[A-Za-z0-9]{22}$/.test(id) ? id : null;
}

export const actions: Actions = {
	skip: async ({ request }) => {
		const id = trackId(await request.formData());
		if (!id) return fail(400, { error: 'No such song.' });
		await skipSongs([id], true);
	},
	unskip: async ({ request }) => {
		const id = trackId(await request.formData());
		if (!id) return fail(400, { error: 'No such song.' });
		await skipSongs([id], false);
	},
	send: async ({ request }) => {
		const week = String((await request.formData()).get('week') ?? '');
		if (!WEEK.test(week)) return fail(400, { error: 'No such batch.' });
		try {
			return { sent: await sendBatch(week) };
		} catch (err) {
			if (err instanceof PlaylistScopeError) return fail(403, { error: err.message });
			if (err instanceof SpotifyForbidden) {
				return fail(403, { error: 'Spotify refused: this authorization cannot modify playlists. Re-authorize and try again.' });
			}
			if (err instanceof SpotifyRateLimited) {
				return fail(429, { error: `Spotify asked to slow down; try again after ${err.until.toLocaleTimeString('sv-SE')}.` });
			}
			return fail(502, { error: err instanceof Error ? err.message : String(err) });
		}
	},
	/** Rescoring rebuilds the ranking and makes the week's batch if it is due. */
	rank: async () => {
		const utils = await getWorkerUtils();
		await utils.addJob('discover:score', {}, { jobKey: 'discover-score', jobKeyMode: 'replace' });
		return { done: 'queued' };
	}
};
