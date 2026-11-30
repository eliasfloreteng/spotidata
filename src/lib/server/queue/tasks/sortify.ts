import type { Task } from 'graphile-worker';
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
