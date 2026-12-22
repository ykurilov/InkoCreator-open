CREATE TYPE "public"."credit_operation_kind" AS ENUM('grant', 'charge', 'refund', 'expire');--> statement-breakpoint
CREATE TYPE "public"."generation_kind" AS ENUM('image', 'video');--> statement-breakpoint
CREATE TYPE "public"."generation_provider" AS ENUM('runware', 'local');--> statement-breakpoint
CREATE TYPE "public"."generation_status" AS ENUM('queued', 'submitting', 'running', 'completed', 'partial', 'failed');--> statement-breakpoint
CREATE TYPE "public"."provider_task_status" AS ENUM('queued', 'submitting', 'running', 'completed', 'failed');--> statement-breakpoint
CREATE TYPE "public"."reference_kind" AS ENUM('image', 'video', 'audio');--> statement-breakpoint
CREATE TYPE "public"."reference_role" AS ENUM('reference', 'first_frame', 'last_frame');--> statement-breakpoint
CREATE TYPE "public"."reference_source" AS ENUM('upload', 'result', 'video_frame');--> statement-breakpoint
CREATE TYPE "public"."result_kind" AS ENUM('image', 'video');--> statement-breakpoint
CREATE TYPE "public"."result_status" AS ENUM('pending', 'ready', 'failed');--> statement-breakpoint
CREATE TYPE "public"."user_access" AS ENUM('invited', 'active', 'blocked');--> statement-breakpoint
CREATE TYPE "public"."user_role" AS ENUM('user', 'admin');--> statement-breakpoint
CREATE TABLE "catalog_model_marks" (
	"kind" "generation_kind" NOT NULL,
	"model_id" text NOT NULL,
	"starter_position" integer,
	"novelty_at" timestamp with time zone,
	"updated_by" uuid,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "catalog_model_marks_kind_model_id_pk" PRIMARY KEY("kind","model_id")
);
--> statement-breakpoint
CREATE TABLE "character_sheets" (
	"reference_id" uuid PRIMARY KEY NOT NULL,
	"user_id" uuid NOT NULL,
	"name" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "credit_lot_moves" (
	"operation_id" uuid NOT NULL,
	"lot_id" uuid NOT NULL,
	"amount" integer NOT NULL,
	CONSTRAINT "credit_lot_moves_operation_id_lot_id_pk" PRIMARY KEY("operation_id","lot_id")
);
--> statement-breakpoint
CREATE TABLE "credit_lots" (
	"id" uuid PRIMARY KEY NOT NULL,
	"user_id" uuid NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	"credits" integer NOT NULL,
	"remaining" integer NOT NULL,
	"closed_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "credit_lots_amounts" CHECK ("credit_lots"."credits" > 0 AND "credit_lots"."remaining" >= 0 AND "credit_lots"."remaining" <= "credit_lots"."credits")
);
--> statement-breakpoint
CREATE TABLE "credit_operations" (
	"id" uuid PRIMARY KEY NOT NULL,
	"user_id" uuid NOT NULL,
	"kind" "credit_operation_kind" NOT NULL,
	"amount" integer NOT NULL,
	"balance_after" integer NOT NULL,
	"generation_id" uuid,
	"variant_index" smallint,
	"actor_id" uuid,
	"reason" text,
	"client_id" uuid,
	"expiring_amount" integer DEFAULT 0 NOT NULL,
	"credit_lot_id" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "credit_operations_amount_sign" CHECK (("credit_operations"."kind" IN ('charge', 'expire') AND "credit_operations"."amount" < 0) OR ("credit_operations"."kind" IN ('grant', 'refund') AND "credit_operations"."amount" > 0)),
	CONSTRAINT "credit_operations_generation_required" CHECK ("credit_operations"."kind" IN ('grant', 'expire') OR "credit_operations"."generation_id" IS NOT NULL),
	CONSTRAINT "credit_operations_lot_kinds" CHECK (CASE WHEN "credit_operations"."kind" = 'expire' THEN "credit_operations"."credit_lot_id" IS NOT NULL AND "credit_operations"."expiring_amount" = "credit_operations"."amount"
        WHEN "credit_operations"."kind" = 'grant' THEN "credit_operations"."credit_lot_id" IS NULL OR "credit_operations"."expiring_amount" = "credit_operations"."amount"
        ELSE "credit_operations"."credit_lot_id" IS NULL END),
	CONSTRAINT "credit_operations_expiring_part" CHECK ("credit_operations"."expiring_amount" * "credit_operations"."amount" >= 0 AND abs("credit_operations"."expiring_amount") <= abs("credit_operations"."amount")),
	CONSTRAINT "credit_operations_balance_after" CHECK ("credit_operations"."balance_after" >= 0)
);
--> statement-breakpoint
CREATE TABLE "edit_saves" (
	"generation_id" uuid PRIMARY KEY NOT NULL,
	"lease_until" timestamp with time zone NOT NULL,
	"attempts" smallint DEFAULT 1 NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "generation_references" (
	"generation_id" uuid NOT NULL,
	"reference_id" uuid NOT NULL,
	"role" "reference_role" DEFAULT 'reference' NOT NULL,
	"position" smallint NOT NULL,
	CONSTRAINT "generation_references_generation_id_role_position_pk" PRIMARY KEY("generation_id","role","position")
);
--> statement-breakpoint
CREATE TABLE "generations" (
	"id" uuid PRIMARY KEY NOT NULL,
	"provider_task_id" uuid NOT NULL,
	"provider" "generation_provider" DEFAULT 'runware' NOT NULL,
	"user_id" uuid NOT NULL,
	"client_id" uuid NOT NULL,
	"request_hash" text,
	"prompt" text NOT NULL,
	"model_id" text NOT NULL,
	"kind" "generation_kind" DEFAULT 'image' NOT NULL,
	"params" jsonb NOT NULL,
	"count" smallint NOT NULL,
	"price_per_image" integer NOT NULL,
	"price_total" integer NOT NULL,
	"price_version" text NOT NULL,
	"status" "generation_status" DEFAULT 'queued' NOT NULL,
	"error_code" text,
	"error_message" text,
	"provider_cost_usd" numeric(12, 6),
	"submitted_at" timestamp with time zone,
	"completed_at" timestamp with time zone,
	"deadline_at" timestamp with time zone NOT NULL,
	"late_watch_until" timestamp with time zone,
	"source_result_id" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "generations_provider_task_id_unique" UNIQUE("provider_task_id"),
	CONSTRAINT "generations_prompt_length" CHECK (char_length(btrim("generations"."prompt")) <= 32000 AND ("generations"."kind"::text = 'video' OR char_length(btrim("generations"."prompt")) >= 1)),
	CONSTRAINT "generations_count_range" CHECK ("generations"."count" BETWEEN 1 AND 4),
	CONSTRAINT "generations_price_total" CHECK ("generations"."price_total" = "generations"."price_per_image" * "generations"."count")
);
--> statement-breakpoint
CREATE TABLE "image_masks" (
	"id" uuid PRIMARY KEY NOT NULL,
	"user_id" uuid NOT NULL,
	"source_key" text NOT NULL,
	"area" text NOT NULL,
	"model" text NOT NULL,
	"status" text NOT NULL,
	"file_key" text,
	"width" integer DEFAULT 0 NOT NULL,
	"height" integer DEFAULT 0 NOT NULL,
	"share" real DEFAULT 0 NOT NULL,
	"cost_usd" numeric(10, 6) DEFAULT '0' NOT NULL,
	"attempts" smallint DEFAULT 1 NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "image_masks_area" CHECK ("image_masks"."area" IN ('sky', 'subject')),
	CONSTRAINT "image_masks_status" CHECK ("image_masks"."status" IN ('ready', 'empty', 'pending', 'failed'))
);
--> statement-breakpoint
CREATE TABLE "provider_media" (
	"reference_id" uuid NOT NULL,
	"provider" "generation_provider" NOT NULL,
	"media_id" text NOT NULL,
	"uploaded_at" timestamp with time zone NOT NULL,
	CONSTRAINT "provider_media_reference_id_provider_pk" PRIMARY KEY("reference_id","provider")
);
--> statement-breakpoint
CREATE TABLE "provider_tasks" (
	"id" uuid PRIMARY KEY NOT NULL,
	"generation_id" uuid NOT NULL,
	"provider" "generation_provider" NOT NULL,
	"attempt" smallint DEFAULT 1 NOT NULL,
	"variant_index" smallint,
	"idempotency_key" text NOT NULL,
	"external_id" text,
	"status" "provider_task_status" DEFAULT 'queued' NOT NULL,
	"error_code" text,
	"cost_usd" numeric(12, 6),
	"submitted_at" timestamp with time zone,
	"completed_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "references" (
	"id" uuid PRIMARY KEY NOT NULL,
	"user_id" uuid NOT NULL,
	"source" "reference_source" NOT NULL,
	"kind" "reference_kind" DEFAULT 'image' NOT NULL,
	"result_id" uuid,
	"file_key" text,
	"thumb_key" text,
	"width" integer,
	"height" integer,
	"bytes" integer,
	"mime" text,
	"duration_ms" integer,
	"provider_media_id" text,
	"provider_media_at" timestamp with time zone,
	"content_hash" text,
	"removed_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "references_source_fields" CHECK (("references"."source"::text IN ('result', 'video_frame') AND "references"."result_id" IS NOT NULL) OR ("references"."source"::text = 'upload' AND "references"."file_key" IS NOT NULL))
);
--> statement-breakpoint
CREATE TABLE "results" (
	"id" uuid PRIMARY KEY NOT NULL,
	"generation_id" uuid NOT NULL,
	"user_id" uuid NOT NULL,
	"variant_index" smallint NOT NULL,
	"kind" "result_kind" DEFAULT 'image' NOT NULL,
	"status" "result_status" DEFAULT 'pending' NOT NULL,
	"width" integer NOT NULL,
	"height" integer NOT NULL,
	"original_key" text,
	"preview_key" text,
	"middle_key" text,
	"thumb_key" text,
	"clip_key" text,
	"last_frame_key" text,
	"duration_ms" integer,
	"has_audio" boolean,
	"bytes" integer,
	"mime" text,
	"thumbhash" text,
	"provider_image_uuid" text,
	"provider_cost_usd" numeric(12, 6),
	"failure_code" text,
	"is_favorite" boolean DEFAULT false NOT NULL,
	"favorited_at" timestamp with time zone,
	"deleted_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"ready_at" timestamp with time zone,
	CONSTRAINT "results_ready_video_fields" CHECK (NOT ("results"."kind"::text = 'video' AND "results"."status"::text = 'ready') OR (
        "results"."original_key" IS NOT NULL AND "results"."preview_key" IS NOT NULL AND "results"."thumb_key" IS NOT NULL
        AND "results"."clip_key" IS NOT NULL AND "results"."last_frame_key" IS NOT NULL
        AND "results"."duration_ms" IS NOT NULL AND "results"."has_audio" IS NOT NULL
      ))
);
--> statement-breakpoint
CREATE TABLE "user_model_sets" (
	"user_id" uuid NOT NULL,
	"kind" "generation_kind" NOT NULL,
	"models" text[] DEFAULT '{}'::text[] NOT NULL,
	"removed" text[] DEFAULT '{}'::text[] NOT NULL,
	"order_mode" text DEFAULT 'usage' NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "user_model_sets_user_id_kind_pk" PRIMARY KEY("user_id","kind"),
	CONSTRAINT "user_model_sets_order_mode" CHECK ("user_model_sets"."order_mode" IN ('usage', 'manual'))
);
--> statement-breakpoint
CREATE TABLE "users" (
	"id" uuid PRIMARY KEY NOT NULL,
	"email" text NOT NULL,
	"auth_subject" text,
	"name" text,
	"role" "user_role" DEFAULT 'user' NOT NULL,
	"access" "user_access" DEFAULT 'invited' NOT NULL,
	"balance" integer DEFAULT 0 NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"last_seen_at" timestamp with time zone,
	"expiring_balance" integer DEFAULT 0 NOT NULL,
	"expiring_settle_at" timestamp with time zone,
	CONSTRAINT "users_email_unique" UNIQUE("email"),
	CONSTRAINT "users_auth_subject_unique" UNIQUE("auth_subject"),
	CONSTRAINT "users_balance_non_negative" CHECK ("users"."balance" >= 0),
	CONSTRAINT "users_email_lowercase" CHECK ("users"."email" = lower("users"."email")),
	CONSTRAINT "users_expiring_within_balance" CHECK ("users"."expiring_balance" >= 0 AND "users"."expiring_balance" <= "users"."balance")
);
--> statement-breakpoint
CREATE TABLE "work_shares" (
	"token" text PRIMARY KEY NOT NULL,
	"result_id" uuid NOT NULL,
	"user_id" uuid NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"unpublished_at" timestamp with time zone,
	"unpublished_by" text,
	CONSTRAINT "work_shares_unpublished_by" CHECK ("work_shares"."unpublished_by" IS NULL OR "work_shares"."unpublished_by" in ('owner', 'admin'))
);
--> statement-breakpoint
ALTER TABLE "catalog_model_marks" ADD CONSTRAINT "catalog_model_marks_updated_by_users_id_fk" FOREIGN KEY ("updated_by") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "character_sheets" ADD CONSTRAINT "character_sheets_reference_id_references_id_fk" FOREIGN KEY ("reference_id") REFERENCES "public"."references"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "character_sheets" ADD CONSTRAINT "character_sheets_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "credit_lot_moves" ADD CONSTRAINT "credit_lot_moves_operation_id_credit_operations_id_fk" FOREIGN KEY ("operation_id") REFERENCES "public"."credit_operations"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "credit_lot_moves" ADD CONSTRAINT "credit_lot_moves_lot_id_credit_lots_id_fk" FOREIGN KEY ("lot_id") REFERENCES "public"."credit_lots"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "credit_lots" ADD CONSTRAINT "credit_lots_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "credit_operations" ADD CONSTRAINT "credit_operations_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "credit_operations" ADD CONSTRAINT "credit_operations_generation_id_generations_id_fk" FOREIGN KEY ("generation_id") REFERENCES "public"."generations"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "credit_operations" ADD CONSTRAINT "credit_operations_actor_id_users_id_fk" FOREIGN KEY ("actor_id") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "credit_operations" ADD CONSTRAINT "credit_operations_credit_lot_id_credit_lots_id_fk" FOREIGN KEY ("credit_lot_id") REFERENCES "public"."credit_lots"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "edit_saves" ADD CONSTRAINT "edit_saves_generation_id_generations_id_fk" FOREIGN KEY ("generation_id") REFERENCES "public"."generations"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "generation_references" ADD CONSTRAINT "generation_references_generation_id_generations_id_fk" FOREIGN KEY ("generation_id") REFERENCES "public"."generations"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "generation_references" ADD CONSTRAINT "generation_references_reference_id_references_id_fk" FOREIGN KEY ("reference_id") REFERENCES "public"."references"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "generations" ADD CONSTRAINT "generations_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "generations" ADD CONSTRAINT "generations_source_result_id_results_id_fk" FOREIGN KEY ("source_result_id") REFERENCES "public"."results"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "image_masks" ADD CONSTRAINT "image_masks_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "provider_media" ADD CONSTRAINT "provider_media_reference_id_references_id_fk" FOREIGN KEY ("reference_id") REFERENCES "public"."references"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "provider_tasks" ADD CONSTRAINT "provider_tasks_generation_id_generations_id_fk" FOREIGN KEY ("generation_id") REFERENCES "public"."generations"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "references" ADD CONSTRAINT "references_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "references" ADD CONSTRAINT "references_result_id_results_id_fk" FOREIGN KEY ("result_id") REFERENCES "public"."results"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "results" ADD CONSTRAINT "results_generation_id_generations_id_fk" FOREIGN KEY ("generation_id") REFERENCES "public"."generations"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "results" ADD CONSTRAINT "results_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "user_model_sets" ADD CONSTRAINT "user_model_sets_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "work_shares" ADD CONSTRAINT "work_shares_result_id_results_id_fk" FOREIGN KEY ("result_id") REFERENCES "public"."results"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "work_shares" ADD CONSTRAINT "work_shares_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "character_sheets_user_created" ON "character_sheets" USING btree ("user_id","created_at" DESC NULLS LAST);--> statement-breakpoint
CREATE INDEX "credit_lot_moves_lot" ON "credit_lot_moves" USING btree ("lot_id");--> statement-breakpoint
CREATE INDEX "credit_lots_open" ON "credit_lots" USING btree ("user_id","expires_at") WHERE "credit_lots"."closed_at" IS NULL;--> statement-breakpoint
CREATE UNIQUE INDEX "credit_operations_one_charge_per_generation" ON "credit_operations" USING btree ("generation_id") WHERE "credit_operations"."kind" = 'charge';--> statement-breakpoint
CREATE UNIQUE INDEX "credit_operations_one_refund_per_variant" ON "credit_operations" USING btree ("generation_id","variant_index") WHERE "credit_operations"."kind" = 'refund';--> statement-breakpoint
CREATE UNIQUE INDEX "credit_operations_one_grant_per_client_id" ON "credit_operations" USING btree ("client_id") WHERE "credit_operations"."kind" = 'grant';--> statement-breakpoint
CREATE INDEX "credit_operations_user_id_desc" ON "credit_operations" USING btree ("user_id","id" DESC NULLS LAST);--> statement-breakpoint
CREATE INDEX "generation_references_reference_id" ON "generation_references" USING btree ("reference_id");--> statement-breakpoint
CREATE UNIQUE INDEX "generations_user_client_unique" ON "generations" USING btree ("user_id","client_id");--> statement-breakpoint
CREATE INDEX "generations_source_result" ON "generations" USING btree ("source_result_id") WHERE "generations"."source_result_id" IS NOT NULL;--> statement-breakpoint
CREATE INDEX "generations_user_id_desc" ON "generations" USING btree ("user_id","id" DESC NULLS LAST);--> statement-breakpoint
CREATE INDEX "generations_user_kind_desc" ON "generations" USING btree ("user_id","kind","id" DESC NULLS LAST);--> statement-breakpoint
CREATE INDEX "generations_active_status" ON "generations" USING btree ("status") WHERE "generations"."status" IN ('queued', 'submitting', 'running');--> statement-breakpoint
CREATE INDEX "generations_video_late_watch" ON "generations" USING btree ("late_watch_until") WHERE "generations"."kind" = 'video' AND "generations"."late_watch_until" IS NOT NULL;--> statement-breakpoint
CREATE UNIQUE INDEX "image_masks_source_area" ON "image_masks" USING btree ("user_id","source_key","area");--> statement-breakpoint
CREATE INDEX "image_masks_user_day" ON "image_masks" USING btree ("user_id","created_at");--> statement-breakpoint
CREATE UNIQUE INDEX "provider_tasks_key_unique" ON "provider_tasks" USING btree ("provider","idempotency_key");--> statement-breakpoint
CREATE UNIQUE INDEX "provider_tasks_external_unique" ON "provider_tasks" USING btree ("provider","external_id") WHERE "provider_tasks"."external_id" IS NOT NULL;--> statement-breakpoint
CREATE UNIQUE INDEX "provider_tasks_generation_variant_unique" ON "provider_tasks" USING btree ("generation_id","provider","attempt",coalesce("variant_index", -1));--> statement-breakpoint
CREATE INDEX "provider_tasks_active" ON "provider_tasks" USING btree ("generation_id") WHERE "provider_tasks"."status" IN ('queued', 'submitting', 'running');--> statement-breakpoint
CREATE INDEX "provider_tasks_generation" ON "provider_tasks" USING btree ("generation_id");--> statement-breakpoint
CREATE INDEX "references_user_id_desc" ON "references" USING btree ("user_id","id" DESC NULLS LAST);--> statement-breakpoint
CREATE INDEX "references_result_id" ON "references" USING btree ("result_id") WHERE "references"."result_id" IS NOT NULL;--> statement-breakpoint
CREATE UNIQUE INDEX "references_user_content_hash" ON "references" USING btree ("user_id","content_hash") WHERE "references"."content_hash" IS NOT NULL;--> statement-breakpoint
CREATE UNIQUE INDEX "results_generation_variant_unique" ON "results" USING btree ("generation_id","variant_index");--> statement-breakpoint
CREATE INDEX "results_user_id_desc" ON "results" USING btree ("user_id","id" DESC NULLS LAST);--> statement-breakpoint
CREATE INDEX "results_user_kind_id_desc" ON "results" USING btree ("user_id","kind","id" DESC NULLS LAST);--> statement-breakpoint
CREATE INDEX "results_user_favorites" ON "results" USING btree ("user_id","favorited_at" DESC NULLS LAST) WHERE "results"."is_favorite";--> statement-breakpoint
CREATE UNIQUE INDEX "work_shares_active_result" ON "work_shares" USING btree ("result_id") WHERE "work_shares"."unpublished_at" IS NULL;--> statement-breakpoint
CREATE INDEX "work_shares_active_created" ON "work_shares" USING btree ("created_at" DESC NULLS LAST) WHERE "work_shares"."unpublished_at" IS NULL;--> statement-breakpoint
-- Стартовый набор моделей новичка: админка меняет его без выкладки.
INSERT INTO "catalog_model_marks" ("kind", "model_id", "starter_position") VALUES
	('image', 'gpt-image-2.5-sunburst', 0),
	('image', 'nano-banana-2.1', 1),
	('image', 'nano-banana-pro', 2),
	('image', 'seedream-5.5', 3),
	('video', 'kling-4.0', 0),
	('video', 'seedance-2.5', 1),
	('video', 'wan-3.0', 2)
ON CONFLICT DO NOTHING;
