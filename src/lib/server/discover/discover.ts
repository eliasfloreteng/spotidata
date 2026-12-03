import { sql } from 'drizzle-orm';
import { db, query } from '../db/index.ts';
import { anyOf } from '../db/arrays.ts';
import { getMe } from '../ingest/upsert-users.ts';
import {
	BATCH,
	chunk,
	getPlaylistForDiscovery,
	getPlaylistItemsForDiscovery,
	getTracks,
	searchPlaylists,
	type DiscoveryItem
} from '../spotify/endpoints.ts';
import { SpotifyNotFound } from '../spotify/errors.ts';
import { artistPagePlaylists, fetchPlaylist, isSpotifyOwned } from '../spotify/pathfinder.ts';
import { WebPlayerError } from '../spotify/web-player.ts';
import { scorePlaylists } from './score.ts';
import { discoverySeeds, type Seed } from './seeds.ts';

/**
 * Finding playlists that share a lot with the library: other people's, and
 * Spotify's own.
 *
 * A run takes its seeds (`seeds.ts`) two ways. Every term is a playlist search
 * through the Web API, which only ever returns users' playlists, since Spotify
 * hides its own from apps. Every artist seed's page is also read through the web
 * player (`spotify/pathfinder.ts`): it lists Spotify's playlists featuring the
 * artist ("This Is …", the editorial lists) and the ones listeners discovered
 * the artist on.
 *
 * Each playlist not read at its current snapshot is then read by a queued
 * `discover:playlist` job, one at a time, behind everything else
 * (`queue/tasks/discover.ts`). A user's playlist is read through the Web API,
 * which gives the ISRCs directly, in about one request per 100 tracks from the
 * one bucket. Spotify's are read through the web player, off the bucket, and
 * only the ISRCs of tracks the archive has never seen are looked up through
 * `/tracks`. Spotify's own are reread weekly, since they change all the time.
 */

/** Smaller than this says little; larger is an archive, not a selection. */
export const MIN_TRACKS = 15;
export const MAX_TRACKS = 1000;
/** Playlists read per run, the most promising first. */
export const MAX_FETCH_PER_RUN = 600;
/** A playlist no search has returned for this long, and nobody acted on, is dropped. */
const FORGET_AFTER_DAYS = 90;
/** Spotify's own playlists change weekly or faster, and say so with no snapshot a search shows. */
const SPOTIFY_REREAD_DAYS = 6;
/** A user's playlist found only on an artist's page has no snapshot to compare: reread it this often. */
const UNVERSIONED_REREAD_DAYS = 30;

interface Candidate {
	id: string;
	name: string;
	description: string | null;
	ownerId: string;
	ownerName: string | null;
	imageUrl: string | null;
	/** Null when only an artist's page found it. */
	snapshotId: string | null;
	total: number | null;
	seeds: string[];
	/** Sum of the weights of the seeds that found it. */
	weight: number;
}

export interface SearchOutcome {
	seeds: number;
	searched: number;
	artistPages: number;
	kept: number;
	/** Ids to read, in order. */
	due: string[];
}

/** Searches every seed, reads every artist seed's page, and stores what came back. */
export async function findCandidates(
	log: (msg: string) => void = () => {}
): Promise<SearchOutcome> {
	const [seeds, me] = await Promise.all([discoverySeeds(), getMe()]);
	const byId = new Map<string, Candidate>();

	for (const seed of seeds) {
		const page = await searchPlaylists(seed.term);
		for (const p of page.playlists?.items ?? []) {
			if (!p) continue; // a Spotify-owned playlist, hidden from the Web API
			collect(byId, seed, {
				id: p.id,
				name: p.name,
				description: p.description || null,
				ownerId: p.owner?.id ?? '',
				ownerName: p.owner?.display_name ?? null,
				// Spotify lists the largest image first.
				imageUrl: p.images?.[0]?.url ?? null,
				snapshotId: p.snapshot_id,
				total: p.tracks?.total ?? 0
			});
		}
	}

	let artistPages = 0;
	for (const seed of seeds) {
		if (!seed.artistId) continue;
		let found;
		try {
			found = await artistPagePlaylists(seed.artistId);
		} catch (err) {
			// The web player is a nicety on top of search: a page it won't serve
			// loses that artist's Spotify playlists, not the run.
			if (!(err instanceof WebPlayerError)) throw err;
			log(`[discover] ${seed.term}'s page: ${err.message}`);
			if (err.status === 429 || err.status === 412) break;
			continue;
		}
		artistPages++;
		for (const p of found) {
			collect(byId, seed, { ...p, ownerId: p.ownerId ?? '', snapshotId: null, total: null });
		}
	}

	const candidates = [...byId.values()].filter(
		(c) =>
			c.ownerId !== me?.id &&
			(c.total === null || (c.total >= MIN_TRACKS && c.total <= MAX_TRACKS))
	);
	// Already followed (or the user's own under another login): the archive has them.
	const followed = new Set(
		(
			await query<{ id: string }>(sql`
				select id from playlists
				 where id = ${anyOf(candidates.map((c) => c.id))} and removed_at is null
			`)
		).map((r) => r.id)
	);
	const kept = candidates.filter((c) => !followed.has(c.id));
	await storeCandidates(kept);
	log(
		`[discover] ${seeds.length} searches and ${artistPages} artist pages found ${byId.size} playlists, ${kept.length} kept`
	);

	const due = await query<{ id: string }>(sql`
		select id
		  from discovered_playlists
		 where id = ${anyOf(kept.map((c) => c.id))}
		   and dismissed_at is null and followed_at is null
		   and (items_fetched_at is null
		        or followers is null
		        or (owner_id = 'spotify' and items_fetched_at < now() - make_interval(days => ${SPOTIFY_REREAD_DAYS}))
		        or (owner_id <> 'spotify' and items_snapshot_id is distinct from snapshot_id)
		        or items_fetched_at < now() - make_interval(days => ${UNVERSIONED_REREAD_DAYS}))
	`);
	const weight = new Map(kept.map((c) => [c.id, c.weight]));
	due.sort((a, b) => (weight.get(b.id) ?? 0) - (weight.get(a.id) ?? 0) || a.id.localeCompare(b.id));

	await db.execute(sql`
		delete from discovered_playlists
		 where last_seen_at < now() - make_interval(days => ${FORGET_AFTER_DAYS})
		   and followed_at is null and dismissed_at is null
	`);
	return {
		seeds: seeds.length,
		searched: seeds.length,
		artistPages,
		kept: kept.length,
		due: due.slice(0, MAX_FETCH_PER_RUN).map((d) => d.id)
	};
}

