import { sql } from 'drizzle-orm';
import { anyOf } from '../db/arrays.ts';
import { db, query } from '../db/index.ts';
import { iso, thumb } from '../entities/shared.ts';
import { getMe } from '../ingest/upsert-users.ts';
import { loadSettings } from '../settings.ts';
import { canWritePlaylists, readAuthState } from '../spotify/auth.ts';
import { storeRaw } from '../ingest/raw.ts';
import { upsertFullTracks } from '../ingest/upsert-tracks.ts';
import {
	addPlaylistItems,
	BATCH,
	chunk,
	createPlaylist,
	getPlaylist,
	getPlaylistItemIds,
	getTracks,
	PAGE,
	PLAYLIST_ITEMS_PER_REQUEST,
	saveTracks
} from '../spotify/endpoints.ts';
import { PlaylistScopeError } from '../spotify/errors.ts';
import { spotifyLink } from '../../utils/spotify-uri.ts';
import { MIN_FRESH, PER_OWNER } from './list.ts';
import { RECORDING, RECORDING_JOINS, scoreOf } from './score.ts';

/**
 * Fresh tracks: the songs the best-matching discovered playlists agree on that
 * the library doesn't have yet, offered fifty a week.
 *
 * The playlists are ranked as on the page, but against the library songs of
 * the last 24 months only: matched against everything ever saved, the songs
 * several playlists agree on are the decade's hits the library skipped on
 * purpose. A song's weight is the sum of the scores of the top playlists that
 * carry it, so one that five good playlists share beats one that a single
 * playlist has.
 *
 * Three tables. `discover_fresh_tracks` is that ranking, rebuilt after every
 * scoring. The first scoring of a week freezes its top fifty songs that were
 * never offered before into `discover_fresh_offers`, as that week's batch
 * (`discover_fresh_batches`), so the list holds still for the week while the
 * ranking moves under it. Writing to Spotify only happens from the page's
 * button, which appends the batch to one standing playlist.
 */

/** How many of the top playlists the songs are gathered from. */
export const TOP_PLAYLISTS = 25;
/** Songs in a week's batch. */
export const BATCH_SIZE = 50;
/** The library songs the playlists are matched against: those first added within this window. */
export const WINDOW = '24 months';

const PLAYLIST_NAME = 'Discover · Fresh';
const PLAYLIST_DESCRIPTION =
	'New songs from the playlists most like what you have saved lately · filled by Spotidata';

/**
 * Rebuilds the ranking from the stored playlist tracks and scores. Runs after
 * every scoring (`discover:score`, `discover:run`), so the window moves on
 * with each sync.
 */
export async function rebuildFresh(): Promise<void> {
	const score = scoreOf(sql`s.overlap`, sql`s.matched`, sql`s.fresh`);
	await db.transaction(async (tx) => {
		await tx.execute(sql`delete from discover_fresh_tracks`);
		await tx.execute(sql`
			with eligible as (
			  -- The page's ranked list: neither dismissed nor followed, not a near-copy, not already synced.
			  select d.id, d.owner_id
			    from discovered_playlists d
			   where d.matched is not null and d.dismissed_at is null and d.followed_at is null
			     and d.fresh >= ${MIN_FRESH}
			     and not exists (select 1 from playlists p where p.id = d.id and p.removed_at is null)
			), recs as (
			  select distinct dpt.playlist_id, ${RECORDING} as rec
			    from discovered_playlist_tracks dpt
			    join eligible e on e.id = dpt.playlist_id
			    ${RECORDING_JOINS}
			), s as (
			  select r.playlist_id,
			         count(*)::int as matched,
			         (count(*) filter (where lc.canonical_track_id is null))::int as fresh,
			         (count(*) filter (where lc.first_added_at >= now() - ${WINDOW}::interval))::int as overlap
			    from recs r
			    left join library_canonical lc on lc.canonical_track_id = r.rec
			   group by r.playlist_id
			), ranked as (
			  select s.playlist_id, ${score} as score,
			         row_number() over (partition by e.owner_id order by ${score} desc, s.playlist_id) as nth,
			         e.owner_id
			    from s join eligible e on e.id = s.playlist_id
			   where s.overlap > 0
			), top as (
			  -- Spotify's own are one owner with hundreds of distinct lists: no cap for it.
			  select playlist_id, score from ranked
			   where owner_id = 'spotify' or nth <= ${PER_OWNER}
			   order by score desc, playlist_id
			   limit ${TOP_PLAYLISTS}
			), tracks as (
			  select t.playlist_id, t.score, dpt.position, dpt.track_id, dpt.isrc, dpt.title,
			         dpt.artist_ids, dpt.artist_names, ${RECORDING} as rec
			    from top t
			    join discovered_playlist_tracks dpt on dpt.playlist_id = t.playlist_id
			    ${RECORDING_JOINS}
			), fresh as (
			  -- One row per song and playlist: a playlist that has a song twice carries it once.
			  select distinct on (rec, playlist_id) *
			    from tracks t
			   where not exists (select 1 from library_canonical lc where lc.canonical_track_id = t.rec)
			   order by rec, playlist_id, position
			), agg as (
			  select rec,
			         count(*)::int as carriers,
			         sum(score) as weight,
			         array_agg(playlist_id order by score desc, playlist_id) as playlist_ids,
			         min(position) as best_position
			    from fresh
			   group by rec
			), rep as (
			  -- The copy in the best-scoring playlist names the song.
			  select distinct on (rec) rec, track_id, isrc, title, artist_ids, artist_names
			    from fresh
			   order by rec, score desc, position
			)
			insert into discover_fresh_tracks
			       (rec, rank, track_id, isrc, title, artist_ids, artist_names, carriers, weight, playlist_ids)
			select a.rec,
			       row_number() over (order by a.weight desc, a.carriers desc, a.best_position, a.rec),
			       r.track_id, r.isrc, r.title, r.artist_ids, r.artist_names, a.carriers, a.weight, a.playlist_ids
			  from agg a join rep r using (rec)
		`);
	});
}

