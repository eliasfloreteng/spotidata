import { sql } from 'drizzle-orm';
import { db, query } from '../db/index.ts';
import { anyOf } from '../db/arrays.ts';
import { getMe } from '../ingest/upsert-users.ts';
import {
	getPlaylistItemsForDiscovery,
	searchPlaylists,
	type DiscoveryItem
} from '../spotify/endpoints.ts';
import { SpotifyNotFound } from '../spotify/errors.ts';
import type { SimplifiedPlaylist } from '../spotify/types.ts';
import { scorePlaylists } from './score.ts';
import { discoverySeeds, type Seed } from './seeds.ts';

/**
 * Finding other people's playlists that share a lot with the library.
 *
 * A run searches Spotify for each seed (`seeds.ts`), keeps the public user
 * playlists that came back, and reads the tracks of each one it has not read
 * at its current snapshot, one queued job apiece (`queue/tasks/discover.ts`).
 * Every request goes through `spotifyFetch` and the one bucket, and the jobs
 * run one at a time behind everything else, so a run never holds up a sync.
 * The first run reads about 600 playlists, roughly 1,300 requests; later runs
 * read only the ones that changed.
 */

/** Smaller than this says little; larger is an archive, not a selection. */
export const MIN_TRACKS = 15;
export const MAX_TRACKS = 1000;
/** Playlists read per run, the most promising first. */
export const MAX_FETCH_PER_RUN = 600;
/** A playlist no search has returned for this long, and nobody acted on, is dropped. */
const FORGET_AFTER_DAYS = 90;

export interface Candidate {
	playlist: SimplifiedPlaylist;
	seeds: string[];
	/** Sum of the weights of the seeds that found it. */
	weight: number;
}

export interface SearchOutcome {
	seeds: number;
	found: number;
	kept: number;
	/** Ids to read, in order. */
	due: Array<{ id: string; snapshotId: string }>;
}

/** Searches every seed and stores what came back. */
export async function searchCandidates(
	log: (msg: string) => void = () => {}
): Promise<SearchOutcome> {
	const [seeds, me] = await Promise.all([discoverySeeds(), getMe()]);
	const byId = new Map<string, Candidate>();
	let found = 0;
	for (const seed of seeds) {
		const page = await searchPlaylists(seed.term);
		for (const p of page.playlists?.items ?? []) {
			if (!p) continue; // a Spotify-owned playlist, hidden from the Web API
			found++;
			collect(byId, p, seed);
		}
	}

	const candidates = [...byId.values()].filter(
		(c) =>
			c.playlist.owner?.id !== 'spotify' &&
			c.playlist.owner?.id !== me?.id &&
			(c.playlist.tracks?.total ?? 0) >= MIN_TRACKS &&
			(c.playlist.tracks?.total ?? 0) <= MAX_TRACKS
	);
	// Already followed (or the user's own under another login): the archive has them.
	const followed = new Set(
		(
			await query<{ id: string }>(sql`
				select id from playlists
				 where id = ${anyOf(candidates.map((c) => c.playlist.id))} and removed_at is null
			`)
		).map((r) => r.id)
	);
	const kept = candidates.filter((c) => !followed.has(c.playlist.id));
	await storeCandidates(kept);
	log(`[discover] ${seeds.length} searches, ${found} playlists, ${kept.length} kept`);

	const due = await query<{ id: string; snapshotId: string }>(sql`
		select id, snapshot_id as "snapshotId"
		  from discovered_playlists
		 where id = ${anyOf(kept.map((c) => c.playlist.id))}
		   and dismissed_at is null and followed_at is null
		   and items_snapshot_id is distinct from snapshot_id
	`);
	const weight = new Map(kept.map((c) => [c.playlist.id, c.weight]));
	due.sort((a, b) => (weight.get(b.id) ?? 0) - (weight.get(a.id) ?? 0) || a.id.localeCompare(b.id));

	await db.execute(sql`
		delete from discovered_playlists
		 where last_seen_at < now() - make_interval(days => ${FORGET_AFTER_DAYS})
		   and followed_at is null and dismissed_at is null
	`);
	return { seeds: seeds.length, found, kept: kept.length, due: due.slice(0, MAX_FETCH_PER_RUN) };
}

