CREATE TABLE "mcp_pacing_slots" (
	"key_set_id" uuid PRIMARY KEY NOT NULL,
	"holder_id" text,
	"busy_until" timestamp with time zone,
	"next_submit_at" timestamp with time zone
);
--> statement-breakpoint
ALTER TABLE "mcp_pacing_slots" ADD CONSTRAINT "mcp_pacing_slots_key_set_id_key_sets_id_fk" FOREIGN KEY ("key_set_id") REFERENCES "public"."key_sets"("id") ON DELETE cascade ON UPDATE no action;