/** The first day of the current week, in the user's time zone, as `YYYY-MM-DD`. */
async function currentWeek(): Promise<string> {
	const { 'ui.timezone': timezone, 'ui.weekStart': weekStart } = await loadSettings();
	// date_trunc('week') starts on Monday; a Sunday week is the Monday week of tomorrow, less a day.
	const shift = weekStart === 'sunday' ? 1 : 0;
	const [row] = await query<{ week: string }>(sql`
		select (date_trunc('week', (now() at time zone ${timezone}) + make_interval(days => ${shift}::int))::date
		        - ${shift}::int)::text as week
	`);
	return row!.week;
}

/** Whether `discover_fresh_tracks f` was offered before, by its Spotify id or its ISRC. */
const OFFERED = sql`exists (
	select 1 from discover_fresh_offers o
	 where o.track_id = f.track_id or (f.isrc is not null and o.isrc = f.isrc)
)`;

/**
 * Freezes this week's batch, unless it exists already or there is nothing to
 * offer: the top songs of the ranking that were never offered before.
 * Returns the week if it made one.
 */
export async function ensureWeeklyBatch(): Promise<string | null> {
	const week = await currentWeek();
	// One statement: the foreign key is checked at its end, after both inserts.
	const rows = await query<{ week: string }>(sql`
		with picked as (
		  select f.* from discover_fresh_tracks f
		   where not ${OFFERED}
		   order by f.rank
		   limit ${BATCH_SIZE}
		), batch as (
		  insert into discover_fresh_batches (week)
		  select ${week}::date where exists (select 1 from picked)
		  on conflict (week) do nothing
		  returning week
		), offers as (
		  insert into discover_fresh_offers
		         (track_id, week, position, isrc, title, artist_ids, artist_names, carriers, playlist_ids)
		  select p.track_id, b.week, row_number() over (order by p.rank), p.isrc, p.title,
		         p.artist_ids, p.artist_names, p.carriers, p.playlist_ids
		    from picked p cross join batch b
		  on conflict (track_id) do nothing
		)
		select week::text as week from batch
	`);
	return rows[0]?.week ?? null;
}

/**
 * Fetches the songs of the newest batch the catalog doesn't hold yet, one
 * request per 50. Most come from strangers' playlists, which are stored apart
 * (`discovered_playlist_tracks`); Sortify's feed and its playlist writes need
 * the full track, its album and its recording. Returns how many it fetched.
 */
export async function hydrateLatestBatch(): Promise<number> {
	const rows = await query<{ trackId: string }>(sql`
		select o.track_id as "trackId"
		  from discover_fresh_offers o
		 where o.week = (select max(week) from discover_fresh_batches)
		   and not exists (select 1 from spotify_tracks st
		                    where st.id = o.track_id and st.canonical_track_id is not null)
	`);
	let fetched = 0;
	for (const ids of chunk(rows.map((r) => r.trackId), BATCH.tracks)) {
		const found = (await getTracks(ids)).tracks.filter((t): t is NonNullable<typeof t> => t !== null);
		if (found.length === 0) continue;
		await db.transaction(async (tx) => {
			await upsertFullTracks(found, tx);
			await storeRaw('track', found.filter((t) => t.id).map((t) => ({ id: t.id!, payload: t })), tx);
		});
		fetched += found.length;
	}
	// The new rows have no recording until the ISRC grouping runs over them.
	if (fetched > 0) await query(sql`select spotidata.refresh_canonical_tracks()`);
	return fetched;
}

