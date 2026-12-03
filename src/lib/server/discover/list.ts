import { sql, type SQL } from 'drizzle-orm';
import { db, query } from '../db/index.ts';
import { anyOf } from '../db/arrays.ts';
import { iso } from '../entities/shared.ts';
import { followPlaylist, unfollowPlaylist } from '../spotify/endpoints.ts';
import { RECORDING, RECORDING_JOINS, scoreOf } from './score.ts';

/** What the `/playlists/discover` page lists and does. */

/** Below this many new tracks a playlist is a near-copy of the library, hidden by default. */
export const MIN_FRESH = 20;
/** Label accounts post dozens of near-identical playlists; the ranking shows a few of each. */
export const PER_OWNER = 3;

export const DISCOVER_VIEWS = ['ranked', 'followed', 'dismissed'] as const;
export type DiscoverView = (typeof DISCOVER_VIEWS)[number];
export const DISCOVER_SOURCES = ['all', 'spotify', 'users'] as const;
export type DiscoverSource = (typeof DISCOVER_SOURCES)[number];
export const DISCOVER_SORTS = ['match', 'share', 'fresh', 'followers'] as const;
export type DiscoverSort = (typeof DISCOVER_SORTS)[number];

export interface DiscoverOptions {
	view: DiscoverView;
	source: DiscoverSource;
	sort: DiscoverSort;
	includeNearCopies: boolean;
	/**
	 * Count only the library songs first added in these years (inclusive), in
	 * the user's time zone. Null on both ends is the whole library, and reads
	 * the scores stored after every sync instead of computing them.
	 */
	fromYear: number | null;
	toYear: number | null;
	timezone: string;
	limit: number;
	offset: number;
}

export interface DiscoveredPlaylist {
	id: string;
	name: string;
	description: string | null;
	ownerId: string;
	ownerName: string | null;
	imageUrl: string | null;
	/** Tracks in the playlist, as Spotify counts them. */
	tracks: number | null;
	followers: number | null;
	/** Spotify's own (an editorial list, a "This Is …"). */
	spotify: boolean;
	matched: number;
	/** In the library, and first added within the chosen years. */
	overlap: number;
	/** Not in the library at all. */
	fresh: number;
	score: number;
	seeds: string[];
	followedAt: string | null;
	dismissedAt: string | null;
	/** Most common artists among the tracks it shares with the library (within the years). */
	sharedArtists: string[];
	/** The first few tracks that are new. */
	freshTracks: Array<{ title: string; artists: string[] }>;
	/** Rows the whole listing has, for the pager. */
	total: number;
}

type Row = Omit<DiscoveredPlaylist, 'sharedArtists' | 'freshTracks'>;

/** Whether `library_canonical lc` was first added within the chosen years. */
function inYears(o: Pick<DiscoverOptions, 'fromYear' | 'toYear' | 'timezone'>): SQL {
	const parts: SQL[] = [];
	if (o.fromYear !== null) {
		parts.push(sql`lc.first_added_at >= make_timestamptz(${o.fromYear}, 1, 1, 0, 0, 0, ${o.timezone})`);
	}
	if (o.toYear !== null) {
		parts.push(sql`lc.first_added_at < make_timestamptz(${o.toYear + 1}, 1, 1, 0, 0, 0, ${o.timezone})`);
	}
	return parts.length ? sql.join(parts, sql` and `) : sql`true`;
}

const windowed = (o: DiscoverOptions) => o.fromYear !== null || o.toYear !== null;

