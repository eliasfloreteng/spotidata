import { token, upstream, WebPlayerError } from './web-player.ts';

/**
 * Spotify's GraphQL API for its own clients (`pathfinder`), with the same
 * anonymous embed token as `web-player.ts`: no account and no scope, and not
 * the Web API's quota, so nothing here spends from the Postgres bucket.
 *
 * Discovering playlists needs it for Spotify's own playlists, which the Web API
 * hides: an artist's page lists the ones that feature the artist and the ones
 * listeners discovered them on, and `fetchPlaylist` reads any playlist with its
 * follower count.
 *
 * Every operation is a persisted query named by a hash that changes when
 * Spotify ships a new web player. The ones below were current on 2026-12-03;
 * when Spotify answers 412 ("Invalid query hash"), the current one is read out
 * of the web player's bundle once and remembered until the process restarts.
 */

const ENDPOINT = 'https://api-partner.spotify.com/pathfinder/v2/query';
const WEB_PLAYER = 'https://open.spotify.com/';
const TIMEOUT_MS = 15_000;
/** Any track that exists: the embed page a token is scraped from. */
const SEED_TRACK = '11dFghVXANMlKmJXsNCbNl';
const UA =
	'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0 Safari/537.36';

const HASHES: Record<string, string> = {
	queryArtistOverview: 'eafb1620d783ece118e72fbfede2b0064483e029d3c1aafafa1c2de0e25a89e7',
	fetchPlaylist: '9d10e82a075b6d371a5a8161fc8b1b802ca55971d52bb79d127a0251a432c57e'
};

/** Reads every `"<operation>","query","<hash>"` out of the web player's scripts. */
async function currentHashes(): Promise<Record<string, string>> {
	return upstream('/web-player bundle', async () => {
		const html = await (await fetch(WEB_PLAYER, { headers: { 'User-Agent': UA }, signal: AbortSignal.timeout(TIMEOUT_MS) })).text();
		const scripts = [...html.matchAll(/<script[^>]+src="([^"]+web-player[^"]*\.js)"/g)].map((m) => m[1]!);
		const found: Record<string, string> = {};
		for (const src of scripts) {
			const js = await (await fetch(new URL(src, WEB_PLAYER), { headers: { 'User-Agent': UA }, signal: AbortSignal.timeout(TIMEOUT_MS) })).text();
			for (const m of js.matchAll(/"([A-Za-z]+)","(?:query|mutation)","([0-9a-f]{64})"/g)) found[m[1]!] = m[2]!;
		}
		return found;
	});
}

async function query<T>(operationName: string, variables: object): Promise<T> {
	for (let attempt = 0; ; attempt++) {
		const bearer = await token(SEED_TRACK, attempt === 1);
		const result = await upstream(`/pathfinder ${operationName}`, async () => {
			const res = await fetch(ENDPOINT, {
				method: 'POST',
				headers: {
					Authorization: `Bearer ${bearer}`,
					'Content-Type': 'application/json',
					Accept: 'application/json',
					'app-platform': 'WebPlayer'
				},
				body: JSON.stringify({
					variables,
					operationName,
					extensions: { persistedQuery: { version: 1, sha256Hash: HASHES[operationName] } }
				}),
				signal: AbortSignal.timeout(TIMEOUT_MS)
			});
			if (res.ok) return { body: (await res.json()) as { data?: T } };
			if (res.status === 401 && attempt === 0) return 'renew' as const;
			if (res.status === 412 && attempt < 2) return 'rehash' as const;
			const retryAfter = Number.parseInt(res.headers.get('retry-after') ?? '', 10);
			throw new WebPlayerError(res.status, `/pathfinder ${operationName}`, Number.isFinite(retryAfter) ? retryAfter : undefined);
		});
		if (result === 'renew') continue;
		if (result === 'rehash') {
			const fresh = (await currentHashes())[operationName];
			if (!fresh || fresh === HASHES[operationName]) {
				throw new WebPlayerError(412, `/pathfinder ${operationName} (no current hash)`);
			}
			HASHES[operationName] = fresh;
			continue;
		}
		if (!result.body.data) throw new WebPlayerError(502, `/pathfinder ${operationName} (no data)`);
		return result.body.data;
	}
}

const PLAYLIST_URI = /^spotify:playlist:([A-Za-z0-9]{22})$/;
const TRACK_URI = /^spotify:track:([A-Za-z0-9]{22})$/;
const ARTIST_URI = /^spotify:artist:([A-Za-z0-9]{22})$/;
const USER_URI = /^spotify:user:(.+)$/;

/** Spotify's own playlists all carry this prefix ("37i9dQZF1DX…"). */
export const isSpotifyOwned = (id: string, ownerName?: string | null) =>
	id.startsWith('37i9dQZF1') || ownerName === 'Spotify';

