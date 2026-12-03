import { fail } from '@sveltejs/kit';
import {
	DISCOVER_VIEWS,
	discoveredPlaylists,
	discoverStatus,
	dismiss,
	follow,
	unfollow,
	type DiscoverView
} from '$lib/server/discover/list.ts';
import { pageParam, paged } from '$lib/server/entities/shared.ts';
import { getWorkerUtils } from '$lib/server/queue/runner.ts';
import { canWritePlaylists, readAuthState } from '$lib/server/spotify/auth.ts';
import { SpotifyForbidden, SpotifyRateLimited } from '$lib/server/spotify/errors.ts';
import type { Actions, PageServerLoad } from './$types';

const PAGE_SIZE = 30;

export const load: PageServerLoad = async ({ url }) => {
	const page = pageParam(url);
	const raw = url.searchParams.get('view');
	const view: DiscoverView = DISCOVER_VIEWS.includes(raw as DiscoverView) ? (raw as DiscoverView) : 'ranked';
	const includeNearCopies = url.searchParams.get('near') === '1';

	const [rows, status, auth] = await Promise.all([
		discoveredPlaylists({ view, includeNearCopies, limit: PAGE_SIZE, offset: (page - 1) * PAGE_SIZE }),
		discoverStatus(),
		readAuthState()
	]);

	return {
		...paged(rows, page, PAGE_SIZE),
		view,
		includeNearCopies,
		status,
		canWrite: canWritePlaylists(auth?.scope) && !auth?.needsReauth
	};
};

function playlistId(form: FormData): string | null {
	const id = String(form.get('id') ?? '');
	return /^[A-Za-z0-9]{22}$/.test(id) ? id : null;
}

/** A Spotify call from a button, with its failures as a sentence instead of a 500. */
async function spotify(action: () => Promise<void>) {
	try {
		await action();
		return null;
	} catch (err) {
		if (err instanceof SpotifyRateLimited) {
			return fail(429, { error: `Spotify asked to slow down; try again after ${err.until.toLocaleTimeString('sv-SE')}.` });
		}
		if (err instanceof SpotifyForbidden) {
			return fail(403, { error: 'Spotify refused: this authorization cannot modify playlists. Re-authorize and try again.' });
		}
		throw err;
	}
}

export const actions: Actions = {
	follow: async ({ request }) => {
		const id = playlistId(await request.formData());
		if (!id) return fail(400, { error: 'No such playlist.' });
		return (await spotify(() => follow(id))) ?? { done: 'followed' };
	},
	unfollow: async ({ request }) => {
		const id = playlistId(await request.formData());
		if (!id) return fail(400, { error: 'No such playlist.' });
		return (await spotify(() => unfollow(id))) ?? { done: 'unfollowed' };
	},
	dismiss: async ({ request }) => {
		const id = playlistId(await request.formData());
		if (!id) return fail(400, { error: 'No such playlist.' });
		await dismiss(id, true);
	},
	restore: async ({ request }) => {
		const id = playlistId(await request.formData());
		if (!id) return fail(400, { error: 'No such playlist.' });
		await dismiss(id, false);
	},
	refresh: async () => {
		const utils = await getWorkerUtils();
		await utils.addJob('discover:run', {}, { jobKey: 'discover-run', jobKeyMode: 'replace' });
		return { done: 'queued' };
	}
};
