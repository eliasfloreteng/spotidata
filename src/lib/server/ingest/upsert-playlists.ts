import { eq, inArray, sql } from 'drizzle-orm';
import { db } from '../db/index.ts';
import { playlistImages, playlistTracks, playlists } from '../db/schema/index.ts';
import { isFullTrack, type PlaylistTrackItem, type SimplifiedPlaylist } from '../spotify/types.ts';
import { chunkIds, chunkRows, dedupeBy, withTx, wouldChange, type Executor } from './_bulk.ts';
import { isCatalogTrack, upsertFullTracks } from './upsert-tracks.ts';
import { upsertPublicUsers } from './upsert-users.ts';

/**
 * Playlist metadata only. `itemsSyncedSnapshotId` / `itemsSyncedAt` are
 * deliberately untouched: they claim the stored items match a snapshot, which
 * is a promise only the item sync is in a position to make.
 *
 * `listed`: the playlists come from the account's own listing
 * (`/me/playlists`), which is proof each is in the library again. A playlist
 * fetched by id (a page, an automation source, one Deckhand keeps by its
 * link) proves nothing of the sort, so it keeps whatever `removedAt` it had.
 */
export async function upsertPlaylists(
	input: SimplifiedPlaylist[],
	meId: string,
	on?: Executor,
	{ listed = true }: { listed?: boolean } = {}
): Promise<void> {
	const list = dedupeBy(input, (p) => p.id);
	if (list.length === 0) return;

	// Owners are the FK target.
	await upsertPublicUsers(list.map((p) => p.owner).filter((o) => o?.id != null));

	const rows = list.map((p) => ({
		id: p.id,
		name: p.name,
		description: p.description ?? null,
		ownerId: p.owner?.id ?? null,
		isOwned: p.owner?.id === meId,
		collaborative: p.collaborative ?? false,
		public: p.public ?? null,
		snapshotId: p.snapshot_id,
		totalTracks: p.tracks?.total ?? null,
		href: p.href ?? null,
		uri: p.uri,
		externalUrls: p.external_urls ?? {}
	}));

	const set = {
		name: sql`excluded.name`,
		description: sql`coalesce(excluded.description, ${playlists.description})`,
		ownerId: sql`coalesce(excluded.owner_id, ${playlists.ownerId})`,
		isOwned: sql`excluded.is_owned`,
		collaborative: sql`excluded.collaborative`,
		// null means "not visible to us", not "made private".
		public: sql`coalesce(excluded.public, ${playlists.public})`,
		snapshotId: sql`excluded.snapshot_id`,
		totalTracks: sql`coalesce(excluded.total_tracks, ${playlists.totalTracks})`,
		href: sql`coalesce(excluded.href, ${playlists.href})`,
		uri: sql`coalesce(excluded.uri, ${playlists.uri})`,
		externalUrls: sql`coalesce(nullif(excluded.external_urls, '{}'::jsonb), ${playlists.externalUrls})`,
		// Seeing it in the listing again is proof it came back.
		removedAt: listed ? sql`null::timestamptz` : sql`${playlists.removedAt}`
	};

	await withTx(on, async (tx) => {
		for (const part of chunkRows(rows)) {
			await tx
				.insert(playlists)
				.values(part)
				.onConflictDoUpdate({
					target: playlists.id,
					set: { ...set, updatedAt: sql`now()` },
					// The engine has the whole listing read every ten minutes, and
					// nearly every time nothing in it has changed.
					setWhere: wouldChange(playlists, set)
				});
		}

		await replacePlaylistImages(tx, list);
	});
}

/**
 * Drops every stored item of a playlist. Separate from the insert so a paged
 * sync can clear once and then append page by page — inside one transaction if
 * the caller passes one — instead of deleting the tail it just wrote.
 */
export async function clearPlaylistItems(playlistId: string, on?: Executor): Promise<void> {
	const exec = on ?? db;
	await exec.delete(playlistTracks).where(eq(playlistTracks.playlistId, playlistId));
}

/**
 * Writes one page of playlist items. The PK is (playlist_id, position), so the
 * caller's page offset is what makes the rows addressable; a track repeated in
 * a playlist must stay repeated.
 */