export async function discoveredPlaylists(o: DiscoverOptions): Promise<DiscoveredPlaylist[]> {
	// The counts: stored for the whole library, computed for a span of years.
	const stats = windowed(o)
		? sql`
			select r.playlist_id,
			       count(distinct r.rec)::int as matched,
			       (count(distinct r.rec) filter (where lc.canonical_track_id is not null and ${inYears(o)}))::int as overlap,
			       (count(distinct r.rec) filter (where lc.canonical_track_id is null))::int as fresh
			  from (select dpt.playlist_id, ${RECORDING} as rec
			          from discovered_playlist_tracks dpt
			          ${RECORDING_JOINS}) r
			  left join library_canonical lc on lc.canonical_track_id = r.rec
			 group by r.playlist_id`
		: sql`
			select id as playlist_id, matched, overlap, fresh
			  from discovered_playlists where matched is not null`;

	const where: SQL[] = [
		o.view === 'followed'
			? sql`d.followed_at is not null`
			: o.view === 'dismissed'
				? sql`d.dismissed_at is not null`
				: sql`d.dismissed_at is null and d.followed_at is null
				      and s.overlap > 0 and (${o.includeNearCopies} or s.fresh >= ${MIN_FRESH})
				      and not exists (select 1 from playlists p where p.id = d.id and p.removed_at is null)`
	];
	if (o.source === 'spotify') where.push(sql`d.owner_id = 'spotify'`);
	if (o.source === 'users') where.push(sql`d.owner_id <> 'spotify'`);

	const score = scoreOf(sql`s.overlap`, sql`s.matched`, sql`s.fresh`);
	const order =
		o.view === 'followed'
			? sql`d.followed_at desc`
			: o.view === 'dismissed'
				? sql`d.dismissed_at desc`
				: o.sort === 'share'
					? sql`s.overlap::float8 / nullif(s.matched, 0) desc nulls last, s.overlap desc`
					: o.sort === 'fresh'
						? sql`s.fresh desc, ${score} desc`
						: o.sort === 'followers'
							? sql`d.followers desc nulls last`
							: sql`${score} desc`;
	// Spotify's own are one "owner" with hundreds of distinct lists: no cap for it.
	const capOwners = o.view === 'ranked';

	const rows = await query<Row>(sql`
		with s as (${stats}),
		listed as (
		  select d.id, d.name, d.description, d.owner_id, d.owner_name, d.image_url, d.total,
		         d.followers, d.seeds, d.followed_at, d.dismissed_at,
		         s.matched, s.overlap, s.fresh, ${score} as score,
		         row_number() over (partition by d.owner_id order by ${order}, d.id) as nth
		    from discovered_playlists d
		    join s on s.playlist_id = d.id
		   where ${sql.join(where, sql` and `)}
		)
		select d.id, d.name, d.description, d.owner_id as "ownerId", d.owner_name as "ownerName",
		       d.image_url as "imageUrl", d.total as tracks, d.followers,
		       d.owner_id = 'spotify' as spotify,
		       d.matched, d.overlap, d.fresh, coalesce(d.score, 0) as score, d.seeds,
		       ${iso('d.followed_at')} as "followedAt", ${iso('d.dismissed_at')} as "dismissedAt",
		       (count(*) over ())::int as total
		  from listed d
		 where ${capOwners} = false or d.owner_id = 'spotify' or d.nth <= ${PER_OWNER}
		 order by ${orderOuter(o)}, d.id
		 limit ${o.limit} offset ${o.offset}
	`);
	const details = await playlistDetails(
		rows.map((r) => r.id),
		inYears(o)
	);
	return rows.map((r) => ({
		...r,
		sharedArtists: details.get(r.id)?.sharedArtists ?? [],
		freshTracks: details.get(r.id)?.freshTracks ?? []
	}));
}

/** The same order, over `listed`, whose score is already a column. */
function orderOuter(o: DiscoverOptions): SQL {
	if (o.view === 'followed') return sql`d.followed_at desc`;
	if (o.view === 'dismissed') return sql`d.dismissed_at desc`;
	switch (o.sort) {
		case 'share':
			return sql`d.overlap::float8 / nullif(d.matched, 0) desc nulls last, d.overlap desc`;
		case 'fresh':
			return sql`d.fresh desc, d.score desc`;
		case 'followers':
			return sql`d.followers desc nulls last`;
		default:
			return sql`d.score desc`;
	}
}

