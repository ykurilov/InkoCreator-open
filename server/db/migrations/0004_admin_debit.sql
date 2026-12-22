ALTER TYPE "public"."credit_operation_kind" ADD VALUE 'debit' BEFORE 'charge';--> statement-breakpoint
ALTER TABLE "credit_operations" DROP CONSTRAINT "credit_operations_amount_sign";--> statement-breakpoint
ALTER TABLE "credit_operations" DROP CONSTRAINT "credit_operations_generation_required";--> statement-breakpoint
ALTER TABLE "credit_operations" DROP CONSTRAINT "credit_operations_lot_kinds";--> statement-breakpoint
ALTER TABLE "credit_operations" ADD CONSTRAINT "credit_operations_amount_sign" CHECK (("credit_operations"."kind"::text IN ('charge', 'expire', 'debit') AND "credit_operations"."amount" < 0) OR ("credit_operations"."kind"::text IN ('grant', 'refund') AND "credit_operations"."amount" > 0));--> statement-breakpoint
ALTER TABLE "credit_operations" ADD CONSTRAINT "credit_operations_generation_required" CHECK ("credit_operations"."kind"::text IN ('grant', 'expire', 'debit') OR "credit_operations"."generation_id" IS NOT NULL);--> statement-breakpoint
ALTER TABLE "credit_operations" ADD CONSTRAINT "credit_operations_lot_kinds" CHECK (CASE WHEN "credit_operations"."kind"::text = 'expire' THEN "credit_operations"."credit_lot_id" IS NOT NULL AND "credit_operations"."expiring_amount" = "credit_operations"."amount"
        WHEN "credit_operations"."kind"::text = 'grant' THEN "credit_operations"."credit_lot_id" IS NULL OR "credit_operations"."expiring_amount" = "credit_operations"."amount"
        ELSE "credit_operations"."credit_lot_id" IS NULL END);