/** After a scoring: the ranking, the week's batch if it is due, and its songs in the catalog. */
export async function refreshFresh(): Promise<void> {
	await rebuildFresh();
	await ensureWeeklyBatch();
	await hydrateLatestBatch();
}

// ------------------------------------------------------------------ reading

export interface FreshBatch {
	week: string;
	createdAt: string;
	playlistId: string | null;
	sentAt: string | null;
	songs: number;
	skipped: number;
	sent: number;
}

/** Every batch, newest first. */
export async function freshBatches(): Promise<FreshBatch[]> {
	return query<FreshBatch>(sql`
		select b.week::text as week,
		       ${iso('b.created_at')} as "createdAt",
		       b.playlist_id as "playlistId",
		       ${iso('b.sent_at')} as "sentAt",
		       count(o.track_id)::int as songs,
		       (count(o.track_id) filter (where o.skipped_at is not null))::int as skipped,
		       (count(o.track_id) filter (where o.sent_at is not null))::int as sent
		  from discover_fresh_batches b
		  left join discover_fresh_offers o on o.week = b.week
		 group by b.week
		 order by b.week desc
	`);
}

export interface PlaylistRef {
	id: string;
	name: string;
}

export interface FreshSong {
	trackId: string;
	title: string;
	artists: Array<{ id: string | null; name: string }>;
	cover: string | null;
	carriers: number;
	/** The top playlists that carry it, best first. */
	playlists: PlaylistRef[];
	/** Saved or put in a playlist of yours since it was offered. */
	inLibrary: boolean;
	skipped: boolean;
	/** Liked from Sortify, before the sync has brought it into the library. */
	liked: boolean;
	sent: boolean;
}

/** The recording of `<alias>.track_id`/`<alias>.isrc`, as the archive knows it. */
const ownedBy = (alias: string) =>
	sql.raw(`exists (
		select 1 from library_canonical lc
		 where lc.canonical_track_id = coalesce(
		   (select st.canonical_track_id from spotify_tracks st where st.id = ${alias}.track_id),
		   'isrc:' || ${alias}.isrc)
	)`);

function songColumns(alias: string) {
	const a = sql.raw(alias);
	return sql`
	       ${a}.track_id as "trackId",
	       ${a}.title,
	       (select coalesce(jsonb_agg(jsonb_build_object('id', x.id, 'name', x.name) order by x.n), '[]'::jsonb)
	          from unnest(${a}.artist_names, ${a}.artist_ids) with ordinality as x(name, id, n)) as artists,
	       (select ${thumb('album_images', 'album_id', 'st.album_id')}
	          from spotify_tracks st where st.id = ${a}.track_id) as cover,
	       ${a}.carriers,
	       (select coalesce(jsonb_agg(jsonb_build_object('id', d.id, 'name', d.name) order by p.n), '[]'::jsonb)
	          from unnest(${a}.playlist_ids) with ordinality as p(id, n)
	          join discovered_playlists d on d.id = p.id) as playlists,
	       ${ownedBy(alias)} as "inLibrary"`;
}

/** A week's batch, in its order. */
export async function freshBatchSongs(week: string): Promise<FreshSong[]> {
	return query<FreshSong>(sql`
		select ${songColumns('o')},
		       o.skipped_at is not null as skipped,
		       o.liked_at is not null as liked,
		       o.sent_at is not null as sent
		  from discover_fresh_offers o
		 where o.week = ${week}::date
		 order by o.position
	`);
}

/** What the ranking holds beyond every batch so far: next week's candidates. */
export async function freshNextUp(limit: number): Promise<FreshSong[]> {
	return query<FreshSong>(sql`
		select ${songColumns('f')}, false as skipped, false as liked, false as sent
		  from discover_fresh_tracks f
		 where not ${OFFERED}
		 order by f.rank
		 limit ${limit}
	`);
}

export interface FreshStatus {
	/** Songs in the ranking. */
	ranked: number;
	/** Of those, carried by two or more of the top playlists. */
	shared: number;
	/** Not offered in any batch yet. */
	waiting: number;
	/** The top playlists the ranking was gathered from. */
	playlists: number;
}

export async function freshStatus(): Promise<FreshStatus> {
	const [row] = await query<FreshStatus>(sql`
		select count(*)::int as ranked,
		       (count(*) filter (where f.carriers >= 2))::int as shared,
		       (count(*) filter (where not ${OFFERED}))::int as waiting,
		       (select count(distinct p)::int from discover_fresh_tracks, unnest(playlist_ids) as p) as playlists
		  from discover_fresh_tracks f
	`);
	return row!;
}

