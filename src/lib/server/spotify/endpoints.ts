import { spotifyGet, spotifyFetch } from './client.ts';
import type {
	CursorPaging,
	FullAlbum,
	FullArtist,
	FullTrack,
	Paging,
	PlayHistoryItem,
	PlaylistTrackItem,
	PrivateUser,
	SavedAlbum,
	SavedTrack,
	SimplifiedPlaylist,
	SimplifiedTrack
} from './types.ts';

/**
 * Verified batch ceilings (probed live, July 2026). The bulk endpoints are
 * very much alive despite widespread claims to the contrary — this is what
 * keeps a full 10k-track sync at ~6,000 requests instead of ~170,000.
 */
export const BATCH = {
	tracks: 50,
	albums: 20,
	artists: 50,
	savedTracks: 50
} as const;

export const PAGE = {
	savedTracks: 50,
	savedAlbums: 50,
	playlists: 50,
	playlistItems: 100,
	albumTracks: 50,
	following: 50
} as const;

export const me = () => spotifyGet<PrivateUser>('/me');

export const getSavedTracks = (offset: number, limit = PAGE.savedTracks) =>
	spotifyGet<Paging<SavedTrack>>('/me/tracks', { query: { limit, offset } });

/** Whether each of up to 50 tracks is in Liked Songs, in the order asked. */
export const checkSavedTracks = (ids: string[]) =>
	spotifyGet<boolean[]>('/me/tracks/contains', { query: { ids: ids.join(',') } });

export const getSavedAlbums = (offset: number, limit = PAGE.savedAlbums) =>
	spotifyGet<Paging<SavedAlbum>>('/me/albums', { query: { limit, offset } });

export const getFollowedArtists = (after?: string, limit = PAGE.following) =>
	spotifyGet<{ artists: CursorPaging<FullArtist> }>('/me/following', {
		query: { type: 'artist', limit, after }
	});

/**
 * The last 50 plays, newest first.
 *
 * `after` is a Unix millisecond timestamp, exclusive, and pages FORWARD from
 * it — but the endpoint never serves more than the most recent 50 items no
 * matter what you ask, so a gap longer than 50 plays is unrecoverable from
 * here. That is the whole reason the extended-history import exists; this
 * endpoint's job is only to keep the log current between exports.
 */
export const getRecentlyPlayed = (after?: number, limit = 50) =>
	spotifyGet<CursorPaging<PlayHistoryItem>>('/me/player/recently-played', {
		query: { limit, after }
	});

export const getMyPlaylists = (offset: number, limit = PAGE.playlists) =>
	spotifyGet<Paging<SimplifiedPlaylist | null>>('/me/playlists', { query: { limit, offset } });

/** Every property of `SimplifiedPlaylist`: one added there has to be asked for here too. */
const PLAYLIST_FIELDS =
	'id,name,description,collaborative,public,snapshot_id,owner,images,tracks(href,total),external_urls,href,uri,type';

/**
 * One playlist as the listing shows it. Without `fields` Spotify also sends its
 * first 100 items, up to a megabyte no caller reads: the items are paged
 * separately (`getPlaylistItems`).
 */
export const getPlaylist = (id: string) =>
	spotifyFetch<SimplifiedPlaylist>(`/playlists/${id}`, {
		allowNotFound: true,
		query: { fields: PLAYLIST_FIELDS }
	});

export const getPlaylistItems = (id: string, offset: number, limit = PAGE.playlistItems) =>
	spotifyGet<Paging<PlaylistTrackItem>>(`/playlists/${id}/tracks`, {
		query: { limit, offset, additional_types: 'track,episode' }
	});

/**
 * The same items, projected down to what is already in the playlist.
 *
 * An automation appends rather than rewrites, so before it adds anything it has
 * to know what the playlist holds *right now* — including whatever was dropped
 * in by hand since the last run, which the local mirror cannot know. `fields`
 * keeps that answer to a few hundred bytes a page instead of a full track
 * object apiece.
 */
export const getPlaylistItemIds = (id: string, offset: number, limit = PAGE.playlistItems) =>
	spotifyGet<Paging<{ is_local?: boolean; track: { id: string | null } | null }>>(
		`/playlists/${id}/tracks`,
		{ query: { limit, offset, fields: 'next,items(is_local,track(id))' } }
	);

/** Up to 50 ids. Null entries come back for ids Spotify no longer serves. */
export const getTracks = (ids: string[]) =>
	spotifyGet<{ tracks: Array<FullTrack | null> }>('/tracks', {
		query: { ids: ids.join(',') }
	});

export const getTrack = (id: string) =>
	spotifyFetch<FullTrack>(`/tracks/${id}`, { allowNotFound: true });

/**
 * Up to 20 ids. Each album embeds its first 50 tracks, so this single call
 * also yields the track rows — no follow-up request unless total_tracks > 50.
 */
export const getAlbums = (ids: string[]) =>
	spotifyGet<{ albums: Array<FullAlbum | null> }>('/albums', {
		query: { ids: ids.join(',') }
	});

export const getAlbum = (id: string) =>
	spotifyFetch<FullAlbum>(`/albums/${id}`, { allowNotFound: true });

export const getAlbumTracks = (id: string, offset: number, limit = PAGE.albumTracks) =>
	spotifyGet<Paging<SimplifiedTrack>>(`/albums/${id}/tracks`, { query: { limit, offset } });

/** Up to 50 ids. The only source of genres and images for an artist. */
export const getArtists = (ids: string[]) =>
	spotifyGet<{ artists: Array<FullArtist | null> }>('/artists', {
		query: { ids: ids.join(',') }
	});