async function playlistDetails(ids: string[], years: SQL) {
	const out = new Map<string, Pick<DiscoveredPlaylist, 'sharedArtists' | 'freshTracks'>>();
	if (ids.length === 0) return out;
	const rows = await query<{
		id: string;
		sharedArtists: string[] | null;
		freshTracks: Array<{ title: string; artists: string[] }> | null;
	}>(sql`
		with recs as (
		  select dpt.playlist_id, dpt.position, dpt.title, dpt.artist_ids, dpt.artist_names,
		         ${RECORDING} as rec
		    from discovered_playlist_tracks dpt
		    ${RECORDING_JOINS}
		   where dpt.playlist_id = ${anyOf(ids)}
		), marked as (
		  select r.*, lc.canonical_track_id is not null as owned,
		         lc.canonical_track_id is not null and ${years} as shared,
		         row_number() over (partition by r.playlist_id, r.rec order by r.position) as copy
		    from recs r
		    left join library_canonical lc on lc.canonical_track_id = r.rec
		), shared as (
		  select m.playlist_id, a.name, count(*) as n
		    from marked m
		    cross join lateral unnest(m.artist_names) as a(name)
		   where m.shared and m.copy = 1
		   group by m.playlist_id, a.name
		), shared_top as (
		  select playlist_id, array_agg(name order by n desc, name) filter (where rk <= 4) as names
		    from (select s.*, row_number() over (partition by playlist_id order by n desc, name) as rk from shared s) x
		   group by playlist_id
		), fresh as (
		  select playlist_id,
		         jsonb_agg(jsonb_build_object('title', title, 'artists', to_jsonb(artist_names)) order by position)
		           filter (where rk <= 5) as tracks
		    from (select m.*, row_number() over (partition by m.playlist_id order by m.position) as rk
		            from marked m where not m.owned and m.copy = 1) x
		   group by playlist_id
		)
		select i.id, st.names as "sharedArtists", f.tracks as "freshTracks"
		  from (select distinct playlist_id as id from recs) i
		  left join shared_top st on st.playlist_id = i.id
		  left join fresh f on f.playlist_id = i.id
	`);
	for (const r of rows) {
		out.set(r.id, { sharedArtists: r.sharedArtists ?? [], freshTracks: r.freshTracks ?? [] });
	}
	return out;
}

/** The years songs were first added to the library, newest first, for the year picker. */
export async function libraryYears(timezone: string): Promise<number[]> {
	const rows = await query<{ year: number }>(sql`
		select distinct extract(year from first_added_at at time zone ${timezone})::int as year
		  from library_canonical
		 where first_added_at is not null
		 order by year desc
	`);
	return rows.map((r) => r.year);
}

export interface DiscoverStatus {
	playlists: number;
	scored: number;
	/** Found but not read yet at their current snapshot. */
	waiting: number;
	lastSeenAt: string | null;
	/** A run is queued or running. */
	running: boolean;
	/** Reads queued in the discover queue. */
	queued: number;
}

export async function discoverStatus(): Promise<DiscoverStatus> {
	const [row] = await query<DiscoverStatus>(sql`
		select count(*)::int as playlists,
		       count(*) filter (where score is not null)::int as scored,
		       count(*) filter (where dismissed_at is null and followed_at is null
		                          and items_snapshot_id is distinct from snapshot_id)::int as waiting,
		       ${iso('max(last_seen_at)')} as "lastSeenAt",
		       exists (select 1 from graphile_worker._private_jobs j
		                join graphile_worker._private_tasks t on t.id = j.task_id
		               where t.identifier = 'discover:run' and j.attempts < j.max_attempts) as running,
		       (select count(*)::int from graphile_worker._private_jobs j
		          join graphile_worker._private_tasks t on t.id = j.task_id
		         where t.identifier = 'discover:playlist' and j.attempts < j.max_attempts) as queued
		  from discovered_playlists
	`);
	return row!;
}

/** Follows on Spotify, then remembers it; the next sync lists it under `playlists`. */
export async function follow(id: string): Promise<void> {
	await followPlaylist(id);
	await db.execute(sql`update discovered_playlists set followed_at = now(), dismissed_at = null where id = ${id}`);
}

export async function unfollow(id: string): Promise<void> {
	await unfollowPlaylist(id);
	await db.execute(sql`update discovered_playlists set followed_at = null where id = ${id}`);
}

export async function dismiss(id: string, dismissed: boolean): Promise<void> {
	await db.execute(sql`
		update discovered_playlists
		   set dismissed_at = ${dismissed ? sql`now()` : sql`null`}
		 where id = ${id}
	`);
}
