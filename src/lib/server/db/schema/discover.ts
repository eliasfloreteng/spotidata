import { date, doublePrecision, index, integer, jsonb, primaryKey, smallint, text } from 'drizzle-orm/pg-core';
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

/**
 * The songs the best-matching discovered playlists carry that the library
 * doesn't (`discover/fresh.ts`), ranked: one row per recording.
 *
 * Derived: emptied and refilled after every scoring, against the library songs
 * of the last 24 months, so it holds no user data. What the user did with a
 * song is in `discover_fresh_offers`.
 */
export const discoverFreshTracks = table(
	'discover_fresh_tracks',
	{
		/** The recording key (`RECORDING` in `discover/score.ts`). */
		rec: text().primaryKey(),
		rank: integer().notNull(),
		/** The copy in the best-scoring playlist that carries it. */
		trackId: text().notNull(),
		isrc: text(),
		title: text().notNull(),
		artistIds: text().array().notNull().default(sql`'{}'::text[]`),
		artistNames: text().array().notNull().default(sql`'{}'::text[]`),
		/** How many of the top playlists carry it. */
		carriers: smallint().notNull(),
		/** The sum of those playlists' scores. */
		weight: doublePrecision().notNull(),
		/** Those playlists, best first. */
		playlistIds: text().array().notNull().default(sql`'{}'::text[]`)
	},
	(t) => [index('discover_fresh_tracks_rank_ix').on(t.rank)]
);

/**
 * A week's batch of fresh songs, frozen when the week's first scoring runs,
 * and the playlist "Add to playlist" sent it to.
 */
export const discoverFreshBatches = table('discover_fresh_batches', {
	/** The first day of the week, in the user's time zone. */
	week: date().primaryKey(),
	createdAt: tsNow(),
	/** Null until it is sent. The next batch goes to the same playlist. */
	playlistId: text(),
	sentAt: ts()
});

/**
 * Every song ever offered in a batch, and what became of it. A song is offered
 * once: matched by its Spotify id or its ISRC, a song here never comes back.
 *
 * Keyed on the Spotify id with its own title and artists, like
 * `discovered_playlist_tracks`: most of these songs are in no table of the
 * archive's own, and a canonical id isn't stable across a refresh.
 */
export const discoverFreshOffers = table(
	'discover_fresh_offers',
	{
		trackId: text().primaryKey(),
		week: date()
			.notNull()
			.references(() => discoverFreshBatches.week, { onDelete: 'cascade' }),
		/** Its place in the batch, from 1. */
		position: smallint().notNull(),
		isrc: text(),
		title: text().notNull(),
		artistIds: text().array().notNull().default(sql`'{}'::text[]`),
		artistNames: text().array().notNull().default(sql`'{}'::text[]`),
		carriers: smallint().notNull(),
		playlistIds: text().array().notNull().default(sql`'{}'::text[]`),
		/** Skipped on the page or in Sortify: never sent. */
		skippedAt: ts(),
		/** Liked from Sortify; the library has it after the next sync. */
		likedAt: ts(),
		/** Appended to the batch's playlist. */
		sentAt: ts()
	},
	(t) => [
		index('discover_fresh_offers_week_ix').on(t.week, t.position),
		index('discover_fresh_offers_isrc_ix').on(t.isrc).where(sql`${t.isrc} is not null`)
	]
);
