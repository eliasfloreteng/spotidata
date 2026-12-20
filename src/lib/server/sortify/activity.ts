import { sql } from 'drizzle-orm';
import { db, query } from '../db/index.ts';
import { sendPush, type ApnsEnvironment } from '../push/apns.ts';
import { spotifyLink } from '../../utils/spotify-uri.ts';
import { eligiblePlaylists } from './catalog.ts';
import { state as playerState } from './player.ts';
import { describe, type RadioItem } from './radio.ts';

/**
 * The radio's Live Activity: the song playing and its best pick on the lock
 * screen, kept current by push while the phone is locked and Sortify suspended.
 *
 * The phone hands over the activity's push token when the radio starts. While
 * one is held, `sortify:radio-watch` reads what Spotify plays every few seconds
 * (one request, from the shared rate budget) and pushes an update when the
 * song changes or playback pauses or resumes. When Spotify has left the radio
 * for a while, or the activity is older than Apple lets one run, it pushes the
 * end and forgets the token.
 */

const TOPIC = 'se.floreteng.reelsforspotify.push-type.liveactivity';
/** How often Spotify is read while an activity runs. */
export const WATCH_EVERY_MS = 8_000;
/** Ended after this long away from the radio (another context, or paused). */
const IDLE_MS = 20 * 60_000;
/** Apple ends a Live Activity after eight hours anyway. */
const MAX_AGE_MS = 8 * 3_600_000;

/** What the activity shows; the keys match the app's `RadioActivityAttributes.ContentState`. */
export interface ActivityContent {
	trackID: string;
	title: string;
	artist: string;
	kind: RadioItem['kind'];
	pickID: string | null;
	pickName: string | null;
	/** Already decided: what was done, for the lock screen to say. */
	outcome: string | null;
	isPlaying: boolean;
}

interface ActivityRow {
	playlist_id: string | null;
	activity_token: string | null;
	activity_environment: ApnsEnvironment | null;
	started_at: string;
}

export async function registerActivity(token: string, environment: ApnsEnvironment): Promise<void> {
	await db.execute(sql`
		update sortify_radio
		   set activity_token = ${token}, activity_environment = ${environment}, updated_at = now()
		 where id = 1
	`);
	watcher.last = null;
	watcher.awaySince = null;
}

export async function forgetActivity(): Promise<void> {
	await db.execute(sql`
		update sortify_radio set activity_token = null, activity_environment = null, updated_at = now() where id = 1
	`);
}

/** The activity's content for one song of the radio's queue. */
export async function contentFor(trackId: string, isPlaying: boolean): Promise<ActivityContent | null> {
	const [item] = await describe([trackId]);
	if (!item) return null;
	const eligible = new Map((await eligiblePlaylists()).map((p) => [p.id, p.name]));
	const ids = item.kind === 'fresh' ? (item.card?.playlists ?? []) : (item.suggestions ?? []).map((s) => s.playlist);
	const pickID = ids.find((id) => eligible.has(id) && !item.track.in.includes(id)) ?? null;
	const filedIn = item.track.in.filter((id) => eligible.has(id)).map((id) => eligible.get(id)!);
	return {
		trackID: item.track.id,
		title: item.track.name,
		artist: item.track.artists.map((a) => a.name).join(', '),
		kind: item.kind,
		pickID,
		pickName: pickID ? eligible.get(pickID)! : null,
		outcome: filedIn.length > 0 ? `In ${filedIn.join(', ')}` : item.done ? 'Decided' : null,
		isPlaying
	};
}

/** What the watcher saw last, in this worker's memory: a restart costs one extra push at most. */
const watcher: { last: string | null; awaySince: number | null } = { last: null, awaySince: null };

/**
 * One look at Spotify. Answers whether to look again: false once there is no
 * activity to keep current.
 */
export async function watchOnce(): Promise<boolean> {
	const [row] = await query<ActivityRow>(sql`
		select playlist_id, activity_token, activity_environment, started_at::text as started_at
		  from sortify_radio where id = 1
	`);
	if (!row?.activity_token || !row.activity_environment || !row.playlist_id) return false;
	const device = [{ token: row.activity_token, environment: row.activity_environment }];

	if (Date.now() - new Date(row.started_at).getTime() > MAX_AGE_MS) {
		await end(device);
		return false;
	}

	const now = await playerState().catch(() => null);
	const onRadio = now?.context_uri === spotifyLink('playlist', row.playlist_id, 'uri') && now.track_id !== null;
	if (!onRadio || !now?.is_playing) {
		watcher.awaySince ??= Date.now();
		if (Date.now() - watcher.awaySince > IDLE_MS) {
			await end(device);
			return false;
		}
	} else {
		watcher.awaySince = null;
	}
	if (!onRadio || !now?.track_id) return true;

	const key = `${now.track_id}|${now.is_playing}`;
	if (key === watcher.last) return true;
	const content = await contentFor(now.track_id, now.is_playing);
	if (!content) return true;
	const results = await sendPush(device, {
		topic: TOPIC,
		pushType: 'liveactivity',
		// A pause or resume can wait; a new song can't.
		priority: watcher.last?.startsWith(`${now.track_id}|`) ? 5 : 10,
		payload: { aps: { timestamp: Math.floor(Date.now() / 1000), event: 'update', 'content-state': content } }
	});
	const result = results.get(device[0]!.token);
	if (result?.gone) {
		await forgetActivity();
		return false;
	}
	if (result?.ok) watcher.last = key;
	return true;
}

async function end(device: Array<{ token: string; environment: ApnsEnvironment }>): Promise<void> {
	await sendPush(device, {
		topic: TOPIC,
		pushType: 'liveactivity',
		priority: 10,
		payload: { aps: { timestamp: Math.floor(Date.now() / 1000), event: 'end', 'dismissal-date': Math.floor(Date.now() / 1000) } }
	});
	await forgetActivity();
	watcher.last = null;
	watcher.awaySince = null;
}
