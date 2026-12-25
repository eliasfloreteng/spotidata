import { sql } from 'drizzle-orm';
import { query } from '../db/index.ts';
import { eligiblePlaylists, type CatalogPlaylist } from './catalog.ts';
import { currentVersion } from './version.ts';
import { recordings as downloaded, sounds as heard } from '../engine/recordings.ts';

/**
 * The objective half of sorting: what a song is, what each playlist holds, how
 * well the two match on hard data alone, and which songs most deserve sorting.
 *
 * Everything is built in one pass over the mirror into plain values (a
 * "snapshot") and kept in memory, because a sort page asks a dozen questions
 * of the same snapshot and the build is the expensive part. It is rebuilt when
 * Sortify's own writes move `version.ts` (reading only the playlists again), when
 * a sync has landed since, or after a quarter of an hour regardless.
 *
 * The signals are what this archive knows about every song: the credited
 * artists, the original release year, the year the user first played it, and
 * the artists' Spotify genres — Spotify's only genre data, on the artist and
 * not the track. Genres are TF-IDF weighted across the library, so "pop" counts
 * for less than "italo disco".
 */

export interface SongFeatures {
	recording: string;
	song: string;
	title: string;
	/** Credited artists, the representative copy's first. */
	artistIds: string[];
	artistNames: string[];
	/** Genre → weight: the primary artist's genres strongest, a featured artist's weaker. */
	genres: Map<string, number>;
	year: number | null;
	durationMs: number;
	bpm: number | null;
	/** The Discogs styles the engine's model hears in the downloaded file, strongest first. */
	styles: string[];
	popularity: number | null;
	/** Completed plays, past 30 s. */
	plays: number;
	skips: number;
	firstHeardYear: number | null;
	/** Epoch ms of the last play's day. */
	lastPlayed: number | null;
}

export interface PlaylistProfile {
	id: string;
	name: string;
	description: string;
	size: number;
	artistCounts: Map<string, number>;
	topArtists: string[];
	genreVector: Map<string, number>;
	genreNorm: number;
	topGenres: string[];
	/** 5th–95th percentile of release years, once there are enough songs to say. */
	years: [number, number] | null;
	/** The years read as a rule (an era playlist), not just what happens to be there. */
	isEra: boolean;
	firstHeard: [number, number] | null;
	popularity: number | null;
	songKeys: Set<string>;
	recordings: Set<string>;
	samples: Array<{ title: string; artists: string; year: number | null }>;
	/** Name words that may name a genre ("disco"), for playlists too new to have a profile. */
	nameTokens: string[];
	/**
	 * The description, lower-cased with its "Not …" sentences dropped, padded
	 * with spaces: what it says belongs, to find the genres and artists it names.
	 */
	describes: string;
	/** Recording → how many of the playlist's songs have it in their Spotify radio. */
	radioIn: Map<string, number>;
	/** The mean sound of its downloaded songs (unit length), once enough of them are downloaded. */
	sound: Float32Array | null;
}

export interface ObjectiveFit {
	playlistId: string;
	score: number;
	/** Short and human: "3× Weezer", "1972–1998". */
	reasons: string[];
	/**
	 * Cosine between the song's sound and the playlist's (its songs' mean),
	 * when both have been heard: about 0 for an unrelated pair, 0.4 and up for
	 * one that sounds alike.
	 */
	sound?: number;
}

/** A sound this close to the playlist's counts as sounding like it. */
export const SOUNDS_ALIKE = 0.4;

export interface Candidate {
	song: string;
	features: SongFeatures;
	/** The copy to add and to play: the most recently liked one. */
	trackId: string;
	/** Epoch ms that copy was liked. */
	likedAt: number;
	/** Eligible playlists already holding this song. */
	inPlaylists: string[];
	/** Higher means more listened to and more left out. */
	priority: number;
	fits: ObjectiveFit[];
}

export interface Snapshot {
	profiles: PlaylistProfile[];
	profileById: Map<string, PlaylistProfile>;
	/**
	 * Every liked song, best first; filter by plays for a threshold. One never
	 * played ranks last, and is here for the reminder of newly liked songs.
	 */
	candidates: Candidate[];
	candidateBySong: Map<string, Candidate>;
	/** Owned playlist → recordings, for "is this song already there" outside the eligible set. */
	ownedMembers: Map<string, Set<string>>;
	weights: GenreWeights;
	builtAt: number;
}