// ------------------------------------------------------------------ writing

/**
 * Turns songs down, or takes that back. One already sent stays in the playlist
 * (only ever appended to) but leaves Sortify's feed.
 */
export async function skipSongs(trackIds: string[], skipped: boolean): Promise<void> {
	await db.execute(sql`
		update discover_fresh_offers
		   set skipped_at = ${skipped ? sql`now()` : sql`null`}
		 where track_id = ${anyOf(trackIds)}
	`);
}

/**
 * Saves offered songs to Liked Songs (Sortify's heart). The mirror learns of
 * it with the next sync; until then `liked_at` keeps the song out of the feed.
 */
export async function likeSongs(trackIds: string[]): Promise<string[]> {
	const offered = await query<{ trackId: string }>(sql`
		select track_id as "trackId" from discover_fresh_offers where track_id = ${anyOf(trackIds)}
	`);
	const ids = offered.map((r) => r.trackId);
	for (const part of chunk(ids, BATCH.tracks)) {
		await saveTracks(part);
		await db.execute(sql`update discover_fresh_offers set liked_at = now() where track_id = ${anyOf(part)}`);
	}
	return ids;
}

export interface SendResult {
	playlistId: string;
	created: boolean;
	added: number;
	/** Already in the playlist, so recorded as sent without adding. */
	already: number;
}

/**
 * Appends a batch to the standing playlist, creating it the first time.
 *
 * Append-only like an automation (`playlists/automations.ts`): what the
 * playlist holds is read live and never added twice, and a song removed from
 * it there stays removed, since a song is sent once. Skipped songs and those
 * liked or saved since they were offered stay out.
 */
export async function sendBatch(week: string): Promise<SendResult> {
	const auth = await readAuthState();
	if (!auth || auth.needsReauth || !canWritePlaylists(auth.scope)) throw new PlaylistScopeError();

	const [batch] = await query<{ playlistId: string | null }>(sql`
		select coalesce(b.playlist_id,
		                (select playlist_id from discover_fresh_batches
		                  where playlist_id is not null order by week desc limit 1)) as "playlistId"
		  from discover_fresh_batches b where b.week = ${week}::date
	`);
	if (!batch) throw new Error(`No batch for the week of ${week}.`);

	const songs = await query<{ trackId: string }>(sql`
		select o.track_id as "trackId"
		  from discover_fresh_offers o
		 where o.week = ${week}::date and o.skipped_at is null and o.sent_at is null
		   and o.liked_at is null and not ${ownedBy('o')}
		 order by o.position
	`);

	// A playlist deleted in Spotify is only unfollowed and still served by id,
	// so null means genuinely gone: make a new one.
	let playlistId = batch.playlistId;
	let live = playlistId ? await getPlaylist(playlistId) : null;
	let created = false;
	if (!live) {
		const me = await getMe();
		if (!me) throw new Error('No Spotify profile stored yet — run a sync first.');
		live = await createPlaylist(me.id, { name: PLAYLIST_NAME, description: PLAYLIST_DESCRIPTION, public: false });
		playlistId = live.id;
		created = true;
	}
	// Stored before anything is pushed, so a failure halfway doesn't make a second playlist.
	await db.execute(sql`update discover_fresh_batches set playlist_id = ${playlistId} where week = ${week}::date`);

	const present = new Set<string>();
	if (!created && (live.tracks?.total ?? 0) > 0) {
		for (let offset = 0; ; offset += PAGE.playlistItems) {
			const page = await getPlaylistItemIds(playlistId!, offset);
			for (const item of page.items) if (item?.track?.id) present.add(item.track.id);
			if (!page.next) break;
		}
	}
	const already = songs.filter((s) => present.has(s.trackId)).map((s) => s.trackId);
	const toAdd = songs.filter((s) => !present.has(s.trackId)).map((s) => s.trackId);
	await markSent(already);

	for (let i = 0; i < toAdd.length; i += PLAYLIST_ITEMS_PER_REQUEST) {
		const slice = toAdd.slice(i, i + PLAYLIST_ITEMS_PER_REQUEST);
		await addPlaylistItems(
			playlistId!,
			slice.map((id) => spotifyLink('track', id, 'uri'))
		);
		// Per chunk: a send that dies halfway must not add these again on the retry.
		await markSent(slice);
	}
	await db.execute(sql`update discover_fresh_batches set sent_at = now() where week = ${week}::date`);
	return { playlistId: playlistId!, created, added: toAdd.length, already: already.length };
}

async function markSent(trackIds: string[]): Promise<void> {
	if (trackIds.length === 0) return;
	await db.execute(sql`
		update discover_fresh_offers set sent_at = now()
		 where track_id = ${anyOf(trackIds)}
	`);
}