function collect(byId: Map<string, Candidate>, seed: Seed, p: Omit<Candidate, 'seeds' | 'weight'>): void {
	const c = byId.get(p.id);
	if (!c) {
		byId.set(p.id, { ...p, seeds: [seed.term], weight: seed.weight });
		return;
	}
	// A search result knows the snapshot and size; an artist's page doesn't.
	c.snapshotId ??= p.snapshotId;
	c.total ??= p.total;
	if (!c.ownerId) c.ownerId = p.ownerId;
	if (!c.seeds.includes(seed.term)) {
		c.seeds.push(seed.term);
		c.weight += seed.weight;
	}
}

async function storeCandidates(candidates: Candidate[]): Promise<void> {
	if (candidates.length === 0) return;
	const rows = candidates.map(({ weight: _, ...c }) => c);
	await db.execute(sql`
		insert into discovered_playlists
		       (id, name, description, owner_id, owner_name, image_url, snapshot_id, total, seeds)
		select r.id, r.name, r.description, r."ownerId", r."ownerName", r."imageUrl",
		       r."snapshotId", r.total, array(select jsonb_array_elements_text(r.seeds))
		  from jsonb_to_recordset(${JSON.stringify(rows)}::jsonb)
		    as r(id text, name text, description text, "ownerId" text, "ownerName" text,
		         "imageUrl" text, "snapshotId" text, total int, seeds jsonb)
		on conflict (id) do update
		   set name = excluded.name,
		       description = coalesce(excluded.description, discovered_playlists.description),
		       owner_id = coalesce(nullif(excluded.owner_id, ''), discovered_playlists.owner_id),
		       owner_name = coalesce(excluded.owner_name, discovered_playlists.owner_name),
		       image_url = coalesce(excluded.image_url, discovered_playlists.image_url),
		       snapshot_id = coalesce(excluded.snapshot_id, discovered_playlists.snapshot_id),
		       total = coalesce(excluded.total, discovered_playlists.total),
		       seeds = excluded.seeds, last_seen_at = now()
	`);
}

interface StoredTrack {
	trackId: string;
	isrc: string | null;
	title: string;
	artistIds: string[];
	artistNames: string[];
}

interface Read {
	name: string;
	description: string | null;
	ownerId: string | null;
	ownerName: string | null;
	imageUrl: string | null;
	snapshotId: string | null;
	followers: number | null;
	total: number;
	tracks: StoredTrack[];
}

const normalIsrc = (isrc: string | null | undefined) => isrc?.trim().toUpperCase() || null;

function toStored(item: DiscoveryItem): StoredTrack | null {
	const t = item.track;
	if (item.is_local || !t?.id) return null;
	return {
		trackId: t.id,
		isrc: normalIsrc(t.external_ids?.isrc),
		title: t.name,
		artistIds: t.artists.flatMap((a) => (a.id ? [a.id] : [])),
		artistNames: t.artists.map((a) => a.name)
	};
}

