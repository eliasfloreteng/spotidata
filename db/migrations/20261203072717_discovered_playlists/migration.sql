CREATE TABLE "discovered_playlist_tracks" (
	"playlist_id" text,
	"position" smallint,
	"track_id" text NOT NULL,
	"isrc" text,
	"title" text NOT NULL,
	"artist_ids" text[] DEFAULT '{}'::text[] NOT NULL,
	"artist_names" text[] DEFAULT '{}'::text[] NOT NULL,
	CONSTRAINT "discovered_playlist_tracks_pkey" PRIMARY KEY("playlist_id","position")
);
--> statement-breakpoint
CREATE TABLE "discovered_playlists" (
	"id" text PRIMARY KEY,
	"name" text NOT NULL,
	"description" text,
	"owner_id" text NOT NULL,
	"owner_name" text,
	"image_url" text,
	"snapshot_id" text NOT NULL,
	"total" integer NOT NULL,
	"seeds" text[] DEFAULT '{}'::text[] NOT NULL,
	"first_seen_at" timestamp with time zone DEFAULT now() NOT NULL,
	"last_seen_at" timestamp with time zone DEFAULT now() NOT NULL,
	"items_snapshot_id" text,
	"items_fetched_at" timestamp with time zone,
	"matched" integer,
	"overlap" integer,
	"fresh" integer,
	"score" double precision,
	"scored_at" timestamp with time zone,
	"dismissed_at" timestamp with time zone,
	"followed_at" timestamp with time zone
);
--> statement-breakpoint
CREATE INDEX "discovered_playlist_tracks_track_ix" ON "discovered_playlist_tracks" ("track_id");--> statement-breakpoint
CREATE INDEX "discovered_playlist_tracks_isrc_ix" ON "discovered_playlist_tracks" ("isrc") WHERE "isrc" is not null;--> statement-breakpoint
CREATE INDEX "discovered_playlists_score_ix" ON "discovered_playlists" ("score");--> statement-breakpoint
ALTER TABLE "discovered_playlist_tracks" ADD CONSTRAINT "discovered_playlist_tracks_SdxohdKqork2_fkey" FOREIGN KEY ("playlist_id") REFERENCES "discovered_playlists"("id") ON DELETE CASCADE;