export async function replacePlaylistItems(
	playlistId: string,
	items: PlaylistTrackItem[],
	startOffset: number,
	on?: Executor
): Promise<void> {
	if (items.length === 0) return;

	await withTx(on, async (tx) => {
		// The catalog row has to exist before playlist_tracks.track_id can point
		// at it. Episodes and local files never get one.
		await upsertFullTracks(
			items.map((i) => i.track).filter(isFullTrack).filter(isCatalogTrack),
			tx
		);

		const rows = items.map((item, index) => {
			const track = item.track;
			const catalog = isFullTrack(track) && isCatalogTrack(track) ? track : null;
			// Local files and episodes have no catalog row; keeping their label is
			// the difference between a named entry and a hole in the playlist.
			const unlinked = catalog === null ? track : null;
			return {
				playlistId,
				position: startOffset + index,
				trackId: catalog?.id ?? null,
				addedAt: item.added_at ? new Date(item.added_at) : null,
				addedById: item.added_by?.id ?? null,
				isLocal: item.is_local ?? false,
				localName: unlinked?.name ?? null,
				localArtist: isFullTrack(unlinked) ? (unlinked.artists?.[0]?.name ?? null) : null
			};
		});

		for (const part of chunkRows(rows)) {
			await tx
				.insert(playlistTracks)
				.values(part)
				.onConflictDoUpdate({
					target: [playlistTracks.playlistId, playlistTracks.position],
					set: {
						trackId: sql`excluded.track_id`,
						addedAt: sql`excluded.added_at`,
						addedById: sql`excluded.added_by_id`,
						isLocal: sql`excluded.is_local`,
						localName: sql`excluded.local_name`,
						localArtist: sql`excluded.local_artist`
					}
				});
		}
	});
}

/**
 * What makes a cover the same cover. Spotify serves some of them from a pool of
 * CDN hosts (`image-cdn-ak`, `image-cdn-fa`, …) and names a different one from
 * one response to the next; the path is the image's id and works on them all.
 */
function coverKey(img: { url: string; width: number | null; height: number | null }): string {
	const url = img.url.replace(/^https:\/\/image-cdn-[a-z0-9]+\.spotifycdn\.com\//, 'image-cdn:');
	return JSON.stringify([url, img.width ?? null, img.height ?? null]);
}

/** Replaces the covers that differ from the stored ones, and writes nothing for the rest. */
async function replacePlaylistImages(tx: Executor, list: SimplifiedPlaylist[]): Promise<void> {
	// `images` is null for playlists whose cover Spotify has not rendered yet.
	const sent = list.filter((p) => p.images?.length);
	if (sent.length === 0) return;

	const stored = new Map<string, string[]>();
	for (const ids of chunkIds(sent.map((p) => p.id))) {
		const rows = await tx
			.select()
			.from(playlistImages)
			.where(inArray(playlistImages.playlistId, ids))
			.orderBy(playlistImages.playlistId, playlistImages.position);
		for (const row of rows) {
			const keys = stored.get(row.playlistId);
			if (keys) keys.push(coverKey(row));
			else stored.set(row.playlistId, [coverKey(row)]);
		}
	}
	const withImages = sent.filter(
		(p) => stored.get(p.id)?.join() !== (p.images ?? []).map(coverKey).join()
	);
	if (withImages.length === 0) return;

	for (const ids of chunkIds(withImages.map((p) => p.id))) {
		await tx.delete(playlistImages).where(inArray(playlistImages.playlistId, ids));
	}

	const rows = withImages.flatMap((p) =>
		(p.images ?? []).map((img, position) => ({
			playlistId: p.id,
			position,
			url: img.url,
			width: img.width,
			height: img.height
		}))
	);
	for (const part of chunkRows(rows)) {
		await tx
			.insert(playlistImages)
			.values(part)
			.onConflictDoUpdate({
				target: [playlistImages.playlistId, playlistImages.position],
				set: { url: sql`excluded.url`, width: sql`excluded.width`, height: sql`excluded.height` }
			});
	}
}
