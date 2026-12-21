import { features, tableInventory } from './schema.ts';

/**
 * What an MCP client is told before it writes its first query.
 *
 * These are the rules that make an answer right rather than merely plausible.
 * Every one of them is a mistake this schema actively invites: counting
 * `spotify_tracks` overstates the library by 19%, a UTC date bucket moves an
 * evening save to the next day, a compilation outranks the albums the library
 * is built from. A model that has not been told will get all three wrong and
 * will sound completely confident doing it.
 */

/** The condensed form, repeated on the `query` tool for clients that drop instructions. */
export const KEY_RULES = `Rules that decide whether an answer is right:
- A track is an ISRC. Count and group recordings via canonical_tracks / the
  canonical_track_id columns, NEVER raw spotify_tracks rows (~19% duplicates).
- "The library" is library_canonical: liked songs plus tracks in playlists the
  user owns. Playlists merely followed are stored but are not the library, nor
  is the fresh-tracks playlist (\`discover_fresh_batches.playlist_id\`),
  Sortify's radio queue (\`sortify_radio.playlist_id\`) or the morning mix
  (\`sortify_morning.playlist_id\`).
- Exclude compilations from album statistics
  (albums.album_type is distinct from 'compilation'); a NULL type means
  un-hydrated, not compilation.
- Bucket dates AT TIME ZONE the user's timezone, never in UTC.
- Filter removed_at is null on saved_tracks, saved_albums, followed_artists
  and playlists unless the question is about removals.
- Tempo and key come only from the real audio files Deckhand downloaded, in
  deckhand.recordings (one row per ISRC): join it on
  upper(canonical_tracks.isrc), since it stores ISRCs upper-cased. A
  recording without a row is "not downloaded"; a null bpm is "not analysed",
  never zero.
Call describe_schema for columns; call get_business_rules for the full version.`;

/** Repeated on the `spotify_api` tool and in the server instructions. */
export const SPOTIFY_API_RULES = `This acts on the user's real Spotify account. Reads need no confirmation, but
**before anything destructive — removing or unsaving anything, unfollowing,
rewriting or emptying a playlist (PUT on its tracks replaces them), deleting
playlist items, changing a playlist's details or visibility — tell the user
exactly what the call will do and get their explicit confirmation first.**
Spotify has no undo for most of these. Creating or adding something is less
dangerous, but still say what you are about to do unless the user asked for it
in so many words.

Prefer the \`query\` tool for anything the archive already holds (library,
playlists, history): it is faster and costs nothing. Use this for what the
archive cannot answer — the live state of the account, the catalog beyond it,
or a change. Calls share the background sync's rate limit, so do not page
through thousands of items here. The app's grant bounds what is reachable; a
403 usually means a scope it was never given.

Spotify-owned playlists (radios, editorial playlists, Discover Weekly) are
hidden from this app: search returns null in their place and fetching one by
id is a 404. For a song's radio, use \`song_radio\` instead — or, across many
songs, the synced copies in \`song_radios\` (one row per seed track: the
playlist, or a null \`playlist_id\` when Spotify has none, and \`fetched_at\`)
and \`song_radio_tracks\` (its records in order, with \`isrc\`, \`title\` and
\`artist_ids\`, primary first). Every library recording's radio is kept there,
refreshed monthly; a seed is a \`spotify_tracks.id\`, so reach a recording's
radio through any of its copies.`;

