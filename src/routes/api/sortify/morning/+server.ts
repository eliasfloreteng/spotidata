import { body, handle, json } from '$lib/server/sortify/http.ts';
import { startMorning } from '$lib/server/sortify/morning.ts';
import type { RequestHandler } from './$types';

/**
 * POST {device?, wait?, dry_run?} — the morning mix: rebuilds the Vakna
 * playlist (favourites at random, a few fresh tracks) and plays it on the
 * phone once Spotify shows it as a device, waiting up to `wait` seconds
 * (default 40). `device` is an id or part of a name; by default the phone.
 * Called by the "Alarm is stopped" Shortcut right after it opens Spotify.
 * 409 `no_device` when the phone never showed up.
 */
export const POST: RequestHandler = ({ url, request }) =>
	handle(url, async () => {
		const input = await body<{ device?: unknown; wait?: unknown; dry_run?: unknown }>(request);
		const device = typeof input.device === 'string' && input.device ? input.device : null;
		const wait = typeof input.wait === 'number' ? input.wait : undefined;
		return json(await startMorning({ device, wait, dryRun: input.dry_run === true }));
	});
