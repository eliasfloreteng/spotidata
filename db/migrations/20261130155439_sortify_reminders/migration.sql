CREATE TABLE "sortify_devices" (
	"token" text PRIMARY KEY,
	"environment" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "sortify_devices_environment" CHECK ("environment" in ('development','production'))
);
--> statement-breakpoint
CREATE TABLE "sortify_digests" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
	"song_keys" text[] NOT NULL,
	"picked" integer NOT NULL,
	"delivered" integer NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
