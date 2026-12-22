CREATE TABLE "key_sets" (
	"id" uuid PRIMARY KEY NOT NULL,
	"name" text NOT NULL,
	"elevenlabs_key" text,
	"runware_key" text,
	"elevenlabs_webhook_secret" text,
	"elevenlabs_approved_models" text[] DEFAULT '{}'::text[] NOT NULL,
	"note" text DEFAULT '' NOT NULL,
	"enabled" boolean DEFAULT true NOT NULL,
	"archived_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "key_sets_has_key" CHECK ("key_sets"."elevenlabs_key" IS NOT NULL OR "key_sets"."runware_key" IS NOT NULL)
);
--> statement-breakpoint
CREATE TABLE "service_settings" (
	"id" text PRIMARY KEY NOT NULL,
	"usd_per_1000_credits" double precision NOT NULL,
	"price_markup" double precision NOT NULL,
	"elevenlabs_prices" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "generations" ADD COLUMN "key_set_id" uuid;--> statement-breakpoint
ALTER TABLE "generations" ADD COLUMN "price_markup" double precision;--> statement-breakpoint
ALTER TABLE "provider_tasks" ADD COLUMN "key_set_id" uuid;--> statement-breakpoint
ALTER TABLE "users" ADD COLUMN "key_set_id" uuid;--> statement-breakpoint
ALTER TABLE "users" ADD COLUMN "price_markup" double precision;--> statement-breakpoint
ALTER TABLE "generations" ADD CONSTRAINT "generations_key_set_id_key_sets_id_fk" FOREIGN KEY ("key_set_id") REFERENCES "public"."key_sets"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "provider_tasks" ADD CONSTRAINT "provider_tasks_key_set_id_key_sets_id_fk" FOREIGN KEY ("key_set_id") REFERENCES "public"."key_sets"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "users" ADD CONSTRAINT "users_key_set_id_key_sets_id_fk" FOREIGN KEY ("key_set_id") REFERENCES "public"."key_sets"("id") ON DELETE no action ON UPDATE no action;