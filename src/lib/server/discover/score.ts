import { sql, type SQL } from 'drizzle-orm';
import { db } from '../db/index.ts';
import { anyOf } from '../db/arrays.ts';
import { loadSettings } from '../settings.ts';

/**
 * How much a discovered playlist is like the library, and how much it would
 * add to it.
 *
 * Each track is a recording: by its Spotify id when the archive has seen that
 * release, otherwise by its ISRC (the canonical id is `isrc:<ISRC>`), and a
 * recording the archive has never seen counts as itself. Against
 * `library_canonical` (liked songs and own playlists):
 *
 * - `matched`: distinct recordings in the playlist;
 * - `overlap`: those already in the library;
 * - `fresh`: the rest, what following it would bring.
 *
 * The score balances the two. The share in the library is shrunk toward a
 * low prior (`PRIOR` hits over `PRIOR_WEIGHT` phantom tracks), so a 20-track
 * playlist with 15 hits doesn't outrank a 200-track one with 120. It is then
 * multiplied by the log of the fresh tracks, capped, so a playlist that is a
 * near-copy of the library scores low however close it is, and a
 * thousand-track dump doesn't win on bulk alone.
 */

const PRIOR_WEIGHT = 20;
const PRIOR = 0.05;
const FRESH_CAP = 150;

/** The recording key of a `discovered_playlist_tracks` row aliased `dpt`. */
export const RECORDING = sql.raw(
	`coalesce(st.canonical_track_id, ct.id, 'isrc:' || dpt.isrc, 'track:' || dpt.track_id)`
);

/** Joins that resolve `RECORDING` for `dpt`. */
export const RECORDING_JOINS = sql.raw(`
	left join spotify_tracks st   on st.id = dpt.track_id
	left join canonical_tracks ct on ct.id = 'isrc:' || dpt.isrc
`);

/** The score of a playlist from its counts (SQL expressions), as described above. */
export const scoreOf = (overlap: SQL, matched: SQL, fresh: SQL) =>
	sql`((${overlap}) + ${PRIOR * PRIOR_WEIGHT})::float8 / ((${matched}) + ${PRIOR_WEIGHT})
	    * ln(1 + least(${fresh}, ${FRESH_CAP}))`;

/**
 * Also stores the overlap split by the year each recording was first added
 * to the library, in the user's time zone (`overlap_years`). A recording has
 * one such year, so the overlap with the songs of any span of years is a sum
 * over it, which is what lets the page match against "my songs since 2024"
 * without resolving every track again (`list.ts`).
 *
 * The recordings are counted per playlist and year first and the totals summed
 * from those, so they are read once: looking a playlist's years up per playlist
 * reads every playlist's recordings again for each one.
 */
async function rescore(where: SQL): Promise<void> {
	const { 'ui.timezone': timezone } = await loadSettings();
	await db.execute(sql`
		with recs as (
		  select distinct dpt.playlist_id, ${RECORDING} as rec
		    from discovered_playlist_tracks dpt
		    ${RECORDING_JOINS}
		   where ${where}
		), by_year as (
		  select r.playlist_id,
		         lc.canonical_track_id is not null as owned,
		         extract(year from lc.first_added_at at time zone ${timezone})::int as year,
		         count(*) as n
		    from recs r
		    left join library_canonical lc on lc.canonical_track_id = r.rec
		   group by 1, 2, 3
		), counts as (
		  select playlist_id,
		         sum(n)::int as matched,
		         coalesce(sum(n) filter (where owned), 0)::int as overlap,
		         coalesce(
		           jsonb_object_agg(year, n) filter (where owned and year is not null),
		           '{}'::jsonb) as years
		    from by_year
		   group by playlist_id
		)
		update discovered_playlists d
		   set matched = c.matched,
		       overlap = c.overlap,
		       fresh = c.matched - c.overlap,
		       overlap_years = c.years,
		       score = ${scoreOf(sql`c.overlap`, sql`c.matched`, sql`c.matched - c.overlap`)},
		       scored_at = now()
		  from counts c
		 where d.id = c.playlist_id
	`);
}

/** Scores the given playlists from their stored tracks. */
export async function scorePlaylists(ids: string[]): Promise<void> {
	if (ids.length === 0) return;
	await rescore(sql`dpt.playlist_id = ${anyOf(ids)}`);
}

/** Rescores every playlist, after the library changed (a finished sync, a run). */
export async function scoreAll(): Promise<void> {
	await rescore(sql`true`);
}
