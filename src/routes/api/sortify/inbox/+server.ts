import { handle, json } from '$lib/server/sortify/http.ts';
import { inbox } from '$lib/server/sortify/inbox.ts';
import type { RequestHandler } from './$types';

/**
 * GET — the newly liked songs: liked in the last month, in no eligible
 * playlist and not yet reviewed, newest first, whatever their play count. Each
 * is a sort-queue song (`selected` is what to tick) with `liked_at`. Apply them
 * with POST /sort/apply, ask the model with POST /sort/judge.
 */
export const GET: RequestHandler = ({ url }) => handle(url, async () => json(await inbox()));