/** A user's playlist, through the Web API. Null when it is gone (deleted or made private). */
async function readThroughWebApi(id: string): Promise<Read | null> {
	const first = await getPlaylistForDiscovery(id).catch((err: unknown) => {
		if (err instanceof SpotifyNotFound) return null;
		throw err;
	});
	if (!first) return null;
	const tracks = first.tracks.items.flatMap((i) => toStored(i) ?? []);
	let next = first.tracks.next;
	for (let offset = 100; next && offset < MAX_TRACKS; offset += 100) {
		const page = await getPlaylistItemsForDiscovery(id, offset);
		for (const item of page.items) {
			const t = toStored(item);
			if (t) tracks.push(t);
		}
		next = page.next;
	}
	return {
		name: first.name,
		description: first.description || null,
		ownerId: first.owner?.id ?? null,
		ownerName: first.owner?.display_name ?? null,
		imageUrl: first.images?.[0]?.url ?? null,
		snapshotId: first.snapshot_id,
		followers: first.followers?.total ?? null,
		total: first.tracks.total,
		tracks
	};
}

/**
 * One of Spotify's own playlists, through the web player. Its tracks come
 * without ISRCs: those the archive (or another discovered playlist, or a song
 * radio) already knows are taken from there, the rest asked of `/tracks`, 50 a
 * request.
 */
async function readThroughWebPlayer(id: string): Promise<Read | null> {
	const p = await fetchPlaylist(id, MAX_TRACKS);
	if (!p) return null;
	const ids = [...new Set(p.tracks.map((t) => t.id))];
	const known = new Map(
		(
			await query<{ id: string; isrc: string }>(sql`
				select distinct on (id) id, isrc from (
				  select st.id, upper(nullif(btrim(st.isrc), '')) as isrc, 0 as pref
				    from spotify_tracks st where st.id = ${anyOf(ids)}
				  union all
				  select dpt.track_id, dpt.isrc, 1 from discovered_playlist_tracks dpt
				   where dpt.track_id = ${anyOf(ids)}
				  union all
				  select srt.track_id, srt.isrc, 2 from song_radio_tracks srt
				   where srt.track_id = ${anyOf(ids)}
				) x
				 where isrc is not null
				 order by id, pref
			`)
		).map((r) => [r.id, r.isrc])
	);
	for (const batch of chunk(
		ids.filter((t) => !known.has(t)),
		BATCH.tracks
	)) {
		const { tracks } = await getTracks(batch);
		for (const t of tracks) {
			const isrc = normalIsrc(t?.external_ids?.isrc);
			if (t?.id && isrc) known.set(t.id, isrc);
		}
	}
	return {
		name: p.name,
		description: p.description,
		ownerId: isSpotifyOwned(id, p.ownerName) ? 'spotify' : null,
		ownerName: p.ownerName,
		imageUrl: p.imageUrl,
		snapshotId: p.revisionId,
		followers: p.followers,
		total: p.total,
		tracks: p.tracks.map((t) => ({
			trackId: t.id,
			isrc: known.get(t.id) ?? null,
			title: t.title,
			artistIds: t.artistIds,
			artistNames: t.artistNames
		}))
	};
}

/**
 * Reads one playlist and replaces what is stored of it, then scores it. A
 * playlist that is gone, or turns out too small or too big, is forgotten
 * (unless it was followed or dismissed, which are the user's).
 */
export async function readPlaylist(id: string): Promise<'read' | 'gone' | 'skipped'> {
	const [row] = await query<{ ownerId: string }>(sql`
		select owner_id as "ownerId" from discovered_playlists where id = ${id}
	`);
	if (!row) return 'skipped';
	const spotify = row.ownerId === 'spotify';
	const read = spotify ? await readThroughWebPlayer(id) : await readThroughWebApi(id);
	if (!read || read.total < MIN_TRACKS || read.total > MAX_TRACKS) {
		await db.execute(sql`
			delete from discovered_playlists
			 where id = ${id} and followed_at is null and dismissed_at is null
		`);
		return read ? 'skipped' : 'gone';
	}

	await db.transaction(async (tx) => {
		const { rows } = await tx.execute(sql`
			update discovered_playlists
			   set name = ${read.name}, description = ${read.description},
			       owner_id = coalesce(${read.ownerId}, owner_id),
			       owner_name = coalesce(${read.ownerName}, owner_name),
			       image_url = coalesce(${read.imageUrl}, image_url),
			       snapshot_id = coalesce(${read.snapshotId}, snapshot_id),
			       items_snapshot_id = coalesce(${read.snapshotId}, snapshot_id),
			       followers = ${read.followers}, total = ${read.total},
			       items_fetched_at = now()
			 where id = ${id}
			returning id
		`);
		if (rows.length === 0) return; // forgotten meanwhile
		await tx.execute(sql`delete from discovered_playlist_tracks where playlist_id = ${id}`);
		if (read.tracks.length === 0) return;
		await tx.execute(sql`
			insert into discovered_playlist_tracks
			       (playlist_id, position, track_id, isrc, title, artist_ids, artist_names)
			select ${id}, t.position, t."trackId", t.isrc, t.title,
			       array(select jsonb_array_elements_text(t."artistIds")),
			       array(select jsonb_array_elements_text(t."artistNames"))
			  from jsonb_to_recordset(${JSON.stringify(read.tracks.map((t, position) => ({ ...t, position })))}::jsonb)
			    as t(position int, "trackId" text, isrc text, title text, "artistIds" jsonb, "artistNames" jsonb)
		`);
	});
	await scorePlaylists([id]);
	return 'read';
}
