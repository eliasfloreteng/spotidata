import { doublePrecision, index, integer, jsonb, primaryKey, smallint, text } from 'drizzle-orm/pg-core';
import { sql } from 'drizzle-orm';
import { table, ts, tsNow } from './_shared.ts';

/**
 * Other people's public playlists that share a lot with the library
 * (`discover/`, the `/playlists/discover` page).
 *
 * Kept apart from `playlists`/`playlist_tracks` on purpose: everything in
 * those is either the user's or followed by them, and the pages and the MCP
 * read them that way. A discovered playlist is neither until somebody presses
 * Follow, after which the regular sync ingests it like any other.
 *
 * Spotify's own playlists (`owner_id = 'spotify'`) are found on artists'
 * pages and read through the web player (`spotify/pathfinder.ts`), since the
 * Web API hides them; everyone else's through the Web API.
 *
 * Self-contained like `song_radio_tracks`: a thousand strangers' playlists are
 * far more catalog than the archive otherwise holds, and scoring needs only
 * the recording (ISRC) and, for the page, a title and the artists.
 */
export const discoveredPlaylists = table(
	'discovered_playlists',
	{
		id: text().primaryKey(),
		name: text().notNull(),
		description: text(),
		ownerId: text().notNull(),
		ownerName: text(),
		imageUrl: text(),
		/**
		 * Spotify's snapshot (a user playlist) or revision (a Spotify one), from
		 * the last search or read. Null for a user playlist found on an artist's
		 * page, which says neither until it is read.
		 */
		snapshotId: text(),
		total: integer(),
		followers: integer(),
		/** The search terms that found it, most recent run first. */
		seeds: text().array().notNull().default(sql`'{}'::text[]`),
		firstSeenAt: tsNow(),
		lastSeenAt: tsNow(),
		/** The snapshot its stored tracks were read at; null until they are. */
		itemsSnapshotId: text(),
		itemsFetchedAt: ts(),
		/** Distinct recordings among its tracks (`discover/score.ts`). */
		matched: integer(),
		/** Of those, the ones in `library_canonical`. */
		overlap: integer(),
		/**
		 * `overlap` by the year each recording was first added to the library
		 * (user's time zone): `{"2024": 31, …}`. Summed over a span of years, it is
		 * the overlap with the songs of those years.
		 */
		overlapYears: jsonb().$type<Record<string, number>>(),
		/** Of those, the ones that are not: what following it would bring. */
		fresh: integer(),
		score: doublePrecision(),
		scoredAt: ts(),
		dismissedAt: ts(),
		/** Followed from the page. The sync then lists it under `playlists`. */
		followedAt: ts()
	},
	(t) => [index('discovered_playlists_score_ix').on(t.score)]
);

/** A discovered playlist's tracks, in its order, as of `items_snapshot_id`. */
export const discoveredPlaylistTracks = table(
	'discovered_playlist_tracks',
	{
		playlistId: text()
			.notNull()
			.references(() => discoveredPlaylists.id, { onDelete: 'cascade' }),
		position: smallint().notNull(),
		trackId: text().notNull(),
		/** Upper-cased, like `song_radio_tracks`. */
		isrc: text(),
		title: text().notNull(),
		/** Every credited artist, the primary one first. */
		artistIds: text().array().notNull().default(sql`'{}'::text[]`),
		artistNames: text().array().notNull().default(sql`'{}'::text[]`)
	},
	(t) => [
		primaryKey({ columns: [t.playlistId, t.position] }),
		index('discovered_playlist_tracks_track_ix').on(t.trackId),
		index('discovered_playlist_tracks_isrc_ix').on(t.isrc).where(sql`${t.isrc} is not null`)
	]
);
