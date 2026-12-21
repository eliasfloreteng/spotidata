import { sql } from 'drizzle-orm';
import { db, query } from '../db/index.ts';
import { textArray } from '../db/arrays.ts';
import { upsertPlaylists } from '../ingest/upsert-playlists.ts';
import { getMe } from '../ingest/upsert-users.ts';
import { canWritePlaylists, readAuthState } from '../spotify/auth.ts';
import { spotifyFetch, spotifyGet } from '../spotify/client.ts';
import { addPlaylistItems, createPlaylist, getPlaylist, PLAYLIST_ITEMS_PER_REQUEST } from '../spotify/endpoints.ts';
import { PlaylistScopeError } from '../spotify/errors.ts';
import { spotifyLink } from '../../utils/spotify-uri.ts';
import { devices, NoDevice, playContext, type Device } from './player.ts';
import { invalidateCatalog } from './version.ts';

/**
 * The morning mix ("Vakna"): what plays on the phone when the alarm is
 * stopped. An iOS Shortcut on "Alarm is stopped" opens Spotify (so the phone
 * registers as a Connect device) and calls `POST /api/sortify/morning`, which
 * rebuilds the mix, waits for the phone to show up and plays it.
 *
 * The mix is liked songs played most often, drawn at random weighted by how
 * often (so the favourites come round more, but every morning is different),
 * with a few of this week's fresh tracks spread through it after the first
 * songs. Spotify needs a playlist context to move on by itself, so it is
 * written to one private playlist, like the radio.
 */

const PLAYLIST_NAME = 'Vakna';
const PLAYLIST_DESCRIPTION = 'Morning mix, rewritten each morning: favourites + a few fresh tracks · filled by Spotidata';

/** Favourites drawn from the most-played liked songs, how many of those, and fresh tracks mixed in. */
const POOL = 400;
const FAVOURITES = 50;
const FRESH = 6;
/** Fresh tracks come after this many favourites, then every `FRESH_EVERY`. */
const FRESH_AFTER = 4;
const FRESH_EVERY = 6;
/** How long to wait for the phone to show up as a Spotify device, at most. */
const WAIT_DEFAULT_S = 40;
const WAIT_MAX_S = 55;
const POLL_MS = 2_000;

interface MorningRow {
	playlist_id: string | null;
	track_ids: string[];
	started_at: string | null;
}

async function readRow(): Promise<MorningRow | null> {
	const rows = await query<MorningRow>(sql`
		select playlist_id, track_ids, started_at::text as started_at from sortify_morning where id = 1
	`);
	return rows[0] ?? null;
}

/**
 * Liked songs with at least three full plays, the `POOL` most played, drawn
 * `FAVOURITES` at random weighted by the square root of their plays
 * (Efraimidis–Spirakis). Songs played in the last twelve hours are left out,
 * so last night's listening doesn't open the morning.
 */
async function favourites(): Promise<string[]> {
	const rows = await query<{ track_id: string }>(sql`
		with fav as (
		  select distinct on (st.canonical_track_id)
		         s.track_id, cps.completed_plays, cps.last_played_at
		    from saved_tracks s
		    join spotify_tracks st on st.id = s.track_id
		    join canonical_play_stats cps on cps.canonical_track_id = st.canonical_track_id
		   where s.removed_at is null
		     and st.is_playable is not false
		     and cps.completed_plays >= 3
		   order by st.canonical_track_id, s.added_at desc
		), pool as (
		  select track_id, completed_plays from fav
		   where last_played_at is null or last_played_at < now() - interval '12 hours'
		   order by completed_plays desc
		   limit ${POOL}
		)
		select track_id from pool
		 order by -ln(1 - random()) / sqrt(completed_plays)
		 limit ${FAVOURITES}
	`);
	return rows.map((r) => r.track_id);
}

/** A few of this week's fresh tracks not yet decided, at random. */
async function fresh(): Promise<string[]> {
	const rows = await query<{ track_id: string }>(sql`
		select o.track_id
		  from discover_fresh_offers o
		  join spotify_tracks st on st.id = o.track_id
		 where o.week = (select max(week) from discover_fresh_batches)
		   and o.skipped_at is null and o.liked_at is null
		   and not exists (select 1 from library_canonical lc where lc.canonical_track_id = st.canonical_track_id)
		 order by random()
		 limit ${FRESH}
	`);
	return rows.map((r) => r.track_id);
}

/** Favourites first, then a fresh track after every few of them. */
export function interleave(favs: string[], news: string[]): string[] {
	const out: string[] = [];
	let n = 0;
	favs.forEach((id, i) => {
		out.push(id);
		const placed = i + 1 - FRESH_AFTER;
		if (placed >= 0 && placed % FRESH_EVERY === 0 && n < news.length) out.push(news[n++]!);
	});
	return [...out, ...news.slice(n)];
}

async function buildMix(): Promise<string[]> {
	const [favs, news] = await Promise.all([favourites(), fresh()]);
	const seen = new Set<string>();
	return interleave(favs, news).filter((id) => !seen.has(id) && seen.add(id));
}