export interface EngineOptions {
	/** Use Spotify's artist genres at all. Off only to measure what they add. */
	genres: boolean;
	/** Use the songs' Spotify radios. Off only to measure what they add. */
	radio: boolean;
	/** Use how the downloaded files sound. Off only to measure what it adds. */
	sound: boolean;
}

export const DEFAULT_ENGINE: EngineOptions = { genres: true, radio: true, sound: true };

// ------------------------------------------------------------- the data

/** What the playlists hold and which are sorted into: all that Sortify's own writes change. */
interface PlaylistData {
	/** Owned playlist → its recordings in playlist order. */
	members: Map<string, string[]>;
	playlists: CatalogPlaylist[];
}

/** The songs themselves, which move only with a sync or time. */
interface SongData {
	recordings: Map<string, SongFeatures>;
	/** Liked songs, newest first. */
	liked: Array<{ trackId: string; recording: string; likedAt: number }>;
	artistGenres: Map<string, string[]>;
	/** Recording → the library recordings in its Spotify radio (`song_radio_tracks`). */
	radios: Map<string, Set<string>>;
	/** Recording → how its downloaded file sounds: a unit-length embedding, centred on the library's mean. */
	sounds: Map<string, Float32Array>;
}

export type LibraryData = SongData & PlaylistData;

interface RecordingRow {
	id: string;
	song: string;
	title: string;
	year: number | null;
	popularity: number | null;
	bpm: number | null;
	plays: number;
	skips: number;
	first_heard: number | null;
	last_played: string | null;
	duration_ms: number;
	artists: string[] | null;
}

export async function loadLibrary(options: EngineOptions = DEFAULT_ENGINE): Promise<LibraryData> {
	const [songs, playlists] = await Promise.all([loadSongs(options), loadPlaylists()]);
	return { ...songs, ...playlists };
}

async function loadPlaylists(): Promise<PlaylistData> {
	const [memberRows, playlists] = await Promise.all([
		query<{ playlist_id: string; recording: string }>(sql`
			select pt.playlist_id, st.canonical_track_id as recording
			  from playlist_tracks pt
			  join playlists p on p.id = pt.playlist_id and p.is_owned and p.removed_at is null
			  join spotify_tracks st on st.id = pt.track_id
			 where st.canonical_track_id is not null
			 order by pt.playlist_id, pt.position
		`),
		eligiblePlaylists()
	]);
	const members = new Map<string, string[]>();
	for (const m of memberRows) {
		const list = members.get(m.playlist_id) ?? [];
		list.push(m.recording);
		members.set(m.playlist_id, list);
	}
	return { members, playlists };
}

