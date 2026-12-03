import type { AddJobsJobSpec, JobHelpers, Task } from 'graphile-worker';
import { readPlaylist, searchCandidates } from '../../discover/discover.ts';
import { scoreAll } from '../../discover/score.ts';
import { SpotifyAuthExpired, SpotifyRateLimited } from '../../spotify/errors.ts';
import { PRIORITY_DISCOVER, SPOTIFY_FLAG } from '../constants.ts';

/**
 * Discovering playlists like the library (`discover/`).
 *
 * `discover:run` (weekly, and the page's Refresh button) searches and queues a
 * `discover:playlist` for every playlist whose tracks it has not read at its
 * current snapshot. Those run one at a time in a queue of their own, behind
 * the sync and the song radios, each a page or few of the playlist's items.
 * `discover:score` rescores all of them after a sync, since the library they
 * are scored against just changed.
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
		const outcome = await searchCandidates((msg) => helpers.logger.info(msg));
		// The boolean is addJobs' preserve_run_at: a read already queued keeps its place.
		for (let i = 0; i < outcome.due.length; i += 500) {
			const specs: AddJobsJobSpec[] = outcome.due.slice(i, i + 500).map(({ id, snapshotId }) => ({
				identifier: 'discover:playlist',
				payload: { id, snapshotId },
				...readOptions(id)
			}));
			await helpers.addJobs(specs, true);
		}
		await scoreAll();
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

export const discoverPlaylist: Task = async (payload, helpers) => {
	const { id, snapshotId } = payload as { id: string; snapshotId: string };
	try {
		await readPlaylist(id, snapshotId);
	} catch (err) {
		if (err instanceof SpotifyRateLimited) {
			return later(helpers, 'discover:playlist', { id, snapshotId }, err.until, readOptions(id));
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
};
