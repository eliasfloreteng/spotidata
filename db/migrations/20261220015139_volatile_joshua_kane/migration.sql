CREATE TABLE "sortify_radio" (
	"id" smallint PRIMARY KEY DEFAULT 1,
	"playlist_id" text,
	"track_ids" text[] DEFAULT '{}'::text[] NOT NULL,
	"started_at" timestamp with time zone DEFAULT now() NOT NULL,
	"activity_token" text,
	"activity_environment" text,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "sortify_radio_one_row" CHECK ("id" = 1),
	CONSTRAINT "sortify_radio_environment" CHECK ("activity_environment" is null or "activity_environment" in ('development','production'))
);