async function loadSongs(options: EngineOptions): Promise<SongData> {
	// Tempo and sound only where Deckhand has the file and analysed it (engine/recordings.ts).
	const [rec, soundsView] = await Promise.all([downloaded(), heard()]);
	const [recordingRows, artistRows, likedRows, radioRows, soundRows] = await Promise.all([
		query<RecordingRow>(sql`
			select ct.id,
			       spotidata.sortify_song_key(ct.title, ct.id, ct.primary_artist_id) as song,
			       ct.title,
			       extract(year from ct.earliest_release_date)::int as year,
			       ct.max_popularity::int as popularity,
			       round(r.bpm)::int as bpm,
			       coalesce(cps.completed_plays, 0)::int as plays,
			       coalesce(cps.skips, 0)::int as skips,
			       extract(year from cps.first_played_at at time zone 'UTC')::int as first_heard,
			       to_char(cps.last_played_at at time zone 'UTC', 'YYYY-MM-DD') as last_played,
			       ct.duration_ms,
			       (select array_agg(cta.artist_id order by cta.on_representative desc, cta.position)
			          from canonical_track_artists cta
			         where cta.canonical_track_id = ct.id) as artists
			  from library_canonical lc
			  join canonical_tracks ct on ct.id = lc.canonical_track_id
			  left join ${rec} r on r.isrc = upper(ct.isrc)
			  left join canonical_play_stats cps on cps.canonical_track_id = ct.id
		`),
		query<{ id: string; name: string; genres: string[] | null }>(sql`
			select a.id, a.name,
			       (select array_agg(ag.genre order by ag.genre) from artist_genres ag where ag.artist_id = a.id) as genres
			  from artists a
			 where a.id in (
			   select cta.artist_id
			     from canonical_track_artists cta
			     join library_canonical lc on lc.canonical_track_id = cta.canonical_track_id)
		`),
		query<{ track_id: string; recording: string; liked_at: number }>(sql`
			select s.track_id, st.canonical_track_id as recording,
			       (extract(epoch from s.added_at) * 1000)::bigint as liked_at
			  from saved_tracks s
			  join spotify_tracks st on st.id = s.track_id
			 where s.removed_at is null and st.canonical_track_id is not null
			 order by s.added_at desc, s.track_id
		`),
		// A radio is fetched for one Spotify copy of a recording; its tracks are
		// matched to the library by Spotify id, else by ISRC where the catalog has
		// no recording for that id. Most rows match neither, so they are dropped by
		// joining the library's few tracks first (`linked`), before anything is
		// looked up in the whole catalog.
		options.radio
			? query<{ seed: string; recording: string }>(sql`
				with lib as materialized (
				  select st.id, st.canonical_track_id as recording
				    from library_canonical lc
				    join spotify_tracks st on st.canonical_track_id = lc.canonical_track_id
				), linked as materialized (
				  select srt.seed_track_id, srt.track_id, t.recording as by_id, ct.id as by_isrc
				    from song_radio_tracks srt
				    left join lib t on t.id = srt.track_id
				    left join (canonical_tracks ct join library_canonical lc on lc.canonical_track_id = ct.id)
				      on ct.isrc = srt.isrc
				   where t.id is not null or ct.id is not null
				)
				select distinct s.recording as seed, coalesce(l.by_id, l.by_isrc) as recording
				  from linked l
				  join lib s on s.id = l.seed_track_id
				 where coalesce(l.by_id, l.by_isrc) <> s.recording
				   and (l.by_id is not null or not exists (
				     select 1 from spotify_tracks rt
				      where rt.id = l.track_id and rt.canonical_track_id is not null))
			`)
			: Promise.resolve([]),
		options.sound
			? query<{ id: string; embedding: number[]; styles: Record<string, number> }>(sql`
				select lc.canonical_track_id as id, s.embedding, s.styles
				  from library_canonical lc
				  join canonical_tracks ct on ct.id = lc.canonical_track_id
				  join ${soundsView} s on s.isrc = upper(ct.isrc)
			`)
			: Promise.resolve([])
	]);
	const styles = new Map(
		soundRows.map((r) => [
			r.id,
			Object.entries(r.styles)
				.filter(([, p]) => p >= 0.1)
				.sort((a, b) => b[1] - a[1])
				.slice(0, 3)
				.map(([name]) => name.split('---').pop() ?? name)
		])
	);

	const names = new Map<string, string>();
	const artistGenres = new Map<string, string[]>();
	for (const a of artistRows) {
		names.set(a.id, a.name);
		artistGenres.set(a.id, options.genres ? (a.genres ?? []) : []);
	}

	const recordings = new Map<string, SongFeatures>();
	for (const r of recordingRows) {
		const ids = r.artists ?? [];
		const genres = new Map<string, number>();
		ids.slice(0, 2).forEach((id, i) => {
			for (const g of artistGenres.get(id) ?? []) {
				genres.set(g, Math.max(genres.get(g) ?? 0, i === 0 ? 0.6 : 0.3));
			}
		});
		recordings.set(r.id, {
			recording: r.id,
			song: r.song,
			title: r.title,
			artistIds: ids,
			artistNames: ids.map((id) => names.get(id) ?? ''),
			genres,
			year: r.year,
			durationMs: r.duration_ms,
			bpm: r.bpm,
			styles: styles.get(r.id) ?? [],
			popularity: r.popularity,
			plays: r.plays,
			skips: r.skips,
			firstHeardYear: r.first_heard,
			lastPlayed: r.last_played ? Date.parse(`${r.last_played}T00:00:00Z`) : null
		});
	}

	const radios = new Map<string, Set<string>>();
	for (const r of radioRows) {
		const set = radios.get(r.seed) ?? new Set<string>();
		set.add(r.recording);
		radios.set(r.seed, set);
	}

	return {
		recordings,
		liked: likedRows.map((l) => ({ trackId: l.track_id, recording: l.recording, likedAt: l.liked_at })),
		artistGenres,
		radios,
		sounds: centreSounds(new Map(soundRows.map((r) => [r.id, Float32Array.from(r.embedding)])))
	};
}

