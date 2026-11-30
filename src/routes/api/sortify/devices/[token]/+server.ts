import { handle } from '$lib/server/sortify/http.ts';
import { forgetDevice } from '$lib/server/sortify/inbox.ts';
import type { RequestHandler } from './$types';

/** DELETE — this phone no longer wants reminders. */
export const DELETE: RequestHandler = ({ url, params }) =>
	handle(url, async () => {
		await forgetDevice(params.token.toLowerCase());
		return new Response(null, { status: 204 });
	});
