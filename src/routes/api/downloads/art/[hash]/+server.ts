import { error } from '@sveltejs/kit';
import { engineBlob } from '$lib/server/engine/client.ts';
import { engineRoute } from '$lib/server/engine/http.ts';
import type { RequestHandler } from './$types';

/**
 * A music folder file's cover, from the engine's blobs: the art it took from
 * the file's tags, for files Spotify has no cover of. Named by its hash, so
 * it never changes.
 */
export const GET: RequestHandler = async ({ params }) => {
	if (!/^[0-9a-f]{64}$/.test(params.hash)) error(400, 'Not a blob hash.');
	return engineRoute(async () => {
		const res = await engineBlob(params.hash);
		return new Response(res.body, {
			headers: {
				'content-type': res.headers.get('content-type') ?? 'image/jpeg',
				'cache-control': 'public, max-age=31536000, immutable'
			}
		});
	});
};
