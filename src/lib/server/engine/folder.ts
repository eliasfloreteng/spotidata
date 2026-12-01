import { sql } from 'drizzle-orm';
import { query } from '../db/index.ts';
import { FOLDER_MAX } from '../../downloads.ts';
import { engineSchema } from './recordings.ts';

/**
 * The music folder's own files, searched by what they say about themselves:
 * the title, artists and album in their tags, and the file name. This is how
 * a file Spotify has never heard of — an edit, a bootleg, something you
 * uploaded — is found at all; everything else in the archive starts from
 * Spotify's catalog. Read from the engine's `deckhand.files`, one row per
 * file, so a recording held twice shows twice.
 */

export interface FolderTrack {
	/** The file name in the (flat) music folder. */
	file: string;
	title: string;
	artist: string;
	album: string;
	duration_sec: number | null;
	bpm: number | null;
	/** The key as a Camelot code, once analysed. */
	camelot: string | null;
	/** The 80 px cover's blob, for `/api/downloads/art/{hash}`. */
	art: string | null;
	/** The archive's recording with the file's ISRC, when there is one. */
	canonical: string | null;
}

/**
 * Files whose title, artists, album or name have a word starting with each
 * word of `q`, case and accents aside. A title that starts with the query comes first, then the
 * newest files. The folder is a few thousand rows, so it is read whole.
 */
export async function searchFolder(q: string, limit = FOLDER_MAX): Promise<FolderTrack[]> {
	const words = q.split(/\s+/).filter(Boolean).slice(0, 8);
	if (words.length === 0 || !(await engineSchema())) return [];
	const n = Math.max(1, Math.min(FOLDER_MAX, Math.floor(limit) || 1));
	// A regex per word: anchored at a word's start (unless the word itself
	// starts with punctuation), the rest literal.
	const patterns = JSON.stringify(
		words.map((w) => (/^[\p{L}\p{N}]/u.test(w) ? '\\m' : '') + w.replace(/[^\p{L}\p{N}]/gu, '\\$&'))
	);
	return query<FolderTrack>(sql`
		with f as (
			select f.name, f.first_seen, f.isrc, f.art_small, f.state, f.bpm, f.musical_key,
			       coalesce(nullif(f.source ->> 'title', ''), regexp_replace(f.name, '\\.[^.]+$', '')) as title,
			       coalesce(f.source ->> 'artist', '') as artist,
			       coalesce(f.source ->> 'album', '') as album,
			       nullif((f.source ->> 'duration_sec')::int, 0) as duration_sec
			  from deckhand.files f
			 where f.state <> 'other'
		)
		select f.name as file, f.title, f.artist, f.album, f.duration_sec,
		       f.bpm::float8 as bpm,
		       case when f.state = 'ready' then deckhand.camelot(f.musical_key) end as camelot,
		       f.art_small as art,
		       (select c.id from canonical_tracks c
		         where c.id in ('isrc:' || f.isrc, 'isrc:' || lower(f.isrc)) limit 1) as canonical
		  from f
		 where (select bool_and(lower(unaccent(f.title || ' ' || f.artist || ' ' || f.album || ' ' || f.name))
		                        ~ lower(unaccent(pattern)))
		          from jsonb_array_elements_text(${patterns}::jsonb) as p(pattern))
		 order by starts_with(lower(unaccent(f.title)), lower(unaccent(${q.trim()}))) desc, f.first_seen desc, f.name
		 limit ${n}
	`);
}
