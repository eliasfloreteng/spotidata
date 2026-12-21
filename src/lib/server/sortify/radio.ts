import { sql } from 'drizzle-orm';
import { db, query } from '../db/index.ts';
import { textArray } from '../db/arrays.ts';
import { upsertPlaylists } from '../ingest/upsert-playlists.ts';
import { getMe } from '../ingest/upsert-users.ts';
import { canWritePlaylists, readAuthState } from '../spotify/auth.ts';
import { spotifyGet } from '../spotify/client.ts';
import {
	addPlaylistItems,
	createPlaylist,
	getPlaylist,
	PLAYLIST_ITEMS_PER_REQUEST
} from '../spotify/endpoints.ts';
import { PlaylistScopeError } from '../spotify/errors.ts';
import { spotifyLink } from '../../utils/spotify-uri.ts';
import { readCards } from './ai.ts';
import { INBOX_DAYS } from './inbox.ts';
import { playContext } from './player.ts';
import { context, render, type CandidateJson, type SuggestionJson } from './sort.ts';
import { feedJson, tracksByIds, type SortifyTrack } from './tracks.ts';
import { invalidateCatalog } from './version.ts';
import type { Candidate } from './engine.ts';

/**
 * Sortify's radio: what the phone listens through on the go, played by Spotify
 * as one playlist so it moves on by itself while the app is suspended.
 *
 * The queue mixes three parts: the week's fresh tracks, the songs liked in the
 * last month that sit in no eligible playlist, and the backlog (liked songs
 * played at least twice, the most played and most left out first), each spread
 * evenly over the whole queue (`mix`). It is written to one private playlist
 * each time the radio starts, unless it has not changed.
 * Each song carries what the app needs to file it with one tap: its
 * suggestions, best first.
 */

const PLAYLIST_NAME = 'Sortify · Radio';
const PLAYLIST_DESCRIPTION = 'What Sortify is playing through: fresh tracks and songs to sort · filled by Spotidata';

/** How many songs each part of the queue contributes at most. */
const LIMITS = { fresh: 50, new: 40, backlog: 60 } as const;
/** The backlog's play threshold, as the sort queue's default. */
const BACKLOG_MIN_PLAYS = 2;
const DAY_MS = 86_400_000;

export type RadioKind = 'fresh' | 'new' | 'backlog';

export interface RadioItem {
	kind: RadioKind;
	/** The song key: the sort queue's for liked songs, the track's own for fresh ones. */
	song: string;
	track: SortifyTrack;
	/** Liked songs: the sort engine's suggestions, best first. */
	suggestions?: SuggestionJson[];
	/** Fresh songs: the card suggestions, when the model has answered for it already. */
	card?: { playlists: string[]; ideas: string[] };
	/** Already decided: liked, turned down or filed since the queue was written. */
	done: boolean;
}

export interface RadioJson {
	playlist_id: string | null;
	started_at: string | null;
	items: RadioItem[];
}

interface RadioRow {
	playlist_id: string | null;
	track_ids: string[];
	started_at: string | null;
}

async function readRow(): Promise<RadioRow | null> {
	const rows = await query<RadioRow>(sql`
		select playlist_id, track_ids, started_at::text as started_at from sortify_radio where id = 1
	`);
	return rows[0] ?? null;
}

// --------------------------------------------------------------- the queue

function take(kind: Exclude<RadioKind, 'fresh'>, list: Candidate[], seen: Set<string>): Candidate[] {
	const out = list.filter((c) => !seen.has(c.song)).slice(0, LIMITS[kind]);
	for (const c of out) seen.add(c.song);
	return out;
}

const candidateItem = (kind: RadioKind, c: CandidateJson, done = false): RadioItem => ({
	kind,
	song: c.song,
	track: c.track,
	suggestions: c.suggestions,
	done
});

async function freshItems(): Promise<RadioItem[]> {
	const tracks = (JSON.parse(await feedJson({ kind: 'discover' })) as SortifyTrack[]).slice(0, LIMITS.fresh);
	const cards = await readCards(tracks.map((t) => t.id));
	return tracks.map((t): RadioItem => ({ kind: 'fresh', song: t.song, track: t, card: cards.get(t.id), done: false }));
}

