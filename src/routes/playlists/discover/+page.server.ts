import { fail } from '@sveltejs/kit';
import {
	DISCOVER_SORTS,
	DISCOVER_SOURCES,
	DISCOVER_VIEWS,
	discoveredPlaylists,
	discoverStatus,
	dismiss,
	follow,
	libraryYears,
	unfollow
} from '$lib/server/discover/list.ts';
import { loadSettings } from '$lib/server/settings.ts';
import { pageParam, paged } from '$lib/server/entities/shared.ts';
import { getWorkerUtils } from '$lib/server/queue/runner.ts';
import { canWritePlaylists, readAuthState } from '$lib/server/spotify/auth.ts';
import { SpotifyForbidden, SpotifyNotFound, SpotifyRateLimited } from '$lib/server/spotify/errors.ts';
import type { Actions, PageServerLoad } from './$types';

const PAGE_SIZE = 30;

/** One of `options`, or the first. */
function pick<T extends string>(url: URL, key: string, options: readonly T[]): T {
	const raw = url.searchParams.get(key);
	return options.includes(raw as T) ? (raw as T) : options[0]!;
}

function year(url: URL, key: string): number | null {
	const n = Number.parseInt(url.searchParams.get(key) ?? '', 10);
	return Number.isFinite(n) && n > 1900 && n < 3000 ? n : null;
}

export const load: PageServerLoad = async ({ url }) => {
	const page = pageParam(url);
	const view = pick(url, 'view', DISCOVER_VIEWS);
	const source = pick(url, 'source', DISCOVER_SOURCES);
	const sort = pick(url, 'sort', DISCOVER_SORTS);
	const includeNearCopies = url.searchParams.get('near') === '1';
	let fromYear = year(url, 'from');
	let toYear = year(url, 'to');
	if (fromYear !== null && toYear !== null && fromYear > toYear) [fromYear, toYear] = [toYear, fromYear];
	const { 'ui.timezone': timezone } = await loadSettings();

	const [rows, status, auth, years] = await Promise.all([
		discoveredPlaylists({
			view,
			source,
			sort,
			includeNearCopies,
			fromYear,
			toYear,
			timezone,
			limit: PAGE_SIZE,
			offset: (page - 1) * PAGE_SIZE
		}),
		discoverStatus(),
		readAuthState(),
		libraryYears(timezone)
	]);

	return {
		...paged(rows, page, PAGE_SIZE),
		view,
		source,
		sort,
		fromYear,
		toYear,
		years,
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
		// Spotify hides its own playlists from apps, following included.
		if (err instanceof SpotifyNotFound) {
			return fail(404, { error: 'Spotify won’t let this app follow that playlist; open it in Spotify and follow it there.' });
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
