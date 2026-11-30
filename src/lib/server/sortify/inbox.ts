import { randomUUID } from 'node:crypto';
import { sql } from 'drizzle-orm';
import { db, query } from '../db/index.ts';
import { textArray } from '../db/arrays.ts';
import { apnsConfigured, sendPush, type ApnsEnvironment } from '../push/apns.ts';
import { judgeSongs } from './ai.ts';
import { OpenRouterError, OpenRouterUnavailable } from './openrouter.ts';
import { apply, context, picks, render, type ApplyResult, type CandidateJson, type Context } from './sort.ts';
import type { Candidate } from './engine.ts';

/**
 * Newly liked songs, and the weekly reminder to sort them.
 *
 * The inbox is the liked songs of the last month that sit in no eligible
 * playlist and that the user has not been through, newest first, each with the
 * playlists to tick. Unlike the sort queue it ignores play counts: a song liked
 * on Tuesday has had no time to be played twice.
 *
 * Once a week `sortify:remind` asks the model about every song in it that the
 * model has not seen, so the suggestions are ready before the phone asks, then
 * tells the phones about the songs liked since the last reminder. The
 * notification opens the inbox, or accepts the picks for exactly the songs it
 * named (`acceptPicks`), adding them without turning down the rest: those were
 * never looked at.
 */

/** How far back the inbox looks. Older songs are still in the feed and the sort queue. */
export const INBOX_DAYS = 30;
/** What the first reminder covers, with no earlier one to look from. */
const FIRST_DAYS = 7;
const DAY_MS = 86_400_000;
/** Songs per model request, as the app asks it. */
const JUDGE_BATCH = 10;
/** Sortify's bundle id, which APNs routes by. */
const TOPIC = 'se.floreteng.reelsforspotify';

// --------------------------------------------------------------- the inbox

function newlyLiked(ctx: Context, since: number): Candidate[] {
	return ctx.snapshot.candidates
		.filter((c) => c.likedAt >= since && c.inPlaylists.length === 0 && !ctx.decisions.reviewed.has(c.song))
		.sort((a, b) => b.likedAt - a.likedAt);
}

export interface InboxJson {
	/** The oldest like it looks back to. */
	since: string;
	/** Songs with at least one playlist ticked. */
	picked: number;
	songs: Array<CandidateJson & { liked_at: string }>;
}

export async function inbox(): Promise<InboxJson> {
	const ctx = await context(1);
	const since = Date.now() - INBOX_DAYS * DAY_MS;
	const list = newlyLiked(ctx, since);
	const likedAt = new Map(list.map((c) => [c.song, c.likedAt]));
	const songs = (await render(ctx, list)).map((c) => ({
		...c,
		liked_at: new Date(likedAt.get(c.song)!).toISOString()
	}));
	return { since: new Date(since).toISOString(), picked: songs.filter((s) => s.selected.length > 0).length, songs };
}

/** Asks the model about every song in the inbox it has not seen. Without a model the data alone suggests. */
async function judgeInbox(ctx: Context): Promise<void> {
	const unasked = newlyLiked(ctx, Date.now() - INBOX_DAYS * DAY_MS).filter((c) => !ctx.ai.asked.has(c.song));
	for (let i = 0; i < unasked.length; i += JUDGE_BATCH) {
		try {
			await judgeSongs(unasked.slice(i, i + JUDGE_BATCH), ctx.snapshot);
		} catch (err) {
			if (err instanceof OpenRouterUnavailable) return;
			if (!(err instanceof OpenRouterError)) throw err;
			console.warn(`[sortify] the model failed on the inbox: ${err.message}`);
		}
	}
}

// --------------------------------------------------------------- phones

export async function registerDevice(token: string, environment: ApnsEnvironment): Promise<void> {
	await db.execute(sql`
		insert into sortify_devices (token, environment) values (${token}, ${environment})
		on conflict (token) do update set environment = excluded.environment, updated_at = now()
	`);
}

export async function forgetDevice(token: string): Promise<void> {
	await db.execute(sql`delete from sortify_devices where token = ${token}`);
}

async function devices() {
	return query<{ token: string; environment: ApnsEnvironment }>(sql`select token, environment from sortify_devices`);
}

// --------------------------------------------------------------- the reminder

export type RemindResult =
	| { sent: true; digest: string; songs: number; picked: number; waiting: number; delivered: number }
	| { sent: false; reason: string };

export interface RemindOptions {
	/** Tell about the whole inbox, not only what was liked since the last reminder. */
	everything?: boolean;
}

/**
 * Prepares the suggestions for the newly liked songs and tells the phones.
 * Records the reminder only once a phone took it, so a week nobody heard about
 * is still told the next time.
 */
