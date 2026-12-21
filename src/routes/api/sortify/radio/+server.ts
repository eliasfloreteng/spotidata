import { body, handle, json } from '$lib/server/sortify/http.ts';
import { radioState, startRadio } from '$lib/server/sortify/radio.ts';
import type { RequestHandler } from './$types';

/**
 * GET — the radio's queue as last written to its playlist, each song with its
 * suggestions and whether it has been decided since (`done`).
 *
 * POST {device, track?} — rebuilds the queue (fresh tracks, newly liked songs
 * and the backlog, mixed), writes it to the radio playlist if it changed and
 * plays it on `device`, from the top or from `track`. Answers the queue.
 */
export const GET: RequestHandler = ({ url }) => handle(url, async () => json(await radioState()));

export const POST: RequestHandler = ({ url, request }) =>
	handle(url, async () => {
		const input = await body<{ device?: unknown; track?: unknown }>(request);
		const device = typeof input.device === 'string' && input.device ? input.device : null;
		const track = typeof input.track === 'string' && input.track ? input.track : undefined;
		return json(await startRadio({ device, track }));
	});
