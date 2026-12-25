import type { Task, TaskList } from 'graphile-worker';
import { sql } from 'drizzle-orm';
import { db } from '../../db/index.ts';
import { logEvent } from '../phases.ts';
import {
	syncProfile,
	seedLiked,
	likedPage,
	seedPlaylists,
	playlistItems
} from './sync-library.ts';
import {
	seedAlbums,
	albumsBatch,
	albumTracks,
	seedArtists,
	artistsBatch,
	seedHydrate,
	tracksHydrate
} from './sync-catalog.ts';
import {
	syncStart,
	phaseComplete,
	canonicalize,
	derive,
	canonicalizeFinal,
	finalize,
	rateRecover,
	watchdog,
	pruneEvents,
	cancelRun
} from './sync-control.ts';
import {
	importHistory,
	pollRecent,
	syncRecentPlays,
	seedPlaysResolve,
	playsResolveBatch
} from './history.ts';
import { ondemandEntity } from './ondemand.ts';
import { discoverPlaylist, discoverRun, discoverScore } from './discover.ts';
import { runAllAutomations, runAutomationTask } from './automations.ts';
import { seedRadios, syncRadio } from './radios.ts';
import { sortifyRadioWatch, sortifyRemind } from './sortify.ts';

/**
 * Album-track overflow is seeded implicitly: `sync:albums-batch` enqueues a
 * job (and increments this phase's total) for each album whose track list
 * exceeded the 50 embedded in the album payload. By the time albums finish,
 * `total` already holds the right number — so this task only has to decide
 * whether there is anything to wait for.
 */
const seedAlbumTracks: Task = async (payload, helpers) => {
	const { runId } = payload as { runId: number };
	const jobKey = `sync:${runId}:done:album_tracks`;

	// A `phase:complete` from before the last albums batch may still be queued or
	// running. Taking its key away first means no later one is dropped as its
	// duplicate, which would leave nobody to carry the run on.
	await db.execute(sql`select 1 from graphile_worker.remove_job(${jobKey})`);

	const { rows } = await db.execute<{ total: number; done: number }>(sql`
		update sync_phases
		   set status = case when done >= total then 'completed' else 'running' end,
		       started_at = coalesce(started_at, now()),
		       finished_at = case when done >= total then now() end
		 where run_id = ${runId} and key = 'album_tracks'
		returning total, done
	`);
	const { total = 0, done = 0 } = rows[0] ?? {};
	if (total > 0) {
		await logEvent(runId, 'info', `Album track overflow: ${total} long albums`, null, 'album_tracks');
	}

	// The jobs are already queued; if there are none, or they all finished before
	// this ran, close the phase out here rather than waiting for an increment
	// that never comes.
	if (done >= total) {
		await helpers.addJob('phase:complete', { runId, phaseKey: 'album_tracks' }, {
			jobKey,
			jobKeyMode: 'unsafe_dedupe'
		});
	}
};

export const taskList: TaskList = {
	// Orchestration
	'sync:start': syncStart,
	'phase:complete': phaseComplete,
	'sync:cancel': cancelRun,

	// Library
	'sync:profile': syncProfile,
	'sync:seed-liked': seedLiked,
	'sync:liked-page': likedPage,
	'sync:seed-playlists': seedPlaylists,
	'sync:playlist-items': playlistItems,

	// Catalog
	'sync:seed-albums': seedAlbums,
	'sync:albums-batch': albumsBatch,
	'sync:seed-album-tracks': seedAlbumTracks,
	'sync:album-tracks': albumTracks,
	'sync:seed-artists': seedArtists,
	'sync:artists-batch': artistsBatch,
	'sync:seed-hydrate': seedHydrate,
	'sync:tracks-hydrate': tracksHydrate,

	// Listening history
	'sync:recent-plays': syncRecentPlays,
	'sync:seed-plays-resolve': seedPlaysResolve,
	'sync:plays-resolve-batch': playsResolveBatch,
	'history:import': importHistory,
	'history:poll-recent': pollRecent,

	// Derived
	'sync:canonicalize': canonicalize,
	'sync:derive': derive,
	'sync:canonicalize-final': canonicalizeFinal,
	'sync:finalize': finalize,

	// On-demand page fetches; run at priority -1000 so they preempt a sync.
	'ondemand:entity': ondemandEntity,

	// Automations: append what the source playlists gained to a normal playlist.
	'automation:run': runAutomationTask,
	'automation:run-all': runAllAutomations,

	// Song radios, for the DJ tab: one per library recording, refreshed monthly.
	'radio:seed': seedRadios,
	'radio:sync': syncRadio,

	// Sortify's weekly reminder of newly liked songs to sort.
	'sortify:remind': sortifyRemind,
	// The radio's Live Activity, kept current while the phone holds one.
	'sortify:radio-watch': sortifyRadioWatch,

	// Other people's playlists that share a lot with the library (`discover/`).
	'discover:run': discoverRun,
	'discover:playlist': discoverPlaylist,
	'discover:score': discoverScore,

	// Maintenance
	'maintenance:rate-recover': rateRecover,
	'maintenance:watchdog': watchdog,
	'maintenance:prune-events': pruneEvents
};
