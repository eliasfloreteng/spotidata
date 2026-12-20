import type { Task } from 'graphile-worker';
import { WATCH_EVERY_MS, watchOnce } from '../../sortify/activity.ts';
import { remind } from '../../sortify/inbox.ts';

/**
 * Sortify's weekly reminder: asks the model about the newly liked songs, then
 * tells the phones which are waiting (`sortify/inbox.ts`). A week with nothing
 * new, or no phone to tell, does nothing.
 */
export const sortifyRemind: Task = async (_payload, helpers) => {
	const result = await remind();
	helpers.logger.info(
		result.sent
			? `[sortify] reminded ${result.delivered} phone(s) of ${result.songs} new song(s), ${result.picked} with picks`
			: `[sortify] no reminder: ${result.reason}`
	);
};

const RADIO_WATCH_KEY = 'sortify:radio-watch';

/**
 * Keeps the radio's Live Activity current (`sortify/activity.ts`): one look at
 * Spotify, then the next look queued a few seconds out, for as long as the
 * phone holds an activity.
 */
export const sortifyRadioWatch: Task = async (_payload, helpers) => {
	if (!(await watchOnce())) return;
	await helpers.addJob('sortify:radio-watch', {}, {
		jobKey: RADIO_WATCH_KEY,
		jobKeyMode: 'replace',
		runAt: new Date(Date.now() + WATCH_EVERY_MS)
	});
};