function coreRules(timezone: string, plays: boolean, playStats: boolean): string {
	return `# Spotidata

A single-user archive of one Spotify account in Postgres: the catalog, the
library, the playlists${plays ? ', and the listening history' : ''}. This endpoint runs read-only SQL
against it. Read these rules before writing a query — most of them exist
because the obvious query returns a confidently wrong number.

## 1. A track is an ISRC, not a Spotify id

\`spotify_tracks\` is one row per Spotify catalog id. The same recording appears
under many of them — album cut, single, deluxe edition, per-market release —
and this library runs about 19% duplication, with one recording seen under 14
distinct ids.

\`canonical_tracks\` is one row per *recording*, keyed \`isrc:<ISRC>\` (99.5%) or
\`fb:<hash>\` for the few tracks Spotify gives no ISRC. **Count, rank, group and
deduplicate on the canonical id.** Reach it via
\`spotify_tracks.canonical_track_id -> canonical_tracks.id\`.

Counting \`spotify_tracks\` directly is the single most likely way to be wrong
here, and the number it produces looks entirely reasonable.

## 2. The library is \`library_canonical\`

Start there for anything phrased as "my music". One row per recording in the
library, precomputed: \`first_added_at\`, \`liked\`, \`duration_ms\`,
\`primary_artist_id\`, \`primary_album_id\`, \`copy_count_in_library\`.

The library is defined as **liked songs ∪ tracks in playlists the user owns**,
except the playlist fresh tracks are sent to to be tried out (§12).
Playlists the user merely follows are ingested in full and are *not* part of it
— join \`playlists.is_owned\` when that distinction matters. \`spotify_tracks\`
holds the whole ingested catalog (~70k rows, most of it other people's
playlists); do not mistake it for the user's music.

\`first_added_at\` is the MIN across every copy and every source, so word results
as "first added", not "added".

## 3. An album is its track list

\`album_groups\` collapses editions the way \`canonical_tracks\` collapses tracks:
two albums are one release when they carry the same canonical tracks, ignoring
order. Titles are never compared. Join \`albums.album_group_id\`, and prefer the
group for "how many albums" questions.

For album statistics **exclude compilations**:
\`albums.album_type is distinct from 'compilation'\`. A 40-track greatest-hits
package or a label sampler otherwise outranks the records the library is
actually built from, and those recordings are already counted on their original
album. A NULL \`album_type\` is an album not yet fetched in full — keep it.

## 4. Derived tables are rebuilt, never edited

\`canonical_tracks\`, \`canonical_track_artists\`, \`album_groups\`,
\`library_tracks\`, \`library_canonical\`${playStats ? ', `canonical_play_stats`' : ''} are recomputed
from scratch by \`spotidata.refresh_*()\`. They hold zero user data by design, so
a regrouping can never orphan anything. Anything user-authored keys on
\`spotify_tracks.id\`.

Practical consequence: a canonical id is stable in meaning but not guaranteed
stable across a refresh. Do not store one; resolve it each time.

## 5. Listening history

${
	plays
		? `\`plays\` is one row per stream event, from the extended-history export and
from \`/me/player/recently-played\`. It keys on \`spotify_tracks.id\` (nullable —
plenty of plays are of recordings never saved, and the id resolves later), so
roll up through \`spotify_tracks.canonical_track_id\` to count a recording rather
than a release. \`ms_played\` is NULL for everything the API poller wrote — that
endpoint reports no duration — so **sum \`coalesce(ms_played, estimated_ms)\`**,
never \`ms_played\` alone: \`estimated_ms\` is that row's duration inferred from
the gap back to the previous play, and it is NULL only where a break makes even
that impossible. A stream counts as really listened to past 30s
(\`spotidata.play_completion_ms()\`).
${playStats ? '`canonical_play_stats` is the precomputed per-recording rollup — use it unless the question needs a time range.\n' : ''}
What was *played* and what was *saved* are different questions. \`plays\` covers
listening; \`library_canonical\` covers keeping.`
		: `**There is none.** No plays/streams table exists in this database, so
"most played", "top tracks", "minutes listened" and "recently listened" are
NOT answerable — say so rather than substituting something else. What this
archive knows is what was *saved* and *when*.

In particular \`popularity\` is Spotify's global 0-100 score for the track, not
a measure of this user's listening.`
}

## 6. Soft deletes

