ALTER TABLE "discovered_playlists" ADD COLUMN "followers" integer;--> statement-breakpoint
ALTER TABLE "discovered_playlists" ALTER COLUMN "snapshot_id" DROP NOT NULL;--> statement-breakpoint
ALTER TABLE "discovered_playlists" ALTER COLUMN "total" DROP NOT NULL;