/** Unit length, in place. */
function normalise(v: Float32Array): Float32Array {
	let n = 0;
	for (const x of v) n += x * x;
	n = Math.sqrt(n);
	if (n > 0) for (let i = 0; i < v.length; i++) v[i]! /= n;
	return v;
}

/**
 * Embeddings as the sorter compares them: centred on the mean of them all, so
 * what every song shares (it is music) drops out and the cosine between two
 * songs says how they differ, then made unit length.
 */
export function centreSounds(raw: Map<string, Float32Array>): Map<string, Float32Array> {
	const first = raw.values().next().value;
	if (!first) return new Map();
	const mean = new Float32Array(first.length);
	for (const v of raw.values()) for (let i = 0; i < mean.length; i++) mean[i]! += v[i]! / raw.size;
	const out = new Map<string, Float32Array>();
	for (const [id, v] of raw) out.set(id, normalise(v.map((x, i) => x - mean[i]!)));
	return out;
}

const dot = (a: Float32Array, b: Float32Array) => {
	let s = 0;
	for (let i = 0; i < a.length; i++) s += a[i]! * b[i]!;
	return s;
};

// ------------------------------------------------------------- genres

/** Inverse document frequency of each genre across the library's recordings. */
export class GenreWeights {
	readonly #idf = new Map<string, number>();
	readonly #fallback: number;

	constructor(recordings: Iterable<SongFeatures>) {
		const df = new Map<string, number>();
		let n = 0;
		for (const r of recordings) {
			n++;
			for (const g of r.genres.keys()) df.set(g, (df.get(g) ?? 0) + 1);
		}
		n = Math.max(n, 1);
		for (const [g, count] of df) this.#idf.set(g, Math.log(n / (1 + count)));
		this.#fallback = Math.log(n);
	}

