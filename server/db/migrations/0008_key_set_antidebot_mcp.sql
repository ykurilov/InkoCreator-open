ALTER TABLE "key_sets" DROP CONSTRAINT "key_sets_has_key";--> statement-breakpoint
ALTER TABLE "key_sets" ADD COLUMN "elevenlabs_mode" text DEFAULT 'api_key' NOT NULL;--> statement-breakpoint
ALTER TABLE "key_sets" ADD COLUMN "elevenlabs_mcp_profile_id" text;--> statement-breakpoint
ALTER TABLE "key_sets" ADD COLUMN "elevenlabs_mcp_url" text;--> statement-breakpoint
ALTER TABLE "key_sets" ADD COLUMN "elevenlabs_mcp_token" text;--> statement-breakpoint
ALTER TABLE "key_sets" ADD COLUMN "elevenlabs_mcp_proxy_exit_ip" text;--> statement-breakpoint
ALTER TABLE "key_sets" ADD COLUMN "elevenlabs_mcp_proxy_country" text;--> statement-breakpoint
ALTER TABLE "key_sets" ADD COLUMN "elevenlabs_mcp_connected_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "key_sets" ADD COLUMN "elevenlabs_mcp_max_users" integer;--> statement-breakpoint
ALTER TABLE "key_sets" ADD COLUMN "elevenlabs_mcp_last_status" text;--> statement-breakpoint
ALTER TABLE "key_sets" ADD COLUMN "elevenlabs_mcp_last_error" text;--> statement-breakpoint
ALTER TABLE "key_sets" ADD COLUMN "elevenlabs_mcp_checked_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "key_sets" ADD CONSTRAINT "key_sets_elevenlabs_mode" CHECK ("key_sets"."elevenlabs_mode" IN ('api_key', 'mcp'));--> statement-breakpoint
ALTER TABLE "key_sets" ADD CONSTRAINT "key_sets_has_key" CHECK ("key_sets"."elevenlabs_key" IS NOT NULL OR "key_sets"."runware_key" IS NOT NULL OR "key_sets"."elevenlabs_mode" = 'mcp');