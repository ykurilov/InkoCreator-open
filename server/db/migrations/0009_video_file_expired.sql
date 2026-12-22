ALTER TABLE "results" DROP CONSTRAINT "results_ready_video_fields";--> statement-breakpoint
ALTER TABLE "results" ADD COLUMN "file_expired_at" timestamp with time zone;--> statement-breakpoint
CREATE INDEX "results_video_expirable" ON "results" USING btree ("id") WHERE "results"."kind" = 'video' AND "results"."status" = 'ready' AND "results"."original_key" IS NOT NULL AND "results"."file_expired_at" IS NULL;--> statement-breakpoint
ALTER TABLE "results" ADD CONSTRAINT "results_ready_video_fields" CHECK (NOT ("results"."kind"::text = 'video' AND "results"."status"::text = 'ready') OR (
        (
          ("results"."file_expired_at" IS NULL AND "results"."original_key" IS NOT NULL AND "results"."clip_key" IS NOT NULL)
          OR ("results"."file_expired_at" IS NOT NULL AND "results"."original_key" IS NULL AND "results"."clip_key" IS NULL)
        )
        AND "results"."preview_key" IS NOT NULL AND "results"."thumb_key" IS NOT NULL
        AND "results"."last_frame_key" IS NOT NULL
        AND "results"."duration_ms" IS NOT NULL AND "results"."has_audio" IS NOT NULL
      ));