/**
 * The parts woven into one queue, each spread evenly over all of it: a song's
 * place is how far through its own part it is, so 50 fresh, 40 new and 60
 * backlog songs come out about one of each in turn, every part still best
 * first, and a short part is spread thin rather than played out at the top.
 * Ties go to the earlier part, so the queue opens with the first of each.
 */
export function mix<T>(parts: T[][]): T[] {
	return parts
		.flatMap((part, p) => part.map((item, i) => ({ item, p, at: i / part.length })))
		.sort((a, b) => a.at - b.at || a.p - b.p)
		.map((x) => x.item);
}

/** The queue as it would be written now, its parts mixed. */
async function buildQueue(): Promise<RadioItem[]> {
	const [fresh, ctx] = await Promise.all([freshItems(), context(1)]);
	const seen = new Set(fresh.map((f) => f.song));
	const open = (c: Candidate) => c.inPlaylists.length === 0 && !ctx.decisions.reviewed.has(c.song);

	const since = Date.now() - INBOX_DAYS * DAY_MS;
	const newly = take(
		'new',
		ctx.snapshot.candidates.filter((c) => c.likedAt >= since && open(c)).sort((a, b) => b.likedAt - a.likedAt),
		seen
	);
	// The sort queue's ranking (most played, played lately, rarely skipped), less what is filed already.
	const backlog = take(
		'backlog',
		ctx.snapshot.candidates
			.filter((c) => c.features.plays >= BACKLOG_MIN_PLAYS && open(c))
			.sort((a, b) => b.priority - a.priority),
		seen
	);
	const [newJson, backlogJson] = await Promise.all([render(ctx, newly), render(ctx, backlog)]);
	return mix([
		fresh,
		newJson.map((c) => candidateItem('new', c)),
		backlogJson.map((c) => candidateItem('backlog', c))
	]);
}

/**
 * The queue as written to the playlist, each song as it stands now: what was
 * decided since it was written is `done`, so the app can skip past it. Before
 * the radio has ever started (`started_at` null), the queue it would write.
 */
export async function radioState(): Promise<RadioJson> {
	const row = await readRow();
	if (!row?.playlist_id || row.track_ids.length === 0) {
		// Never started: what starting would play, so the app can show it. Nothing is written.
		return { playlist_id: row?.playlist_id ?? null, started_at: null, items: await buildQueue() };
	}
	return { playlist_id: row.playlist_id, started_at: row.started_at, items: await describe(row.track_ids) };
}

/** Radio items for the tracks of a written queue, in its order. */
export async function describe(trackIds: string[]): Promise<RadioItem[]> {
	const [ctx, tracks, offers, cards] = await Promise.all([
		context(1),
		tracksByIds(trackIds),
		query<{ track_id: string; done: boolean }>(sql`
			select track_id, (skipped_at is not null or liked_at is not null) as done
			  from discover_fresh_offers where track_id = any(${textArray(trackIds)})
		`),
		readCards(trackIds)
	]);
	const offered = new Map(offers.map((o) => [o.track_id, o.done]));
	const bySong = new Map<string, Candidate>();
	for (const c of ctx.snapshot.candidates) bySong.set(c.song, c);
	const since = Date.now() - INBOX_DAYS * DAY_MS;

	const candidates = tracks.map((t) => bySong.get(t.song)).filter((c): c is Candidate => c !== undefined);
	const rendered = new Map((await render(ctx, candidates)).map((c) => [c.song, c]));

	return tracks.map((t): RadioItem => {
		const c = rendered.get(t.song);
		const candidate = bySong.get(t.song);
		if (c && candidate) {
			const done = candidate.inPlaylists.length > 0 || ctx.decisions.reviewed.has(c.song);
			return candidateItem(candidate.likedAt >= since ? 'new' : 'backlog', c, done);
		}
		// Not a liked song: a fresh track, done once liked or turned down.
		return { kind: 'fresh', song: t.song, track: t, card: cards.get(t.id), done: offered.get(t.id) ?? false };
	});
}