export const getArtist = (id: string) =>
	spotifyFetch<FullArtist>(`/artists/${id}`, { allowNotFound: true });

export const getArtistAlbums = (id: string, offset: number, limit = 50) =>
	spotifyGet<Paging<FullAlbum>>(`/artists/${id}/albums`, {
		query: { limit, offset, include_groups: 'album,single,compilation,appears_on' }
	});

export const getArtistTopTracks = (id: string) =>
	spotifyFetch<{ tracks: FullTrack[] }>(`/artists/${id}/top-tracks`, { allowNotFound: true });

// ------------------------------------------------------------ playlist writes
//
// The only endpoints in this file that change anything on Spotify. All need
// `playlist-modify-public`/`playlist-modify-private`, which an early grant does
// not carry — the app compares the stored scope against the configured one and
// asks for a re-authorization.

/** Both write endpoints take at most 100 uris per request. */
export const PLAYLIST_ITEMS_PER_REQUEST = 100;

/**
 * Creates a playlist. A private one is also set private with a second call:
 * every playlist Spotify has returned since August 2026 says `public: true`,
 * those created with `public: false` included, so whether the create alone
 * honours it can't be read back, and the second call costs one request.
 */
export async function createPlaylist(
	userId: string,
	body: { name: string; description?: string; public?: boolean }
): Promise<SimplifiedPlaylist> {
	const playlist = await spotifyGet<SimplifiedPlaylist>(`/users/${userId}/playlists`, {
		method: 'POST',
		body
	});
	if (body.public === false) {
		await changePlaylistDetails(playlist.id, { public: false });
		return { ...playlist, public: false };
	}
	return playlist;
}

/** Changes a playlist's name, description or visibility. */
export const changePlaylistDetails = (
	id: string,
	body: { name?: string; description?: string; public?: boolean }
) => spotifyFetch<null>(`/playlists/${id}`, { method: 'PUT', body });

/** Appends up to 100 uris to the end. */
export const addPlaylistItems = (id: string, uris: string[]) =>
	spotifyGet<{ snapshot_id: string }>(`/playlists/${id}/tracks`, {
		method: 'POST',
		body: { uris }
	});

/**
 * Removes every occurrence of up to 100 uris. Only Sortify calls it, when the
 * user un-ticks a playlist a song is in — never an automation, which only
 * appends. Safe to resend: removing what is already gone changes nothing.
 */
export const removePlaylistItems = (id: string, uris: string[]) =>
	spotifyGet<{ snapshot_id: string }>(`/playlists/${id}/tracks`, {
		method: 'DELETE',
		body: { tracks: uris.map((uri) => ({ uri })) }
	});

export const search = (q: string, types: string[], limit = 20) =>
	spotifyGet<Record<string, Paging<unknown>>>('/search', {
		query: { q, type: types.join(','), limit }
	});

/**
 * Public playlists matching a term, 50 at a time. Spotify-owned playlists come
 * back as `null` in their place (hidden from the Web API since Nov 2024).
 */
export const searchPlaylists = (q: string, offset = 0, limit = 50) =>
	spotifyGet<{ playlists: Paging<SimplifiedPlaylist | null> }>('/search', {
		query: { q, type: 'playlist', limit, offset }
	});

/** What discovering a playlist needs of each item: the recording and what to call it. */
export interface DiscoveryItem {
	is_local?: boolean;
	track: {
		id: string | null;
		name: string;
		external_ids?: { isrc?: string };
		artists: Array<{ id: string | null; name: string }>;
	} | null;
}

const DISCOVERY_ITEM_FIELDS = 'is_local,track(id,name,external_ids(isrc),artists(id,name))';

/**
 * Somebody else's playlist with its first 100 items, projected down to what
 * discovering it needs (`discover/`): one request for most playlists.
 */
export const getPlaylistForDiscovery = (id: string) =>
	spotifyGet<{
		name: string;
		description: string | null;
		snapshot_id: string;
		owner: { id: string; display_name: string | null } | null;
		images: Array<{ url: string }> | null;
		followers: { total: number } | null;
		tracks: Paging<DiscoveryItem>;
	}>(`/playlists/${id}`, {
		query: {
			fields: `name,description,snapshot_id,owner(id,display_name),images(url),followers(total),tracks(total,next,items(${DISCOVERY_ITEM_FIELDS}))`
		}
	});

/** The items past the first 100. */
export const getPlaylistItemsForDiscovery = (id: string, offset: number, limit = 100) =>
	spotifyGet<Paging<DiscoveryItem>>(`/playlists/${id}/tracks`, {
		query: {
			limit,
			offset,
			fields: `next,total,items(${DISCOVERY_ITEM_FIELDS})`
		}
	});

/** Follows a playlist; either `playlist-modify-*` scope covers it. Answers with no body. */
/** Saves up to 50 tracks to Liked Songs (`user-library-modify`). */
export const saveTracks = (ids: string[]) =>
	spotifyFetch<null>('/me/tracks', { method: 'PUT', body: { ids } });

export const followPlaylist = (id: string) =>
	spotifyFetch<null>(`/playlists/${id}/followers`, { method: 'PUT', body: { public: false } });

export const unfollowPlaylist = (id: string) =>
	spotifyFetch<null>(`/playlists/${id}/followers`, { method: 'DELETE' });

/** Splits an id list into API-sized batches. */
export function chunk<T>(items: T[], size: number): T[][] {
	const out: T[][] = [];
	for (let i = 0; i < items.length; i += size) out.push(items.slice(i, i + size));
	return out;
}