	vector(song: SongFeatures): Map<string, number> {
		const v = new Map<string, number>();
		for (const [g, w] of song.genres) v.set(g, w * (this.#idf.get(g) ?? this.#fallback));
		return v;
	}
}

// ------------------------------------------------------------- profiles

const STOPWORDS = new Set([
	'the', 'and', 'och', 'med', 'music', 'songs', 'låtar', 'mix', 'playlist', 'elias', 'my', 'for'
]);

function nameTokens(name: string): string[] {
	return name
		.toLowerCase()
		.split(/[^\p{L}]+/u)
		.filter((t) => t.length >= 3 && !STOPWORDS.has(t));
}

/** Lower case, words separated by single spaces, so "Trip-hop" reads as "trip hop". */
const plain = (text: string) => text.toLowerCase().replace(/[^\p{L}\p{N}$&']+/gu, ' ').trim();

/** What a description says belongs: every sentence but those saying what does not. */
function describes(description: string): string {
	const kept = description
		.split(/(?<=[.!?])\s+/)
		.filter((sentence) => !/^(not|nothing|never|no)\b/i.test(sentence.trim()));
	return ` ${plain(kept.join(' '))} `;
}

function range(values: number[], min: number, low: number, high: number): [number, number] | null {
	if (values.length < min) return null;
	const s = [...values].sort((a, b) => a - b);
	return [s[Math.floor((s.length - 1) * low)]!, s[Math.floor((s.length - 1) * high)]!];
}

const byCountThenName = <K extends string>(a: [K, number], b: [K, number]) =>
	b[1] - a[1] || (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0);

export function buildProfile(
	playlist: CatalogPlaylist,
	members: SongFeatures[],
	weights: GenreWeights,
	radios: Map<string, Set<string>> = new Map(),
	sounds: Map<string, Float32Array> = new Map()
): PlaylistProfile {
	const seen = new Set<string>();
	const unique = members.filter((m) => !seen.has(m.song) && seen.add(m.song));

	const radioIn = new Map<string, number>();
	for (const m of unique) for (const r of radios.get(m.recording) ?? []) radioIn.set(r, (radioIn.get(r) ?? 0) + 1);

	const withSound = unique.map((m) => sounds.get(m.recording)).filter((v): v is Float32Array => v !== undefined);
	let sound: Float32Array | null = null;
	if (withSound.length >= 5) {
		sound = new Float32Array(withSound[0]!.length);
		for (const v of withSound) for (let i = 0; i < sound.length; i++) sound[i]! += v[i]!;
		normalise(sound);
	}

	const artistCounts = new Map<string, number>();
	const artistNames = new Map<string, string>();
	const vector = new Map<string, number>();
	const years: number[] = [];
	const heard: number[] = [];
	const pops: number[] = [];
	for (const m of unique) {
		[...new Set(m.artistIds)].slice(0, 4).forEach((a) => artistCounts.set(a, (artistCounts.get(a) ?? 0) + 1));
		m.artistIds.forEach((a, i) => artistNames.set(a, m.artistNames[i] ?? ''));
		for (const [g, w] of weights.vector(m)) vector.set(g, (vector.get(g) ?? 0) + w);
		if (m.year !== null) years.push(m.year);
		if (m.firstHeardYear !== null) heard.push(m.firstHeardYear);
		if (m.popularity !== null) pops.push(m.popularity);
	}

	const yearRange = range(years, 5, 0.05, 0.95);
	// The most played songs show the core and the latest additions where it is
	// heading; interleaved, so any prefix of the samples shows both.
	const byPlays = [...unique].sort((a, b) => b.plays - a.plays).slice(0, 12);
	const recent = [...unique].reverse().slice(0, 12);
	const sampled = new Set<string>();
	const samples: PlaylistProfile['samples'] = [];
	for (let i = 0; i < Math.min(byPlays.length, recent.length); i++) {
		for (const s of [byPlays[i]!, recent[i]!]) {
			if (sampled.has(s.song) || samples.length >= 24) continue;
			sampled.add(s.song);
			samples.push({ title: s.title, artists: s.artistNames.slice(0, 2).join(', '), year: s.year });
		}
	}

	return {
		id: playlist.id,
		name: playlist.name.trim(),
		description: playlist.description.trim(),
		size: unique.length,
		artistCounts,
		topArtists: [...artistCounts.entries()]
			.sort(byCountThenName)
			.slice(0, 5)
			.map(([a]) => artistNames.get(a) ?? '')
			.filter(Boolean),
		genreVector: vector,
		genreNorm: Math.sqrt([...vector.values()].reduce((s, w) => s + w * w, 0)),
		topGenres: [...vector.entries()].sort((a, b) => b[1] - a[1]).slice(0, 6).map(([g]) => g),
		years: yearRange,
		isEra: yearRange !== null && yearRange[1] - yearRange[0] <= 30,
		firstHeard: range(heard, 5, 0.1, 0.9),
		popularity: pops.length >= 5 ? [...pops].sort((a, b) => a - b)[Math.floor(pops.length / 2)]! : null,
		songKeys: new Set(members.map((m) => m.song)),
		recordings: new Set(members.map((m) => m.recording)),
		samples,
		nameTokens: nameTokens(playlist.name),
		describes: describes(playlist.description),
		radioIn,
		sound
	};
}

export const profileContains = (p: PlaylistProfile, s: SongFeatures) =>
	p.recordings.has(s.recording) || p.songKeys.has(s.song);

// ------------------------------------------------------------- fitting

/**
 * How well a song matches each playlist on hard data, best first; playlists
 * already holding it are skipped. Shared artists, genre similarity and the
 * songs' Spotify radios carry the score; an era playlist adds or subtracts for
 * the year; a name that reads like one of the song's genres lifts a playlist
 * too young to have a profile.
 */
export function fitsFor(
	song: SongFeatures,
	profiles: PlaylistProfile[],
	weights: GenreWeights,
	radio: Set<string> = new Set(),
	sound?: Float32Array
): ObjectiveFit[] {
	const vector = weights.vector(song);
	const norm = Math.sqrt([...vector.values()].reduce((s, w) => s + w * w, 0));
	const words = new Set([...song.genres.keys()].flatMap((g) => g.split(/[^\p{L}]+/u).filter(Boolean)));
	const out: ObjectiveFit[] = [];
	for (const p of profiles) {
		if (profileContains(p, song)) continue;
		const reasons: string[] = [];

		let shared = 0;
		let sharedName = '';
		song.artistIds.forEach((a, i) => {
			const c = p.artistCounts.get(a) ?? 0;
			if (c > shared) {
				shared = c;
				sharedName = song.artistNames[i] ?? '';
			}
		});
		const artist = shared > 0 ? Math.min(1, 0.5 + shared / 6) : 0;
		if (shared > 0) reasons.push(sharedName ? `${shared}× ${sharedName}` : `${shared}× same artist`);

		let genre = 0;
		if (norm > 0 && p.genreNorm > 0) {
			let dot = 0;
			for (const [g, w] of vector) dot += w * (p.genreVector.get(g) ?? 0);
			genre = dot / (norm * p.genreNorm);
		}

		let era = 0;
		if (p.isEra && p.years && song.year !== null) {
			const [lo, hi] = p.years;
			const inside = song.year >= lo - 2 && song.year <= hi + 2;
			era = inside ? 0.15 : -0.3;
			reasons.push(inside ? `${lo}–${hi}` : `outside ${lo}–${hi}`);
		}

		let name = 0;
		if (p.nameTokens.some((t) => [...words].some((w) => w === t || (t.length >= 5 && w.startsWith(t))))) {
			name = p.size < 15 ? 0.35 : 0.1;
			if (p.size < 15) reasons.push('matches the name');
		}

		// The description's own words: a genre of the song it names, or one of
		// the song's artists among its examples. Worth most where the playlist is
		// too small to have a profile, and the description is all there is.
		let described = 0;
		if (p.describes.length > 2) {
			const genreNamed = [...song.genres.keys()].some((g) => p.describes.includes(` ${plain(g)} `));
			const artistNamed = song.artistNames.find((a) => a.length >= 3 && p.describes.includes(` ${plain(a)} `));
			const small = p.size < 15;
			if (artistNamed) {
				described += small ? 0.4 : 0.15;
				if (shared === 0) reasons.push(`${artistNamed} in the description`);
			}
			if (genreNamed) {
				described += small ? 0.35 : 0.1;
				if (small && !artistNamed) reasons.push('matches the description');
			}
		}

		// Spotify's radio for a song is fifty songs listeners play around it. The
		// links run both ways: songs here in the song's radio, and songs here
		// whose radio has it. Counted, not normalised by size: a big playlist that
		// the radios keep pointing into is where the song most likely belongs.
		let links = p.radioIn.get(song.recording) ?? 0;
		for (const r of radio) if (p.recordings.has(r)) links++;
		const radioFit = 1 - Math.exp(-links / 4);
		if (links > 0) reasons.push(`${links} radio ${links === 1 ? 'link' : 'links'}`);

		// How alike the song and the playlist's songs sound (sound.rs, compared
		// by cosine). Not in the score: across playlists it pulls a song toward
		// any that sounds like it (recall@3 0.81 → 0.59 at full weight). Only the
		// fill list, ranking songs for one playlist, uses it (sort.ts).
		const similar = sound && p.sound ? dot(sound, p.sound) : undefined;

		const score = 0.55 * genre + 0.45 * artist + era + name + described + 0.8 * radioFit;
		if (score > 0.08) {
			if (similar !== undefined && similar >= SOUNDS_ALIKE) reasons.push('sounds like it');
			out.push({ playlistId: p.id, score, reasons, sound: similar });
		}
	}
		return out.sort((a, b) => b.score - a.score);
}

// ------------------------------------------------------------- the snapshot

export interface BuildInput {
	data: LibraryData;
	/** Recordings to leave out of every profile — the held-out songs of a recall test. */
	holdOut?: Set<string>;
}

export function buildSnapshot({ data, holdOut }: BuildInput): Snapshot {
	const weights = new GenreWeights(data.recordings.values());
	const profiles = data.playlists.map((playlist) => {
		const members = (data.members.get(playlist.id) ?? [])
			.filter((r) => !holdOut?.has(r))
			.map((r) => data.recordings.get(r))
			.filter((m): m is SongFeatures => m !== undefined);
		return buildProfile(playlist, members, weights, data.radios, data.sounds);
	});

	const ownedMembers = new Map<string, Set<string>>();
	for (const [id, recs] of data.members) ownedMembers.set(id, new Set(recs));

	// Liked songs newest first, so the representative copy of a song is the latest one liked.
	const groups = new Map<string, Array<{ trackId: string; likedAt: number; features: SongFeatures }>>();
	for (const l of data.liked) {
		const features = data.recordings.get(l.recording);
		if (!features) continue;
		const list = groups.get(features.song) ?? [];
		list.push({ trackId: l.trackId, likedAt: l.likedAt, features });
		groups.set(features.song, list);
	}

	const now = Date.now();
	const candidates: Candidate[] = [];
	for (const [song, copies] of groups) {
		const rep = copies[0]!;
		const seen = new Set<string>();
		const distinct = copies.map((c) => c.features).filter((f) => !seen.has(f.recording) && seen.add(f.recording));
		const plays = distinct.reduce((s, f) => s + f.plays, 0);
		const skips = distinct.reduce((s, f) => s + f.skips, 0);
		const lastPlayed = Math.max(...distinct.map((f) => f.lastPlayed ?? -Infinity));
		const holding = profiles.filter((p) => distinct.some((f) => profileContains(p, f)));

		const months = Number.isFinite(lastPlayed) ? (now - lastPlayed) / (30 * 86_400_000) : 36;
		const recency = 0.4 + 0.6 * Math.exp(-months / 24);
		const skipFactor = plays > 0 ? plays / (plays + 0.5 * skips) : 0;
		const care = Math.log2(1 + plays) * recency * skipFactor;
		const leftOut = [1, 0.3, 0.12, 0.05][Math.min(holding.length, 3)]!;

		const open = profiles.filter((p) => !distinct.some((f) => profileContains(p, f)));
		candidates.push({
			song,
			features: { ...rep.features, plays, skips },
			trackId: rep.trackId,
			likedAt: rep.likedAt,
			inPlaylists: holding.map((p) => p.id),
			priority: care * leftOut,
			fits: fitsFor(
				rep.features,
				open,
				weights,
				data.radios.get(rep.features.recording),
				data.sounds.get(rep.features.recording)
			).slice(0, 16)
		});
	}
	candidates.sort((a, b) => b.priority - a.priority);

	return {
		profiles,
		profileById: new Map(profiles.map((p) => [p.id, p])),
		candidates,
		candidateBySong: new Map(candidates.map((c) => [c.song, c])),
		ownedMembers,
		weights,
		builtAt: now
	};
}

// ------------------------------------------------------------- caching

const MAX_AGE_MS = 15 * 60_000;
let cached: { snapshot: Snapshot; key: string; songs: Songs } | null = null;
/** The build started last, with the key it was read under. */
let building: { key: string; snapshot: Promise<Snapshot> } | null = null;

/**
 * The songs are most of a load and Sortify's own writes don't change them, so
 * they outlive the snapshot: a rebuild after a write reads only the playlists.
 */
interface Songs {
	key: string;
	loadedAt: number;
	data: Promise<SongData>;
}
let songs: Songs | null = null;

/** Moves when a sync lands or the liked songs change behind Sortify's back. */
async function mirrorKey(): Promise<string> {
	const rows = await query<{ key: string }>(sql`
		select concat_ws('|',
		  (select max(finished_at)::text from sync_runs),
		  (select count(*) from saved_tracks where removed_at is null)) as key
	`);
	return rows[0]?.key ?? '';
}

const isFresh = (s: Songs) => Date.now() - s.loadedAt < MAX_AGE_MS;

function songsAt(key: string): Songs {
	if (songs?.key === key && isFresh(songs)) return songs;
	const loading: Songs = { key, loadedAt: Date.now(), data: loadSongs(DEFAULT_ENGINE) };
	songs = loading;
	loading.data.catch(() => {
		if (songs === loading) songs = null;
	});
	return loading;
}

export async function getSnapshot(): Promise<Snapshot> {
	// Taken before anything is read, so a write during the build moves past it.
	const version = currentVersion();
	const mirror = await mirrorKey();
	const key = `${mirror}|${version}`;
	if (cached && cached.key === key && isFresh(cached.songs)) return cached.snapshot;
	// Joined only under the same key: a build that began before Sortify's own
	// write may have read the playlists without it.
	if (building?.key === key) return building.snapshot;
	const from = songsAt(mirror);
	const build = {
		key,
		snapshot: Promise.all([from.data, loadPlaylists()]).then(([loaded, playlists]) =>
			buildSnapshot({ data: { ...loaded, ...playlists } })
		)
	};
	building = build;
	try {
		const snapshot = await build.snapshot;
		// One that a newer build has overtaken is for its own callers only.
		if (building === build) cached = { snapshot, key, songs: from };
		return snapshot;
	} finally {
		if (building === build) building = null;
	}
}