// --------------------------------------------------------------- the playlist

/** The radio playlist, created the first time (or again, if it was deleted in Spotify). */
async function ensurePlaylist(row: RadioRow | null): Promise<string> {
	if (row?.playlist_id && (await getPlaylist(row.playlist_id))) return row.playlist_id;
	const me = await getMe();
	if (!me) throw new Error('No Spotify profile stored yet — run a sync first.');
	const created = await createPlaylist(me.id, { name: PLAYLIST_NAME, description: PLAYLIST_DESCRIPTION, public: false });
	// Stored before the mirror sees the playlist, so it never counts as library or as a place to sort into.
	await db.execute(sql`
		insert into sortify_radio (id, playlist_id, track_ids) values (1, ${created.id}, '{}')
		on conflict (id) do update set playlist_id = excluded.playlist_id, track_ids = '{}', updated_at = now()
	`);
	await upsertPlaylists([created], me.id);
	invalidateCatalog();
	return created.id;
}

/** Replaces what the playlist holds: the first hundred in one request, then appended. */
async function writeQueue(playlistId: string, trackIds: string[]): Promise<void> {
	const uris = trackIds.map((id) => spotifyLink('track', id, 'uri'));
	await spotifyGet<{ snapshot_id: string }>(`/playlists/${playlistId}/tracks`, {
		method: 'PUT',
		body: { uris: uris.slice(0, PLAYLIST_ITEMS_PER_REQUEST) }
	});
	for (let i = PLAYLIST_ITEMS_PER_REQUEST; i < uris.length; i += PLAYLIST_ITEMS_PER_REQUEST) {
		await addPlaylistItems(playlistId, uris.slice(i, i + PLAYLIST_ITEMS_PER_REQUEST));
	}
}

const sameList = (a: string[], b: string[]) => a.length === b.length && a.every((x, i) => x === b[i]);

export interface StartOptions {
	/** The Spotify Connect device to play on; the app always names one. */
	device: string | null;
	/** Start here instead of at the top of the queue (a song in it). */
	track?: string;
}

/**
 * Rebuilds the queue, writes it to the radio playlist if it changed, and
 * plays it from the top (or from `track`). Answers the queue as written.
 */
export async function startRadio({ device, track }: StartOptions): Promise<RadioJson> {
	const auth = await readAuthState();
	if (!auth || auth.needsReauth || !canWritePlaylists(auth.scope)) throw new PlaylistScopeError();

	const items = await buildQueue();
	if (items.length === 0) return { playlist_id: (await readRow())?.playlist_id ?? null, started_at: null, items: [] };
	const trackIds = items.map((i) => i.track.id);

	const row = await readRow();
	const playlistId = await ensurePlaylist(row);
	const current = row?.playlist_id === playlistId ? row.track_ids : [];
	if (!sameList(current, trackIds)) await writeQueue(playlistId, trackIds);
	const [saved] = await query<{ started_at: string }>(sql`
		insert into sortify_radio (id, playlist_id, track_ids, started_at)
		values (1, ${playlistId}, ${textArray(trackIds)}, now())
		on conflict (id) do update
		   set playlist_id = excluded.playlist_id, track_ids = excluded.track_ids,
		       started_at = now(), updated_at = now()
		returning started_at::text as started_at
	`);

	const start = track && trackIds.includes(track) ? track : trackIds[0]!;
	await playContext(spotifyLink('playlist', playlistId, 'uri'), spotifyLink('track', start, 'uri'), device);
	return { playlist_id: playlistId, started_at: saved?.started_at ?? null, items };
}

/** Plays the written queue from one of its songs, without rewriting it. */
export async function playFrom(track: string, device: string | null): Promise<boolean> {
	const row = await readRow();
	if (!row?.playlist_id || !row.track_ids.includes(track)) return false;
	await playContext(spotifyLink('playlist', row.playlist_id, 'uri'), spotifyLink('track', track, 'uri'), device);
	return true;
}

/** The radio playlist's id, for telling whether Spotify is playing it. */
export async function radioPlaylistId(): Promise<string | null> {
	return (await readRow())?.playlist_id ?? null;
}
