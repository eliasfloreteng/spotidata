import { createHmac } from 'node:crypto';
import pg from 'pg';
import { appPool } from '../db/index.ts';
import { config } from '../config.ts';

/**
 * Connections that log in as the MCP role itself.
 *
 * `SET ROLE` from the app's own login is not a boundary: the session still
 * belongs to the app, and any statement can switch back, even a single one
 * (`set_config('role', …)`, a `DO` block). Logged in as the role, there is
 * nothing to switch back to.
 *
 * The password is derived from the app's own connection string, so there is no
 * second secret to configure, and every process on this database agrees on it.
 */
const password = createHmac('sha256', config.databaseUrl).update('mcp-login').digest('hex');

function roleUrl(): string {
	const url = new URL(config.databaseUrl);
	url.username = encodeURIComponent(config.mcp.role);
	url.password = password;
	return url.href;
}

const pool = new pg.Pool({
	connectionString: roleUrl(),
	options: '-c jit=off -c default_transaction_read_only=on',
	max: 4,
	application_name: 'spotidata-mcp'
});
pool.on('error', (err) => console.error('[db:mcp] idle client error', err.message));

let ready: Promise<unknown> | null = null;

/**
 * The role is created NOLOGIN by db/sql/post/070_mcp_role.sql, which has no way
 * to know the password, so the app opens it for login before the first use.
 */
function allowLogin(): Promise<unknown> {
	ready ??= appPool
		.query(
			`alter role ${pg.escapeIdentifier(config.mcp.role)} login nosuperuser nocreatedb nocreaterole password ${pg.escapeLiteral(password)}`
		)
		.catch((err) => {
			ready = null;
			throw err;
		});
	return ready;
}

/** Release it with `release(true)`: a client's session must not reach the next one. */
export async function connectAsMcpRole(): Promise<pg.PoolClient> {
	await allowLogin();
	return pool.connect();
}
