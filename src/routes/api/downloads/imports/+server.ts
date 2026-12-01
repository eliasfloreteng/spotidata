import { error, json } from '@sveltejs/kit';
import { importFile } from '$lib/server/engine/client.ts';
import { engineRoute } from '$lib/server/engine/http.ts';
import type { RequestHandler } from './$types';

/**
 * `?name=`, the file as the body: files an audio file of your own in the
 * music folder through Deckhand's engine, as the apps' imports do. The body
 * is the File itself, not a form, and streams through to the engine without
 * being held here (`BODY_SIZE_LIMIT` is lifted for the history upload; the
 * engine keeps its own ceiling). Answers the engine's `Imported`: 201 when the
 * file was added, 200 when the folder had the recording already, 422 with the
 * reason when it can't go on the stick.
 */
export const POST: RequestHandler = async ({ request, url }) => {
	// Only the name: the engine names the file from its tags, or from this.
	const name = (url.searchParams.get('name') ?? '').split(/[\\/]/).pop()?.trim().slice(0, 255);
	if (!name) error(400, 'Expected ?name= the file’s name.');
	if (!request.body) error(400, 'Send the file as the body.');
	const body = request.body;
	return engineRoute(async () => {
		const imported = await importFile(name, body);
		return json(imported, { status: imported.added ? 201 : 200, headers: { 'cache-control': 'no-store' } });
	});
};
