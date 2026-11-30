import { body, handle, json } from '$lib/server/sortify/http.ts';
import { remind } from '$lib/server/sortify/inbox.ts';
import type { RequestHandler } from './$types';

/**
 * POST {everything?: bool} — sends the weekly reminder now: the songs liked
 * since the last one, or with `everything` the whole inbox. Answers
 * `{sent: true, digest, songs, picked, waiting, delivered}` or
 * `{sent: false, reason}`. The model may be asked first, so it can take a
 * minute.
 */
export const POST: RequestHandler = ({ url, request }) =>
	handle(url, async () => {
		const input = await body<{ everything?: unknown }>(request);
		return json(await remind({ everything: input.everything === true }));
	});
