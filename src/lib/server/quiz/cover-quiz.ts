import { sql } from 'drizzle-orm';
import { query } from '../db/index.ts';

/**
 * The cover quiz: one of your songs, four covers, pick the one it is on.
 *
 * The song is drawn from the library's recordings with at least
 * `MIN_PLAYS` completed plays, weighted by how often you have played them
 * (Efraimidis–Spirakis: `-ln(u) / weight`, smallest wins). Its answer is the
 * recording's primary album, the one every other page shows it on.
 *
 * Decoys come in tiers: other albums of yours by the same artist, then the
 * artist's other albums in the catalog, then albums of yours released near the
 * same year. None may hold the song itself (a single and its album would both
 * be right), share the answer's album group or image, or be an edition of an
 * album already on the board (titles compared up to the first bracket or dash).
 */

const MIN_PLAYS = 5;

export interface QuizCover {
	albumId: string;
	name: string;
	year: string | null;
	url: string;
}

export interface QuizRound {
	trackId: string;
	title: string;
	artist: string;
	plays: number;
	covers: QuizCover[];
	/** Index into `covers` of the album the song is on. */
	answer: number;
}

/** Smallest image at least 600px wide: sharp in a 2×2 grid on a phone. */
const medium = (ref: string) =>
	sql.raw(`(select i.url from album_images i where i.album_id = ${ref}
	           order by (coalesce(i.width, 0) < 600), coalesce(i.width, 0) limit 1)`);

/**
 * What a title is up to its first bracket or spaced dash: "Album (Deluxe
 * Edition)", "Album - Remastered" and "Album" are one title, "Jay-Z" stays.
 * Postgres gets the same pattern as a parameter.
 */
const TITLE_TAIL = String.raw`\s*[([].*$|\s+[-–—]\s.*$`;
const titleKey = (s: string) => s.replace(new RegExp(TITLE_TAIL), '').trim().toLowerCase();
const sqlTitleKey = (expr: string) =>
	sql`lower(btrim(regexp_replace(${sql.raw(expr)}, ${TITLE_TAIL}, '')))`;

interface Row {
	track_id: string;
	title: string;
	artist: string;
	plays: number;
	answer: { id: string; name: string; group: string | null; year: number | null; url: string };
	candidates: { id: string; name: string; year: number | null; url: string; tier: number }[] | null;
}

export async function quizRound(): Promise<QuizRound | null> {
	const [row] = await query<Row>(sql`
		with pick as (
		  select lc.canonical_track_id, ct.title, lc.primary_artist_id, lc.primary_album_id,
		         s.completed_plays
		    from library_canonical lc
		    join canonical_play_stats s on s.canonical_track_id = lc.canonical_track_id
		    join canonical_tracks ct on ct.id = lc.canonical_track_id
		   where s.completed_plays >= ${MIN_PLAYS}
		     and exists (select 1 from album_images i where i.album_id = lc.primary_album_id)
		   order by -ln(1 - random()) / s.completed_plays
		   limit 1
		), answer as (
		  select al.id, al.name, al.album_group_id, al.release_date_start, ${medium('al.id')} as url
		    from albums al join pick p on al.id = p.primary_album_id
		), lib as (
		  select distinct primary_album_id as album_id from library_canonical
		), cands as (
		  select al.id, al.name, al.release_date_start,
		         case when aa.artist_id is null then 2 when lib.album_id is null then 1 else 0 end as tier
		    from albums al
		    cross join pick p
		    left join album_artists aa on aa.album_id = al.id and aa.artist_id = p.primary_artist_id
		    left join lib on lib.album_id = al.id
		   where (aa.artist_id is not null or lib.album_id is not null)
		     and al.album_type is distinct from 'compilation'
		     and al.id <> p.primary_album_id
		     and al.album_group_id is distinct from (select album_group_id from answer)
		     -- Nor any album with the song on it, under this ISRC or another
		     -- (a remaster on the album proper is still the right answer).
		     and not exists (select 1 from spotify_tracks st
		                      where st.album_id = al.id
		                        and (st.canonical_track_id = p.canonical_track_id
		                             or ${sqlTitleKey('st.name')} = ${sqlTitleKey('p.title')}))
		), ordered as (
		  -- Same-artist tiers shuffled; the library fill ranked by distance in years.
		  select c.*, ${medium('c.id')} as url
		    from cands c
		   order by c.tier,
		            case when c.tier < 2 then random()
		                 else abs(extract(year from c.release_date_start)
		                          - extract(year from (select release_date_start from answer)))
		                      + random() * 3 end nulls last
		   limit 40
		)
		select p.canonical_track_id as track_id, p.title, ar.name as artist,
		       p.completed_plays as plays,
		       json_build_object('id', a.id, 'name', a.name, 'group', a.album_group_id,
		                         'year', extract(year from a.release_date_start)::int, 'url', a.url) as answer,
		       (select json_agg(json_build_object('id', o.id, 'name', o.name,
		                                          'year', extract(year from o.release_date_start)::int,
		                                          'url', o.url, 'tier', o.tier))
		          from ordered o where o.url is not null) as candidates
		  from pick p
		  join answer a on true
		  join artists ar on ar.id = p.primary_artist_id
	`);
	if (!row || !row.answer.url) return null;

	const toCover = (c: { id: string; name: string; year: number | null; url: string }): QuizCover => ({
		albumId: c.id,
		name: c.name,
		year: c.year === null ? null : String(c.year),
		url: c.url
	});

	const covers = [toCover(row.answer)];
	const urls = new Set([row.answer.url]);
	// A decoy named like the song itself reads as the answer.
	const titles = new Set([titleKey(row.answer.name), titleKey(row.title)]);
	for (const c of row.candidates ?? []) {
		if (covers.length === 4) break;
		const key = titleKey(c.name);
		if (urls.has(c.url) || titles.has(key)) continue;
		urls.add(c.url);
		titles.add(key);
		covers.push(toCover(c));
	}
	if (covers.length < 2) return null;

	// Fisher–Yates, tracking where the answer lands.
	for (let i = covers.length - 1; i > 0; i--) {
		const j = Math.floor(Math.random() * (i + 1));
		[covers[i], covers[j]] = [covers[j], covers[i]];
	}
	return {
		trackId: row.track_id,
		title: row.title,
		artist: row.artist,
		plays: row.plays,
		covers,
		answer: covers.findIndex((c) => c.albumId === row.answer.id)
	};
}