\`saved_tracks\`, \`saved_albums\`, \`followed_artists\` and \`playlists\` mark
disappearances with \`removed_at\` instead of deleting the row. **Filter
\`removed_at is null\`** unless the question is specifically about what was
removed.

## 7. Dates

Bucket by local time: \`at time zone '${timezone}'\` (the user's setting,
\`settings['ui.timezone']\`). A UTC bucket files a late-evening save under the
next day, and the library spans years of them.

Release dates from Spotify are ragged strings — "1998", "1998-03",
"1998-03-14". Use \`albums.release_date_start\` (a real \`date\`, parsed from that)
and \`canonical_tracks.earliest_release_date\` for anything ordered or bucketed.

## 8. Artists

\`canonical_track_artists\` is the *union* of credits across every copy of a
recording — one copy titled "Calabria" and another "Calabria (feat. Lujavo)"
share an ISRC but not a credit list, and the union keeps the featured artist's
page complete. For exactly one artist per track, filter
\`on_representative and position = 0\`, or just use the precomputed
\`library_canonical.primary_artist_id\`.

Genres belong to artists (\`artist_genres\`), not to tracks; Spotify no longer
returns track-level genres, and this archive has no other source of them. A
"genre of a track" is its artists' genres, and should be worded that way.

The user-authored tables are the playlist automations:
\`playlist_automations\` (one destination playlist each),
\`automation_sources\` (the playlists it collects from) and
\`automation_added_tracks\` (every track it has contributed, \`origin = 'added'\`,
plus \`'seeded'\` rows that were only ever recorded as seen). None of them
describe the library — an automation's destination is an ordinary playlist and
is already in \`playlists\`/\`playlist_tracks\` like any other.

Sortify (the iOS app that sorts liked songs into playlists) keeps its state in
the \`sortify_*\` tables. Its sort decisions key on a *song*, one level looser
than a recording — \`spotidata.sortify_song_key(canonical_tracks.title,
canonical_tracks.id, canonical_tracks.primary_artist_id)\` — so join through that
function, not on a canonical id. \`sortify_reviewed_songs\` is what the user has
been through, \`sortify_dismissals\` a suggestion turned down (never offered
again), \`sortify_verdicts\` the model's rating of a song for a playlist
(\`confidence\` 1–3; NULL is judged and left out), and
\`sortify_playlist_overrides\` a playlist switched in or out of sorting against
its default (monthly, Spotify-made and two-years-idle playlists are out by
default). "Which playlists does Sortify sort into" is not a column: it is that
default plus the override, computed in the app (\`sortify/catalog.ts\`).
\`sortify_ai_requests\` logs every OpenRouter call with its cost in USD.

## 9. Incomplete rows are normal

\`detail_level = 'simplified'\` means the row was built from an object nested
inside another response and lacks \`isrc\`, \`popularity\` and genres. It is not an
error and not a data-quality problem worth reporting; exclude those rows when a
query depends on those columns.

## 10. Downloaded music, tempo and key (the \`deckhand\` schema)

Deckhand keeps a lossless copy of part of the library as files, in a music
folder that is synced to a DJ stick. Its engine runs beside this database and
keeps its state in the schema \`deckhand\`, readable here by its qualified
names. Tempo and key come only from those files: there is no estimate for a
recording that was not downloaded.

\`deckhand.recordings\` is the one to use: one row per **ISRC** with the
\`file\` that holds it (of two files of one recording, the one the engine
itself uses), its \`state\` (\`pending\` until analysed, \`ready\`, \`failed\`),
and once ready its \`bpm\`, \`musical_key\` as the analysis wrote it, \`camelot\`
('8A', the code a DJ sorts by) and \`analysis\`: \`rekordbox\` (rekordbox's own
analysis, sent from the Mac) or \`rbxport\` (the engine's). Join
\`deckhand.recordings.isrc = upper(canonical_tracks.isrc)\` — the engine stores
ISRCs upper-cased and Spotify hands out a few hundred in lower case; a library recording
without a row is not downloaded — say what fraction of the library an answer
rests on, since it is never all of it. An analysis can read a tempo an octave
out, so 87 and 174 BPM may be the same record.

\`deckhand.files\` is every file of the folder (also the \`.m3u8\` playlists,
state \`other\`) with its tags and analysis as JSON (\`source\`).
\`deckhand.downloads\` is every track asked for — in the app, or because a
kept Spotify playlist lacked it (\`playlist\`) — and how it went;
\`deckhand.spotify_playlists\` the playlists kept (\`selected\`) with
\`deckhand.spotify_activity\` what keeping them did. The engine's phones and its
download sources' passes are not readable.

## 11. Text search

pg_trgm is installed, with GIN trigram indexes on \`artists.name\`,
\`albums.name\`, \`spotify_tracks.name\` and \`canonical_tracks.title\`. Use
\`name ilike '%…%'\` or \`similarity(name, '…') > 0.3\` — both use the index.
\`spotidata.norm_title(text)\` strips diacritics, "(feat. …)" and
"- Remastered"-style suffixes if you need to match titles across editions.

## 12. Discovered playlists

\`discovered_playlists\` holds public playlists that share a lot with the
library, found weekly by searching Spotify for the library's top artists and the
names of the user's own playlists, and on those artists' pages. Spotify's own
(editorial lists, "This Is …") have \`owner_id = 'spotify'\`; \`followers\` is
the follower count when it was last read. They are **not** the library
and not followed: a row is only a candidate, \`followed_at\` set when the user
followed it from the Discover page (it then also appears in \`playlists\` after
the next sync) and \`dismissed_at\` when they waved it away. \`seeds\` are the
search terms that found it. \`discovered_playlist_tracks\` are its tracks as of
\`items_snapshot_id\`, self-contained (\`track_id\`, upper-cased \`isrc\`,
\`title\`, \`artist_names\`).

The scores are precomputed against \`library_canonical\` and refreshed after every
sync: \`matched\` distinct recordings in the playlist, \`overlap\` of them in the
library, \`fresh\` not, and \`score\`, which balances a high share in the library
against enough fresh tracks to be worth following. For "which playlists are
most like my taste" order by \`score desc\` (or by \`overlap::float / matched\`
with \`matched >= 30\` for closeness alone). To recompute anything yourself,
resolve a track to a recording through \`spotify_tracks.canonical_track_id\` by
\`track_id\`, falling back to \`'isrc:' || isrc\`.

\`discover_fresh_tracks\` is the songs, not in the library, that the 25
best-matching discovered playlists carry, one row per recording (\`rec\`),
ranked by \`rank\`: the playlists are matched against the library songs first
added in the last 24 months, and a song's \`weight\` sums the scores of the
\`carriers\` playlists (\`playlist_ids\`) that carry it. Rebuilt after every
sync. \`discover_fresh_offers\` are the songs offered in weekly batches of 50
(\`week\`, a row in \`discover_fresh_batches\`); \`skipped_at\` is a song the
user turned down, \`sent_at\` one added to the batch's playlist
(\`discover_fresh_batches.playlist_id\`). \`sortify_radio\` (one row) is the
private playlist Sortify's radio plays through, rewritten with each start:
not library, and its \`track_ids\` say nothing about taste. \`sortify_morning\`
is the same for the morning mix ("Vakna") played when the alarm is stopped.

## Conventions

Ignore the operational tables (\`sync_*\`, \`rate_limiter\`, \`api_call_stats\`,
\`ingest_raw\`, \`play_imports\`, \`graphile_worker.*\`) unless asked about the sync
itself. \`ingest_raw\` holds ~300 MB of verbatim API payloads — never
\`select *\` from it. The OAuth tables are not readable at all.

Unqualified names resolve in \`public\`. A selected \`timestamptz\` comes back as a
UTC ISO string, so any conversion to local time has to happen in the SQL — see
rule 7 — and a value you read back is not in the user's day.`;
}

/** The `instructions` field of the initialize result. */
export async function serverInstructions(timezone: string): Promise<string> {
	const { plays, playStats } = await features();
	const rules = coreRules(timezone, plays, playStats);
	const liveApi = `# The live account: spotify_api\n\n${SPOTIFY_API_RULES}`;

	try {
		return `${rules}\n\n## Tables\n\n${await tableInventory()}\n\nCall describe_schema for columns, types and constraints.\n\n${liveApi}`;
	} catch {
		// The rules are worth having even when the catalog read fails.
		return `${rules}\n\n${liveApi}`;
	}
}

/** Same text, as a tool — clients that ignore `instructions` can still ask. */
export async function businessRules(timezone: string): Promise<string> {
	const { plays, playStats } = await features();
	return coreRules(timezone, plays, playStats);
}
