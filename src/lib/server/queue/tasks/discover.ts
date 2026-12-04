import type { AddJobsJobSpec, JobHelpers, Task } from 'graphile-worker';
import { findCandidates, readPlaylist } from '../../discover/discover.ts';
import { refreshFresh } from '../../discover/fresh.ts';
import { scoreAll } from '../../discover/score.ts';
import { SpotifyAuthExpired, SpotifyRateLimited } from '../../spotify/errors.ts';
import { WebPlayerError } from '../../spotify/web-player.ts';
import { PRIORITY_DISCOVER, SPOTIFY_FLAG } from '../constants.ts';

/**
 * Discovering playlists like the library (`discover/`).
 *
 * `discover:run` (weekly, and the page's Refresh button) searches, reads the
 * seed artists' pages, and queues a `discover:playlist` for every playlist due
 * a read (`findCandidates`). Those run one at a time in a queue of their own, behind
 * the sync and the song radios, each a page or few of the playlist's items.
 * `discover:score` rescores all of them after a sync, since the library they
 * are scored against just changed. Every scoring then rebuilds the fresh
 * tracks and freezes the week's batch if it is due (`discover/fresh.ts`).
 */

const QUEUE = 'discover';

const readOptions = (id: string) => ({
	jobKey: `discover:${id}`,
	queueName: QUEUE,
	priority: PRIORITY_DISCOVER,
	flags: [SPOTIFY_FLAG],
	maxAttempts: 3
});

async function later(helpers: JobHelpers, task: string, payload: object, until: Date, opts: object) {
	await helpers.addJob(task, payload, { ...opts, runAt: until, jobKeyMode: 'replace' });
}

export const discoverRun: Task = async (_payload, helpers) => {
	try {
		const outcome = await findCandidates((msg) => helpers.logger.info(msg));
		// The boolean is addJobs' preserve_run_at: a read already queued keeps its place.
		for (let i = 0; i < outcome.due.length; i += 500) {
			const specs: AddJobsJobSpec[] = outcome.due.slice(i, i + 500).map((id) => ({
				identifier: 'discover:playlist',
				payload: { id },
				...readOptions(id)
			}));
			await helpers.addJobs(specs, true);
		}
		await scoreAll();
		await refreshFresh();
		helpers.logger.info(`[discover] queued ${outcome.due.length} playlist(s) to read`);
	} catch (err) {
		if (err instanceof SpotifyRateLimited) {
			return later(helpers, 'discover:run', {}, err.until, {
				jobKey: 'discover-run',
				flags: [SPOTIFY_FLAG],
				priority: PRIORITY_DISCOVER
			});
		}
		if (err instanceof SpotifyAuthExpired) {
			helpers.logger.warn('[discover] the Spotify sign-in has expired');
			return;
		}
		throw err;
	}
};

/** How long to stay off the web player after it says 429 without a Retry-After. */
const WEB_PLAYER_BACKOFF_S = 120;

export const discoverPlaylist: Task = async (payload, helpers) => {
	const { id } = payload as { id: string };
	try {
		await readPlaylist(id);
	} catch (err) {
		if (err instanceof SpotifyRateLimited) {
			return later(helpers, 'discover:playlist', { id }, err.until, readOptions(id));
		}
		if (err instanceof WebPlayerError && err.status === 429) {
			const until = new Date(Date.now() + (err.retryAfterSeconds ?? WEB_PLAYER_BACKOFF_S) * 1000);
			return later(helpers, 'discover:playlist', { id }, until, readOptions(id));
		}
		if (err instanceof SpotifyAuthExpired) {
			helpers.logger.warn(`[discover] ${id}: the Spotify sign-in has expired`);
			return;
		}
		throw err;
	}
};

export const discoverScore: Task = async () => {
	await scoreAll();
	await refreshFresh();
};