function collect(byId: Map<string, Candidate>, p: SimplifiedPlaylist, seed: Seed): void {
	const c = byId.get(p.id);
	if (c) {
		if (!c.seeds.includes(seed.term)) {
			c.seeds.push(seed.term);
			c.weight += seed.weight;
		}
		return;
	}
	byId.set(p.id, { playlist: p, seeds: [seed.term], weight: seed.weight });
}

async function storeCandidates(candidates: Candidate[]): Promise<void> {
	if (candidates.length === 0) return;
	const rows = candidates.map(({ playlist: p, seeds }) => ({
		id: p.id,
		name: p.name,
		description: p.description || null,
		ownerId: p.owner?.id ?? '',
		ownerName: p.owner?.display_name ?? null,
		// Spotify lists the largest image first.
		imageUrl: p.images?.[0]?.url ?? null,
		snapshotId: p.snapshot_id,
		total: p.tracks?.total ?? 0,
		seeds
	}));
	await db.execute(sql`
		insert into discovered_playlists
		       (id, name, description, owner_id, owner_name, image_url, snapshot_id, total, seeds)
		select r.id, r.name, r.description, r."ownerId", r."ownerName", r."imageUrl",
		       r."snapshotId", r.total, array(select jsonb_array_elements_text(r.seeds))
		  from jsonb_to_recordset(${JSON.stringify(rows)}::jsonb)
		    as r(id text, name text, description text, "ownerId" text, "ownerName" text,
		         "imageUrl" text, "snapshotId" text, total int, seeds jsonb)
		on conflict (id) do update
		   set name = excluded.name, description = excluded.description,
		       owner_id = excluded.owner_id, owner_name = excluded.owner_name,
		       image_url = excluded.image_url, snapshot_id = excluded.snapshot_id,
		       total = excluded.total, seeds = excluded.seeds, last_seen_at = now()
	`);
}

interface StoredTrack {
	trackId: string;
	isrc: string | null;
	title: string;
	artistIds: string[];
	artistNames: string[];
}

const normalIsrc = (isrc: string | undefined) => isrc?.trim().toUpperCase() || null;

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

/**
 * Reads one playlist's tracks and replaces the stored ones, then scores it.
 * `snapshotId` is the one the search saw; the items endpoint reports none.
 * Answers false when the playlist is gone (deleted or made private), after
 * forgetting it.
 */
export async function readPlaylist(id: string, snapshotId: string): Promise<boolean> {
	const tracks: StoredTrack[] = [];
	for (let offset = 0; offset < MAX_TRACKS; offset += 100) {
		const page = await getPlaylistItemsForDiscovery(id, offset).catch((err: unknown) => {
			if (err instanceof SpotifyNotFound) return null;
			throw err;
		});
		if (!page) {
			await db.execute(sql`delete from discovered_playlists where id = ${id}`);
			return false;
		}
		for (const item of page.items) {
			const t = toStored(item);
			if (t) tracks.push(t);
		}
		if (!page.next) break;
	}

	await db.transaction(async (tx) => {
		const { rows } = await tx.execute(sql`
			update discovered_playlists
			   set items_snapshot_id = ${snapshotId}, items_fetched_at = now()
			 where id = ${id}
			returning id
		`);
		if (rows.length === 0) return; // forgotten meanwhile
		await tx.execute(sql`delete from discovered_playlist_tracks where playlist_id = ${id}`);
		if (tracks.length === 0) return;
		await tx.execute(sql`
			insert into discovered_playlist_tracks
			       (playlist_id, position, track_id, isrc, title, artist_ids, artist_names)
			select ${id}, t.position, t."trackId", t.isrc, t.title,
			       array(select jsonb_array_elements_text(t."artistIds")),
			       array(select jsonb_array_elements_text(t."artistNames"))
			  from jsonb_to_recordset(${JSON.stringify(tracks.map((t, position) => ({ ...t, position })))}::jsonb)
			    as t(position int, "trackId" text, isrc text, title text, "artistIds" jsonb, "artistNames" jsonb)
		`);
	});
	await scorePlaylists([id]);
	return true;
}