export interface ArtistPagePlaylist {
	id: string;
	name: string;
	description: string | null;
	/** "spotify" for Spotify's own, else the user id when the page says it. */
	ownerId: string | null;
	ownerName: string | null;
	imageUrl: string | null;
}

interface PlaylistNode {
	__typename?: string;
	uri?: string;
	name?: string;
	description?: string;
	images?: { items?: Array<{ sources?: Array<{ url?: string }> }> };
	ownerV2?: { data?: { name?: string; uri?: string } };
}

interface ArtistOverview {
	artistUnion?: {
		relatedContent?: {
			featuringV2?: { items?: Array<{ data?: PlaylistNode }> };
			discoveredOnV2?: { items?: Array<{ data?: PlaylistNode }> };
		};
	};
}

function toPlaylist(node: PlaylistNode | undefined): ArtistPagePlaylist | null {
	if (node?.__typename !== 'Playlist') return null;
	const id = node.uri?.match(PLAYLIST_URI)?.[1];
	if (!id) return null;
	const ownerName = node.ownerV2?.data?.name ?? null;
	const spotify = isSpotifyOwned(id, ownerName);
	return {
		id,
		name: node.name ?? '',
		description: node.description || null,
		ownerId: spotify ? 'spotify' : (node.ownerV2?.data?.uri?.match(USER_URI)?.[1] ?? null),
		ownerName,
		imageUrl: node.images?.items?.[0]?.sources?.[0]?.url ?? null
	};
}

/**
 * The playlists an artist's page shows: the ones featuring them (Spotify's
 * own, "This Is …" and its editorial lists) and the ones listeners discovered
 * them on (Spotify's and everyone else's).
 */
export async function artistPagePlaylists(artistId: string): Promise<ArtistPagePlaylist[]> {
	const data = await query<ArtistOverview>('queryArtistOverview', {
		uri: `spotify:artist:${artistId}`,
		locale: '',
		includePrerelease: false
	});
	const related = data.artistUnion?.relatedContent;
	return [...(related?.featuringV2?.items ?? []), ...(related?.discoveredOnV2?.items ?? [])].flatMap(
		(i) => toPlaylist(i.data) ?? []
	);
}

export interface PathfinderPlaylist {
	name: string;
	description: string | null;
	imageUrl: string | null;
	ownerName: string | null;
	followers: number | null;
	revisionId: string | null;
	total: number;
	tracks: Array<{ id: string; title: string; artistIds: string[]; artistNames: string[] }>;
}

interface FetchPlaylist {
	playlistV2?: {
		__typename?: string;
		name?: string;
		description?: string;
		followers?: number;
		revisionId?: string;
		images?: { items?: Array<{ sources?: Array<{ url?: string }> }> };
		ownerV2?: { data?: { name?: string } };
		content?: {
			totalCount?: number;
			items?: Array<{
				itemV2?: {
					data?: {
						__typename?: string;
						uri?: string;
						name?: string;
						artists?: { items?: Array<{ uri?: string; profile?: { name?: string } }> };
					};
				};
			}>;
		};
	};
}

/** Any playlist, Spotify's own included, up to `max` tracks. Null when it doesn't exist. */
export async function fetchPlaylist(id: string, max = 1000): Promise<PathfinderPlaylist | null> {
	let out: PathfinderPlaylist | null = null;
	for (let offset = 0; offset < max; offset += 100) {
		const data = await query<FetchPlaylist>('fetchPlaylist', {
			uri: `spotify:playlist:${id}`,
			offset,
			limit: 100,
			enableWatchFeedEntrypoint: false
		});
		const p = data.playlistV2;
		if (p?.__typename !== 'Playlist') return null;
		out ??= {
			name: p.name ?? '',
			description: p.description || null,
			imageUrl: p.images?.items?.[0]?.sources?.[0]?.url ?? null,
			ownerName: p.ownerV2?.data?.name ?? null,
			followers: p.followers ?? null,
			revisionId: p.revisionId ?? null,
			total: p.content?.totalCount ?? 0,
			tracks: []
		};
		const items = p.content?.items ?? [];
		for (const item of items) {
			const t = item.itemV2?.data;
			const trackId = t?.__typename === 'Track' ? t.uri?.match(TRACK_URI)?.[1] : undefined;
			if (!trackId) continue; // an episode, or a local file
			const artists = t?.artists?.items ?? [];
			out.tracks.push({
				id: trackId,
				title: t?.name ?? '',
				artistIds: artists.flatMap((a) => a.uri?.match(ARTIST_URI)?.[1] ?? []),
				artistNames: artists.map((a) => a.profile?.name ?? '')
			});
		}
		if (items.length < 100 || offset + 100 >= out.total) break;
	}
	return out;
}