/** The Vakna playlist, created the first time (or again, if it was deleted in Spotify). */
async function ensurePlaylist(row: MorningRow | null): Promise<string> {
	if (row?.playlist_id && (await getPlaylist(row.playlist_id))) return row.playlist_id;
	const me = await getMe();
	if (!me) throw new Error('No Spotify profile stored yet — run a sync first.');
	const created = await createPlaylist(me.id, { name: PLAYLIST_NAME, description: PLAYLIST_DESCRIPTION, public: false });
	// Stored before the mirror sees the playlist, so it never counts as library or as a place to sort into.
	await db.execute(sql`
		insert into sortify_morning (id, playlist_id, track_ids) values (1, ${created.id}, '{}')
		on conflict (id) do update set playlist_id = excluded.playlist_id, track_ids = '{}', updated_at = now()
	`);
	await upsertPlaylists([created], me.id);
	invalidateCatalog();
	return created.id;
}

async function writeMix(playlistId: string, trackIds: string[]): Promise<void> {
	const uris = trackIds.map((id) => spotifyLink('track', id, 'uri'));
	await spotifyGet<{ snapshot_id: string }>(`/playlists/${playlistId}/tracks`, {
		method: 'PUT',
		body: { uris: uris.slice(0, PLAYLIST_ITEMS_PER_REQUEST) }
	});
	for (let i = PLAYLIST_ITEMS_PER_REQUEST; i < uris.length; i += PLAYLIST_ITEMS_PER_REQUEST) {
		await addPlaylistItems(playlistId, uris.slice(i, i + PLAYLIST_ITEMS_PER_REQUEST));
	}
}

/**
 * The phone to play on: the device named (by id, or a case-insensitive part
 * of its name), else a smartphone, the active one first. Never a speaker or a
 * computer unless it was named: the alarm was stopped on the phone.
 */
export function pickDevice(list: Device[], wanted: string | null): Device | null {
	if (wanted) {
		const w = wanted.toLowerCase();
		return list.find((d) => d.id === wanted) ?? list.find((d) => d.name.toLowerCase().includes(w)) ?? null;
	}
	const phones = list.filter((d) => d.type.toLowerCase() === 'smartphone');
	return phones.find((d) => d.is_active) ?? phones[0] ?? null;
}

/** Polls Spotify's device list until the phone shows up, for at most `waitS` seconds. */
async function waitForDevice(wanted: string | null, waitS: number): Promise<Device> {
	const deadline = Date.now() + waitS * 1000;
	for (;;) {
		const found = pickDevice(await devices(), wanted);
		if (found) return found;
		if (Date.now() + POLL_MS > deadline) throw new NoDevice();
		await new Promise((r) => setTimeout(r, POLL_MS));
	}
}

export interface MorningOptions {
	/** A device id or part of its name; by default the phone. */
	device: string | null;
	/** Seconds to wait for the device to appear. */
	wait?: number;
	/** Write the mix but don't play it. */
	dryRun?: boolean;
}

export interface MorningJson {
	playlist_id: string;
	playlist_url: string;
	tracks: number;
	device: { id: string; name: string } | null;
	started_at: string | null;
}

/**
 * Rebuilds the morning mix, writes it to the Vakna playlist and plays it from
 * the top on the phone, shuffle off so the order holds. The mix is built and
 * written while Spotify is still starting up on the phone.
 */
export async function startMorning({ device, wait, dryRun }: MorningOptions): Promise<MorningJson> {
	const auth = await readAuthState();
	if (!auth || auth.needsReauth || !canWritePlaylists(auth.scope)) throw new PlaylistScopeError();
	const waitS = Math.min(WAIT_MAX_S, Math.max(0, wait ?? WAIT_DEFAULT_S));

	const target = dryRun ? Promise.resolve(null) : waitForDevice(device, waitS);
	target.catch(() => {}); // awaited below; don't let it reject unobserved while the mix is written

	const trackIds = await buildMix();
	if (trackIds.length === 0) throw new Error('No liked songs with plays to build a morning mix from.');
	const row = await readRow();
	const playlistId = await ensurePlaylist(row);
	await writeMix(playlistId, trackIds);
	const [saved] = await query<{ started_at: string }>(sql`
		insert into sortify_morning (id, playlist_id, track_ids, started_at)
		values (1, ${playlistId}, ${textArray(trackIds)}, now())
		on conflict (id) do update
		   set playlist_id = excluded.playlist_id, track_ids = excluded.track_ids,
		       started_at = now(), updated_at = now()
		returning started_at::text as started_at
	`);

	const phone = await target;
	if (phone) {
		await playContext(spotifyLink('playlist', playlistId, 'uri'), spotifyLink('track', trackIds[0]!, 'uri'), phone.id);
		// Best effort: a shuffled context would start the favourites somewhere in the middle.
		await spotifyFetch('/me/player/shuffle', {
			method: 'PUT',
			query: { state: 'false', device_id: phone.id },
			retryServerErrors: false
		}).catch(() => {});
	}
	return {
		playlist_id: playlistId,
		playlist_url: spotifyLink('playlist', playlistId, 'web'),
		tracks: trackIds.length,
		device: phone ? { id: phone.id, name: phone.name } : null,
		started_at: saved?.started_at ?? null
	};
}
