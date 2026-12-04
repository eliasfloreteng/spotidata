CREATE TABLE "discover_fresh_batches" (
	"week" date PRIMARY KEY,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"playlist_id" text,
	"sent_at" timestamp with time zone
);
--> statement-breakpoint
CREATE TABLE "discover_fresh_offers" (
	"track_id" text PRIMARY KEY,
	"week" date NOT NULL,
	"position" smallint NOT NULL,
	"isrc" text,
	"title" text NOT NULL,
	"artist_ids" text[] DEFAULT '{}'::text[] NOT NULL,
	"artist_names" text[] DEFAULT '{}'::text[] NOT NULL,
	"carriers" smallint NOT NULL,
	"playlist_ids" text[] DEFAULT '{}'::text[] NOT NULL,
	"skipped_at" timestamp with time zone,
	"sent_at" timestamp with time zone
);
--> statement-breakpoint
CREATE TABLE "discover_fresh_tracks" (
	"rec" text PRIMARY KEY,
	"rank" integer NOT NULL,
	"track_id" text NOT NULL,
	"isrc" text,
	"title" text NOT NULL,
	"artist_ids" text[] DEFAULT '{}'::text[] NOT NULL,
	"artist_names" text[] DEFAULT '{}'::text[] NOT NULL,
	"carriers" smallint NOT NULL,
	"weight" double precision NOT NULL,
	"playlist_ids" text[] DEFAULT '{}'::text[] NOT NULL
);
--> statement-breakpoint
CREATE INDEX "discover_fresh_offers_week_ix" ON "discover_fresh_offers" ("week","position");--> statement-breakpoint
CREATE INDEX "discover_fresh_offers_isrc_ix" ON "discover_fresh_offers" ("isrc") WHERE "isrc" is not null;--> statement-breakpoint
CREATE INDEX "discover_fresh_tracks_rank_ix" ON "discover_fresh_tracks" ("rank");--> statement-breakpoint
ALTER TABLE "discover_fresh_offers" ADD CONSTRAINT "discover_fresh_offers_week_discover_fresh_batches_week_fkey" FOREIGN KEY ("week") REFERENCES "discover_fresh_batches"("week") ON DELETE CASCADE;