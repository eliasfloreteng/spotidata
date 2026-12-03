import { sql, type SQL } from 'drizzle-orm';
import { query } from '../db/index.ts';
import { exclusionByName } from '../sortify/catalog.ts';

/**
 * What to search for to find playlists like the library.
 *
 * Spotify's playlist search matches a playlist's name and description, and a
 * curated playlist's description is where its curator lists the artists it is
 * built on ("Lane 8, Ben Böhmer, Yotto and more"). So the terms are artists:
 * the ones the library holds most of, the ones most added in the last two
 * years (taste moves, and the all-time list is mostly what it used to be), and
 * the ones played most this past year. Each artist's page is read too
 * (`discover.ts`), for Spotify's own playlists, which search cannot see.
 * (Pairs of top artists were tried and dropped: in a library this mixed, two
 * neighbours in the ranking rarely share a playlist.) The names of the user's
 * own playlists add the genre words ("Melodic techno", "Upbeat house") that
 * artists alone miss, once the monthly playlists and the private ones
 * ("Set 03", "Elias Låtar") are left out.
 *
 * Artists carry no genres in the archive (Spotify stopped serving them), so
 * names are the only handle there is. Search ranks by relevance, not overlap,
 * so the terms decide what can be found and the scoring decides what is good.
 */

export interface Seed {
	term: string;
	kind: 'artist' | 'recent' | 'played' | 'playlist';
	/** An artist seed's Spotify id, for its page. */
	artistId?: string;
	/** How much a playlist found by it is worth fetching first. */
	weight: number;
}

const LIBRARY_ARTISTS = 25;
const RECENT_ARTISTS = 30;
const RECENT_YEARS = 2;
const PLAYED_ARTISTS = 25;
/** One search each; the whole run spends this plus the playlists it reads. */
export const MAX_SEEDS = 100;

const WEIGHT: Record<Seed['kind'], number> = { artist: 1, recent: 1.2, played: 1, playlist: 0.7 };

/** Names of own playlists that say something about a sound rather than a person or a date. */
export function isGenreish(name: string): boolean {
	const n = name.trim();
	if (n.length < 4 || !/\p{L}{3}/u.test(n)) return false;
	if (exclusionByName(n)) return false;
	return !/\b(elias|set \d+|saved|playlist|radio|top songs|liked|intro|outro|mp3s?)\b/i.test(n);
}

export async function discoverySeeds(): Promise<Seed[]> {
	const topArtists = (since: SQL, limit: number) =>
		query<{ id: string; name: string }>(sql`
			select a.id, a.name
			  from library_canonical lc
			  join canonical_track_artists cta on cta.canonical_track_id = lc.canonical_track_id
			  join artists a on a.id = cta.artist_id
			 where cta.on_representative and ${since}
			 group by a.id, a.name
			 order by count(distinct lc.canonical_track_id) desc, a.name
			 limit ${limit}
		`);
	const [recent, library, played, playlists] = await Promise.all([
		topArtists(sql`lc.first_added_at > now() - make_interval(years => ${RECENT_YEARS})`, RECENT_ARTISTS),
		topArtists(sql`true`, LIBRARY_ARTISTS),
		query<{ id: string; name: string }>(sql`
			select a.id, a.name
			  from plays p
			  join spotify_tracks st on st.id = p.track_id
			  join canonical_track_artists cta
			    on cta.canonical_track_id = st.canonical_track_id and cta.on_representative
			  join artists a on a.id = cta.artist_id
			 where p.played_at > now() - interval '1 year'
			 group by a.id, a.name
			 order by sum(coalesce(p.ms_played, p.estimated_ms)) desc nulls last, a.name
			 limit ${PLAYED_ARTISTS}
		`),
		// Only playlists with enough in them to be about something.
		query<{ name: string }>(sql`
			select p.name
			  from playlists p
			 where p.is_owned and p.removed_at is null
			   and (select count(*) from playlist_tracks pt where pt.playlist_id = p.id) >= 15
			 order by p.name
		`)
	]);

	const seeds: Seed[] = [];
	const seen = new Set<string>();
	const add = (term: string, kind: Seed['kind'], artistId?: string) => {
		const key = term.trim().toLowerCase();
		if (!key || seen.has(key)) return;
		seen.add(key);
		seeds.push({ term: term.trim(), kind, weight: WEIGHT[kind], artistId });
	};

	for (const r of recent) add(r.name, 'recent', r.id);
	for (const r of played) add(r.name, 'played', r.id);
	for (const r of library) add(r.name, 'artist', r.id);
	for (const r of playlists) if (isGenreish(r.name)) add(r.name, 'playlist');

	return seeds.slice(0, MAX_SEEDS);
}