export async function remind({ everything = false }: RemindOptions = {}): Promise<RemindResult> {
	if (!apnsConfigured()) return { sent: false, reason: 'APNs is not configured (APNS_KEY, APNS_KEY_ID, APNS_TEAM_ID).' };
	const phones = await devices();
	if (phones.length === 0) return { sent: false, reason: 'No phone has asked for reminders.' };

	const last = await query<{ at: number | null }>(sql`
		select (extract(epoch from max(created_at)) * 1000)::bigint as at from sortify_digests
	`);
	const now = Date.now();
	const floor = now - INBOX_DAYS * DAY_MS;
	const since = everything ? floor : Math.max(floor, last[0]?.at ?? now - FIRST_DAYS * DAY_MS);

	let ctx = await context(1);
	if (newlyLiked(ctx, since).length === 0) return { sent: false, reason: 'Nothing new to sort.' };
	await judgeInbox(ctx);

	// Again, now with the model's verdicts.
	ctx = await context(1);
	const fresh = newlyLiked(ctx, since);
	const waiting = newlyLiked(ctx, floor).length;
	const picked = fresh.map((c) => picks(ctx, c));
	const digest = randomUUID();
	const results = await sendPush(phones, {
		topic: TOPIC,
		collapseId: 'sortify-reminder',
		payload: {
			aps: {
				alert: message(ctx, fresh.length, picked),
				sound: 'default',
				badge: waiting,
				'thread-id': 'sortify-reminder',
				// Only a reminder with picks offers to accept them.
				category: picked.some((p) => p.length > 0) ? 'SORTIFY_PICKS' : 'SORTIFY_INBOX'
			},
			sortify: { digest }
		}
	});

	let delivered = 0;
	for (const [token, result] of results) {
		if (result.ok) delivered++;
		else if (result.gone) await forgetDevice(token);
		else console.warn(`[sortify] APNs refused the reminder: ${result.status} ${result.reason ?? ''}`);
	}
	if (delivered === 0) return { sent: false, reason: 'APNs delivered it to no phone.' };

	const songs = picked.filter((p) => p.length > 0).length;
	await db.execute(sql`
		insert into sortify_digests (id, song_keys, picked, delivered)
		values (${digest}, ${textArray(fresh.map((c) => c.song))}, ${songs}, ${delivered})
	`);
	return { sent: true, digest, songs: fresh.length, picked: songs, waiting, delivered };
}

/** "6 new liked songs to sort" / "4 have a playlist picked out, mostly Disco and Indie Summer." */
function message(ctx: Context, count: number, picked: string[][]): { title: string; body: string } {
	const title = count === 1 ? 'A new liked song to sort' : `${count} new liked songs to sort`;
	const withPicks = picked.filter((p) => p.length > 0).length;
	if (withPicks === 0) {
		return { title, body: count === 1 ? 'Nothing obvious fits it yet. Have a look where it belongs.' : 'Nothing obvious fits them yet. Have a look where they belong.' };
	}
	const tally = new Map<string, number>();
	for (const id of picked.flat()) tally.set(id, (tally.get(id) ?? 0) + 1);
	const names = [...tally]
		.sort((a, b) => b[1] - a[1])
		.map(([id]) => ctx.snapshot.profileById.get(id)?.name)
		.filter((n): n is string => !!n)
		.slice(0, 2);
	const into = names.length === 2 ? `${names[0]} and ${names[1]}` : (names[0] ?? 'your playlists');
	const who =
		withPicks === count ? (count === 1 ? 'It has a playlist' : 'All have a playlist') : `${withPicks} have a playlist`;
	return { title, body: `${who} picked out, like ${into}. Accept the picks or look them over.` };
}

// --------------------------------------------------------------- accepting from the notification

export class UnknownDigest extends Error {
	constructor() {
		super('That reminder is not known here.');
		this.name = 'UnknownDigest';
	}
}

/**
 * Adds each song to the playlists that would be ticked for it now, without
 * turning down the others. Songs sorted since, or with nothing strong, are
 * left alone. `digest` names a reminder's songs; `songs` names them directly.
 */
export async function acceptPicks({ digest, songs }: { digest?: string; songs?: string[] }): Promise<ApplyResult> {
	let keys = songs ?? [];
	if (digest) {
		const rows = await query<{ song_keys: string[] }>(sql`
			select song_keys from sortify_digests where id::text = ${digest}
		`);
		if (!rows[0]) throw new UnknownDigest();
		keys = rows[0].song_keys;
	}
	const ctx = await context(1);
	const rows = keys
		.map((k) => ctx.snapshot.candidateBySong.get(k))
		.filter((c): c is Candidate => !!c && c.inPlaylists.length === 0 && !ctx.decisions.reviewed.has(c.song))
		.map((c) => ({ song: c.song, playlists: picks(ctx, c) }))
		.filter((r) => r.playlists.length > 0);
	if (rows.length === 0) return { songs: 0, adds: 0, playlists: 0, membership: {} };
	return apply(rows, 1, { dismissRest: false });
}

/** For the app's settings: whether reminders can go out and when the last one did. */
export async function reminderStatus() {
	const rows = await query<{ devices: number; last: string | null }>(sql`
		select (select count(*)::int from sortify_devices) as devices,
		       (select to_char(max(created_at) at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"') from sortify_digests) as last
	`);
	return { configured: apnsConfigured(), devices: rows[0]?.devices ?? 0, last_sent_at: rows[0]?.last ?? null };
}
