-- The role every statement from the MCP SQL endpoint (/api/mcp) runs as.
--
-- That endpoint is deliberately unauthenticated — an OAuth proxy fronts it in
-- deployment — so "read-only" is enforced by Postgres rather than by parsing
-- the statement: each query runs in a READ ONLY transaction on a connection
-- logged in as this role. Never `SET ROLE` to it from the app's own login: that
-- session can switch back, to an owner whose privileges bypass every REVOKE
-- below. The app sets the password and allows the login (src/lib/server/mcp/pool.ts).
--
-- Re-applied after every migration (db:migrate runs db/sql/post last), which is
-- what keeps tables added by a later migration readable.

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'spotidata_mcp') THEN
    CREATE ROLE spotidata_mcp NOLOGIN;
  END IF;
END $$;

-- describe_schema runs as the app and shows what a member of this role can read.
GRANT spotidata_mcp TO CURRENT_USER;

GRANT USAGE ON SCHEMA public TO spotidata_mcp;
GRANT SELECT ON ALL TABLES IN SCHEMA public TO spotidata_mcp;

-- The hand-written helpers (norm_title, parse_release_date, fallback_key…) are
-- useful in analysis queries. The refresh_* functions in the same schema write
-- to tables this role cannot write to, inside a transaction that forbids it
-- twice over, so exposing the schema does not expose them in any useful sense.
GRANT USAGE ON SCHEMA spotidata TO spotidata_mcp;

-- The OAuth grant is not library data. A refresh token pasted into an LLM
-- context is the one row here that would actually hurt.
REVOKE ALL ON auth_tokens, auth_states FROM spotidata_mcp;

-- Nor are the phones' push tokens: anyone holding one, with the team's key,
-- can put a notification on that phone.
REVOKE ALL ON sortify_devices FROM spotidata_mcp;

-- graphile_worker is never granted: the queue's internals are noise to an
-- analytics client and its functions are all mutating.
