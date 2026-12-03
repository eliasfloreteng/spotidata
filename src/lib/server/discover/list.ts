import { sql, type SQL } from 'drizzle-orm';
import { db, query } from '../db/index.ts';
import { anyOf } from '../db/arrays.ts';
import { iso } from '../entities/shared.ts';
import { followPlaylist, unfollowPlaylist } from '../spotify/endpoints.ts';
import { RECORDING, RECORDING_JOINS } from './score.ts';

/** What the `/playlists/discover` page lists and does. */

/** Below this many new tracks a playlist is a near-copy of the library, hidden by default. */
export const MIN_FRESH = 20;
/** Label accounts post dozens of near-identical playlists; the ranking shows a few of each. */
export const PER_OWNER = 3;

export const DISCOVER_VIEWS = ['ranked', 'followed', 'dismissed'] as const;
export type DiscoverView = (typeof DISCOVER_VIEWS)[number];

export interface DiscoveredPlaylist {
	id: string;
	name: string;
	description: string | null;
	ownerId: string;
	ownerName: string | null;
	imageUrl: string | null;
	/** Tracks in the playlist, as Spotify counts them. */
	tracks: number;
	matched: number;
	overlap: number;
	fresh: number;
	score: number;
	seeds: string[];
	followedAt: string | null;
	dismissedAt: string | null;
	/** Most common artists among the tracks already in the library. */
	sharedArtists: string[];
	/** The first few tracks that are not. */
	freshTracks: Array<{ title: string; artists: string[] }>;
	/** Rows the whole listing has, for the pager. */
	total: number;
}

type Row = Omit<DiscoveredPlaylist, 'sharedArtists' | 'freshTracks'>;

export async function discoveredPlaylists(opts: {
	view: DiscoverView;
	includeNearCopies: boolean;
	limit: number;
	offset: number;
}): Promise<DiscoveredPlaylist[]> {
	const where: SQL =
		opts.view === 'followed'
			? sql`d.followed_at is not null`
			: opts.view === 'dismissed'
				? sql`d.dismissed_at is not null`
				: sql`d.dismissed_at is null and d.followed_at is null and d.score is not null
				      and (${opts.includeNearCopies} or d.fresh >= ${MIN_FRESH})
				      and not exists (select 1 from playlists p where p.id = d.id and p.removed_at is null)`;
	const order =
		opts.view === 'ranked'
			? sql`d.score desc nulls last, d.id`
			: opts.view === 'followed'
				? sql`d.followed_at desc`
				: sql`d.dismissed_at desc`;
	const capOwners = opts.view === 'ranked';

	const rows = await query<Row>(sql`
		with listed as (
		  select d.*, row_number() over (partition by d.owner_id order by d.score desc nulls last, d.id) as nth
		    from discovered_playlists d
		   where ${where}
		)
		select d.id, d.name, d.description, d.owner_id as "ownerId", d.owner_name as "ownerName",
		       d.image_url as "imageUrl", d.total as tracks, coalesce(d.matched, 0) as matched,
		       coalesce(d.overlap, 0) as overlap, coalesce(d.fresh, 0) as fresh,
		       coalesce(d.score, 0) as score, d.seeds,
		       ${iso('d.followed_at')} as "followedAt", ${iso('d.dismissed_at')} as "dismissedAt",
		       (count(*) over ())::int as total
		  from listed d
		 where ${capOwners} = false or d.nth <= ${PER_OWNER}
		 order by ${order}
		 limit ${opts.limit} offset ${opts.offset}
	`);
	const details = await playlistDetails(rows.map((r) => r.id));
	return rows.map((r) => ({
		...r,
		sharedArtists: details.get(r.id)?.sharedArtists ?? [],
		freshTracks: details.get(r.id)?.freshTracks ?? []
	}));
}

async function playlistDetails(ids: string[]) {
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
		         row_number() over (partition by r.playlist_id, r.rec order by r.position) as copy
		    from recs r
		    left join library_canonical lc on lc.canonical_track_id = r.rec
		), shared as (
		  select m.playlist_id, a.name, count(*) as n
		    from marked m
		    cross join lateral unnest(m.artist_names) as a(name)
		   where m.owned and m.copy = 1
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
