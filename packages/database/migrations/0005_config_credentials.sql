CREATE TABLE "credential_staging" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"instance_id" uuid NOT NULL,
	"operation_id" uuid,
	"logical_key" text NOT NULL,
	"encrypted_payload" "bytea",
	"key_version" text NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	"consumed_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "instance_configs" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"instance_id" uuid NOT NULL,
	"revision" integer NOT NULL,
	"desired_config_json" jsonb NOT NULL,
	"status" text DEFAULT 'PENDING' NOT NULL,
	"operation_id" uuid,
	"actor_id" text NOT NULL,
	"applied_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "instance_secrets" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"instance_id" uuid NOT NULL,
	"logical_key" text NOT NULL,
	"secret_ref" text NOT NULL,
	"rotation_version" integer DEFAULT 1 NOT NULL,
	"applied_version" integer,
	"removing" boolean DEFAULT false NOT NULL,
	"updated_by" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "credential_staging" ADD CONSTRAINT "credential_staging_instance_id_instances_id_fk" FOREIGN KEY ("instance_id") REFERENCES "public"."instances"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "credential_staging" ADD CONSTRAINT "credential_staging_operation_id_operations_id_fk" FOREIGN KEY ("operation_id") REFERENCES "public"."operations"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "instance_configs" ADD CONSTRAINT "instance_configs_instance_id_instances_id_fk" FOREIGN KEY ("instance_id") REFERENCES "public"."instances"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "instance_configs" ADD CONSTRAINT "instance_configs_operation_id_operations_id_fk" FOREIGN KEY ("operation_id") REFERENCES "public"."operations"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "instance_secrets" ADD CONSTRAINT "instance_secrets_instance_id_instances_id_fk" FOREIGN KEY ("instance_id") REFERENCES "public"."instances"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "credential_staging_expires_idx" ON "credential_staging" USING btree ("expires_at") WHERE "credential_staging"."encrypted_payload" is not null;--> statement-breakpoint
CREATE UNIQUE INDEX "instance_configs_instance_revision_key" ON "instance_configs" USING btree ("instance_id","revision");--> statement-breakpoint
CREATE UNIQUE INDEX "instance_secrets_instance_key" ON "instance_secrets" USING btree ("instance_id","logical_key");--> statement-breakpoint
ALTER TABLE "operations" DROP CONSTRAINT "operations_type_check";--> statement-breakpoint
ALTER TABLE "operations" ADD CONSTRAINT "operations_type_check" CHECK ("type" in ('CREATE', 'START', 'STOP', 'RESTART', 'UPDATE', 'DELETE', 'CONFIGURE'));--> statement-breakpoint
ALTER TABLE "instance_configs" ADD CONSTRAINT "instance_configs_status_check" CHECK ("status" in ('PENDING', 'APPLIED', 'FAILED', 'SUPERSEDED'));--> statement-breakpoint
ALTER TABLE "instance_secrets" ADD CONSTRAINT "instance_secrets_versions_check" CHECK ("rotation_version" >= 1 and ("applied_version" is null or "applied_version" between 1 and "rotation_version"));--> statement-breakpoint
ALTER TABLE "credential_staging" ADD CONSTRAINT "credential_staging_payload_size_check" CHECK ("encrypted_payload" is null or octet_length("encrypted_payload") <= 2048);
