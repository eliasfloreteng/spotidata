import { sql } from 'drizzle-orm';
import { query } from '../db/index.ts';

/**
 * The cover quiz: one of your songs, four covers, pick the one it is on.
 *
 * The song is drawn from the library's recordings with at least
 * `MIN_PLAYS` completed plays, weighted by how often you have played them
 * (Efraimidis–Spirakis: `-ln(u) / weight`, smallest wins). Its answer is
 * the song's home: the artist's own album, else their single, a compilation
 * last. Not the recording's primary album, which for a re-release played off
 * a party compilation is that compilation.
 *
 * Decoys come in tiers: other albums of yours by the same artist, then the
 * artist's other albums in the catalog, then albums of yours released near the
 * same year. None may hold the song (under any ISRC, or any version of it:
 * a remix's decoys leave out the original's album), be an edition of an
 * album that does, share the answer's image, or be an edition of an album
 * already on the board (titles compared up to the first bracket or dash).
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

/**
 * A song title without what a re-release adds to it: "Superstition - Single
 * Version", "Karma Chameleon - 2002 Remaster" and "Umbrella (with Marnik)" are
 * the song; "Holdin' On - Skrillex & Nero Remix" is another record with
 * another cover, so a remix, mix or rework keeps its tail.
 */
const SONG_NOISE = 'remaster|feat\\.|ft\\.|with |mono|stereo|single version|album version|radio edit|explicit';
const SONG_TAIL = String.raw`\s*[([][^)\]]*(${SONG_NOISE})[^)\]]*[)\]]|\s+[-–—]\s+[^-–—]*(${SONG_NOISE})[^-–—]*$`;
const sqlSongKey = (expr: string) =>
	sql`lower(btrim(regexp_replace(${sql.raw(expr)}, ${SONG_TAIL}, '', 'gi')))`;

interface Row {
	track_id: string;
	title: string;
	artist: string;
	plays: number;
	answer: { id: string; name: string; year: number | null; url: string };
	/** Every album the song is on, under any edition's name. */
	song_albums: string[];
	candidates: { id: string; name: string; year: number | null; url: string; tier: number }[] | null;
}

/** A random round, or one about `trackId` (a canonical id) when given. */
export async function quizRound(trackId?: string): Promise<QuizRound | null> {
	const [row] = await query<Row>(sql`
		with pick as (
		  select lc.canonical_track_id, ct.title, lc.primary_artist_id, s.completed_plays
		    from library_canonical lc
		    join canonical_play_stats s on s.canonical_track_id = lc.canonical_track_id
		    join canonical_tracks ct on ct.id = lc.canonical_track_id
		   where s.completed_plays >= ${MIN_PLAYS}
		     and (${trackId ?? null}::text is null or lc.canonical_track_id = ${trackId ?? null})
		   order by -ln(1 - random()) / s.completed_plays
		   limit 1
		), song_albums as (
		  -- Every album the song is on: this recording, or a track of the
		  -- artist's under the same title (a remaster or re-release has its own
		  -- ISRC, and is still the same song on the same record).
		  select al.id, al.name, al.album_type, al.album_group_id, al.release_date_start,
		         exists (select 1 from album_artists aa
		                  where aa.album_id = al.id and aa.artist_id = p.primary_artist_id) as own
		    from pick p
		    join spotify_tracks st on st.canonical_track_id = p.canonical_track_id
		    join albums al on al.id = st.album_id
		  union
		  select al.id, al.name, al.album_type, al.album_group_id, al.release_date_start,
		         exists (select 1 from album_artists aa
		                  where aa.album_id = al.id and aa.artist_id = p.primary_artist_id)
		    from pick p
		    join track_artists ta on ta.artist_id = p.primary_artist_id
		    join spotify_tracks st on st.id = ta.track_id
		    join albums al on al.id = st.album_id
		   where ${sqlSongKey('st.name')} = ${sqlSongKey('p.title')}
		  union
		  -- The artist's record named after the song is its home even while
		  -- its tracks aren't stored ("The Final Countdown (Expanded Edition)").
		  select al.id, al.name, al.album_type, al.album_group_id, al.release_date_start, true
		    from pick p
		    join album_artists aa on aa.artist_id = p.primary_artist_id
		    join albums al on al.id = aa.album_id
		   where ${sqlTitleKey('al.name')} = ${sqlSongKey('p.title')}
		  union
		  -- The artist's albums as Spotify lists them. One track id can sit on
		  -- several albums ("DARE" on Demon Days and on a feel-good compilation),
		  -- while spotify_tracks keeps one album per id, so the album the song
		  -- belongs to can be missing exactly that track.
		  select al.id, al.name, al.album_type, al.album_group_id, al.release_date_start, true
		    from pick p
		    join album_artists aa on aa.artist_id = p.primary_artist_id
		    join albums al on al.id = aa.album_id
		    join ingest_raw r on r.entity_type = 'album' and r.entity_id = al.id
		   where exists (
		           select 1 from jsonb_array_elements(r.payload -> 'tracks' -> 'items') t
		            where exists (select 1 from spotify_tracks st
		                           where st.id = t ->> 'id' and st.canonical_track_id = p.canonical_track_id)
		               or ${sqlSongKey("t ->> 'name'")} = ${sqlSongKey('p.title')})
		), answer as (
		  -- The song's home: the artist's own album before their single, a
		  -- compilation (theirs, then anyone's) last, the earliest edition.
		  select sa.*, ${medium('sa.id')} as url
		    from song_albums sa
		   where exists (select 1 from album_images i where i.album_id = sa.id)
		   order by sa.own desc,
		            case sa.album_type when 'album' then 0 when 'single' then 1
		                               when 'compilation' then 3 else 2 end,
		            sa.release_date_start nulls last
		   limit 1
		), kin as (
		  -- The artist's records holding any version of the song: for a remix,
		  -- the original's album. Not the answer, but a decoy that would read as
		  -- one.
		  select al.id
		    from pick p
		    join album_artists aa on aa.artist_id = p.primary_artist_id
		    join albums al on al.id = aa.album_id
		    left join ingest_raw r on r.entity_type = 'album' and r.entity_id = al.id
		   where length(${sqlTitleKey('p.title')}) >= 3
		     and (exists (select 1 from spotify_tracks st
		                   where st.album_id = al.id and ${sqlTitleKey('st.name')} = ${sqlTitleKey('p.title')})
		          or exists (select 1 from jsonb_array_elements(r.payload -> 'tracks' -> 'items') t
		                      where ${sqlTitleKey("t ->> 'name'")} = ${sqlTitleKey('p.title')}))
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
		     and not exists (select 1 from song_albums sa
		                      where sa.id = al.id or sa.album_group_id = al.album_group_id)
		     and al.id not in (select id from kin)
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
		       json_build_object('id', a.id, 'name', a.name,
		                         'year', extract(year from a.release_date_start)::int, 'url', a.url) as answer,
		       (select json_agg(sa.name) from song_albums sa) as song_albums,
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
	// No edition of an album the song is on, even one whose tracks aren't
	// stored yet; and no decoy named like the song, which reads as the answer.
	const titles = new Set([...row.song_albums, row.title].map(titleKey));
	// Nor a record that opens with the song's name ("MWAKI: REFRESHED" for
	// "Mwaki"): a remix package or tie-in that would read as the answer too.
	const song = titleKey(row.title);
	const namedForSong = (key: string) => song.length >= 3 && key.startsWith(song);
	for (const c of row.candidates ?? []) {
		if (covers.length === 4) break;
		const key = titleKey(c.name);
		if (urls.has(c.url) || titles.has(key) || namedForSong(key)) continue;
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
