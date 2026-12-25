import { sql } from 'drizzle-orm';
import { query } from '../db/index.ts';

/**
 * Tables that no query of the overview reads, not even through a view or a
 * function, and that move often or for reasons of their own: the rate limiter
 * and its call counts on every Spotify request, the sync tables on every step
 * of a run, Sortify's on every card, the song radios through a backfill that
 * asks Spotify for one every few seconds, the automations' every hour,
 * Discover's after a sync. Counting them would recompute the overview for
 * nothing.
 *
 * An overview query that starts to read one has to take it off this list, or
 * the page shows old numbers for up to an hour.
 */
const UNREAD = [
	'api_call_stats',
	'rate_limiter',
	'auth_states',
	'auth_tokens',
	'ingest_raw',
	'settings',
	'sync_runs',
	'sync_phases',
	'sync_events',
	'song_radios',
	'song_radio_tracks',
	'playlist_automations',
	'automation_sources',
	'automation_added_tracks',
	'discovered_playlists',
	'discovered_playlist_tracks',
	'discover_fresh_tracks',
	'discover_fresh_offers',
	'discover_fresh_batches',
	'spotify_users',
	'followed_artists',
	'saved_albums',
	'artist_genres',
	'album_groups',
	'play_imports'
];

/**
 * A key that moves whenever data the overview shows is written, however it is
 * written: a sync, the history poll, an import, an automation or the engine
 * keeping a playlist all land somewhere here, and no write path has to
 * remember to announce itself.
 *
 * It is Postgres's own count of rows inserted, updated and deleted across the
 * tables of `public`, and in the engine's `files`, which the overview counts to
 * say how much of the library is downloaded. Every table of `public` counts
 * unless it is named as unread, so one added later is covered by default:
 * forgetting it costs a recompute, never a stale page. The counters reach the
 * statistics a moment after the commit (at most ~10s, when the writing
 * connection goes idle), never before it, so a page computed against data that
 * has since changed is always recomputed once the count catches up.
 */
export async function dataVersion(): Promise<string> {
	const rows = await query<{ v: string }>(sql`
		select coalesce(sum(n_tup_ins + n_tup_upd + n_tup_del), 0)::text as v
		  from pg_stat_user_tables
		 where (schemaname = 'public'
		        and relname <> all (${`{${UNREAD.join(',')}}`}::text[])
		        and relname not like 'sortify\_%')
		    or (schemaname = 'deckhand' and relname = 'files')
	`);
	return rows[0]?.v ?? '0';
}
