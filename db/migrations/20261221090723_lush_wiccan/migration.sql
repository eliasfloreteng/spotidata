CREATE TABLE "sortify_morning" (
	"id" smallint PRIMARY KEY DEFAULT 1,
	"playlist_id" text,
	"track_ids" text[] DEFAULT '{}'::text[] NOT NULL,
	"started_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "sortify_morning_one_row" CHECK ("id" = 1)
);
