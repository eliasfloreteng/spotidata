import fs from 'node:fs';
import http2 from 'node:http2';
import { createPrivateKey, sign, type KeyObject } from 'node:crypto';
import { config } from '../config.ts';

/**
 * Apple's push service, spoken directly: a provider token signed with the
 * team's `.p8` key, then one HTTP/2 POST per device token. HTTP/2 is the only
 * protocol APNs accepts, so this uses `node:http2` rather than fetch, which
 * also keeps it runnable under the plain-Node worker.
 */

export type ApnsEnvironment = 'development' | 'production';

export interface ApnsMessage {
	/** The app's bundle id. */
	topic: string;
	payload: Record<string, unknown>;
	/** `liveactivity` updates or ends a Live Activity; its topic is the bundle id plus `.push-type.liveactivity`. */
	pushType?: 'alert' | 'background' | 'liveactivity';
	/** 10 delivers at once, 5 when the phone is next convenient. */
	priority?: 5 | 10;
	/** Replaces a notification with the same id still on the phone. */
	collapseId?: string;
}

export interface ApnsResult {
	ok: boolean;
	status: number;
	/** Apple's reason on failure, e.g. `BadDeviceToken`. */
	reason?: string;
	/** The token is dead for good: unregistered, malformed or for another app. Forget it. */
	gone: boolean;
}

const HOSTS: Record<ApnsEnvironment, string> = {
	development: 'https://api.sandbox.push.apple.com',
	production: 'https://api.push.apple.com'
};

/** Apple wants a fresh provider token at most every 20 minutes and at least every hour. */
const TOKEN_LIFE_MS = 40 * 60_000;
const TIMEOUT_MS = 15_000;

let key: KeyObject | null | undefined;
let token: { value: string; at: number } | null = null;

export function apnsConfigured(): boolean {
	return signingKey() !== null;
}

function signingKey(): KeyObject | null {
	if (key !== undefined) return key;
	const { keyPath, keyId, teamId } = config.apns;
	if (!keyPath || !keyId || !teamId) {
		key = null;
		return key;
	}
	try {
		key = createPrivateKey(fs.readFileSync(keyPath));
	} catch (err) {
		console.warn(`[apns] the key at ${keyPath} is unusable; notifications are off: ${String(err)}`);
		key = null;
	}
	return key;
}

const b64url = (value: object) => Buffer.from(JSON.stringify(value)).toString('base64url');

function providerToken(signer: KeyObject): string {
	if (token && Date.now() - token.at < TOKEN_LIFE_MS) return token.value;
	const head = b64url({ alg: 'ES256', kid: config.apns.keyId });
	const claims = b64url({ iss: config.apns.teamId, iat: Math.floor(Date.now() / 1000) });
	const signature = sign('sha256', Buffer.from(`${head}.${claims}`), { key: signer, dsaEncoding: 'ieee-p1363' });
	token = { value: `${head}.${claims}.${signature.toString('base64url')}`, at: Date.now() };
	return token.value;
}

/** Sends one message to each device, over one connection per APNs host. */
export async function sendPush(
	devices: Array<{ token: string; environment: ApnsEnvironment }>,
	message: ApnsMessage
): Promise<Map<string, ApnsResult>> {
	const results = new Map<string, ApnsResult>();
	const signer = signingKey();
	if (!signer || devices.length === 0) return results;
	const auth = `bearer ${providerToken(signer)}`;
	const body = JSON.stringify(message.payload);

	for (const environment of ['development', 'production'] as const) {
		const tokens = devices.filter((d) => d.environment === environment).map((d) => d.token);
		if (tokens.length === 0) continue;
		const session = http2.connect(HOSTS[environment]);
		// A connection failure also fails each request below; this only keeps it from being unhandled.
		session.on('error', () => {});
		try {
			for (const device of tokens) {
				const headers: http2.OutgoingHttpHeaders = {
					':method': 'POST',
					':path': `/3/device/${device}`,
					authorization: auth,
					'apns-topic': message.topic,
					'apns-push-type': message.pushType ?? 'alert',
					'apns-priority': String(message.priority ?? 10),
					'content-type': 'application/json'
				};
				if (message.collapseId) headers['apns-collapse-id'] = message.collapseId;
				results.set(device, await post(session, headers, body));
			}
		} finally {
			session.close();
		}
	}
	return results;
}

function post(session: http2.ClientHttp2Session, headers: http2.OutgoingHttpHeaders, body: string): Promise<ApnsResult> {
	return new Promise((resolve) => {
		const fail = (reason: string) => resolve({ ok: false, status: 0, reason, gone: false });
		let req: http2.ClientHttp2Stream;
		try {
			req = session.request(headers);
		} catch (err) {
			fail(String(err));
			return;
		}
		let status = 0;
		let text = '';
		req.setEncoding('utf8');
		req.setTimeout(TIMEOUT_MS, () => req.close(http2.constants.NGHTTP2_CANCEL));
		req.on('response', (h) => {
			status = Number(h[':status'] ?? 0);
		});
		req.on('data', (chunk: string) => {
			text += chunk;
		});
		req.on('error', (err) => fail(String(err)));
		req.on('close', () => {
			if (status === 0) return fail('no response');
			let reason: string | undefined;
			try {
				reason = (JSON.parse(text) as { reason?: string }).reason;
			} catch {
				reason = undefined;
			}
			const gone =
				status === 410 || (status === 400 && (reason === 'BadDeviceToken' || reason === 'DeviceTokenNotForTopic'));
			resolve({ ok: status === 200, status, reason, gone });
		});
		req.end(body);
	});
}
