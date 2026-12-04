CREATE TABLE "instance_resources" (
	"instance_id" uuid PRIMARY KEY NOT NULL,
	"profile" text NOT NULL,
	"cpu_request_m" integer NOT NULL,
	"cpu_limit_m" integer NOT NULL,
	"ram_request_mib" integer NOT NULL,
	"ram_limit_mib" integer NOT NULL,
	"storage_gib" integer NOT NULL,
	"auth_storage_mib" integer NOT NULL,
	"capture_storage_gib" integer NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "instance_resources_positive" CHECK ("instance_resources"."cpu_request_m" > 0 and "instance_resources"."cpu_limit_m" >= "instance_resources"."cpu_request_m" and "instance_resources"."ram_request_mib" > 0 and "instance_resources"."ram_limit_mib" >= "instance_resources"."ram_request_mib" and "instance_resources"."storage_gib" > 0 and "instance_resources"."auth_storage_mib" > 0 and "instance_resources"."capture_storage_gib" > 0)
);
--> statement-breakpoint
CREATE TABLE "instances" (
	"id" uuid PRIMARY KEY NOT NULL,
	"organization_id" uuid NOT NULL,
	"cluster_id" uuid NOT NULL,
	"namespace" text NOT NULL,
	"name" text NOT NULL,
	"slug" text NOT NULL,
	"runtime_version_id" uuid NOT NULL,
	"desired_state" text NOT NULL,
	"observed_state" text DEFAULT 'PENDING' NOT NULL,
	"generation" integer DEFAULT 1 NOT NULL,
	"observed_generation" integer DEFAULT 0 NOT NULL,
	"last_observed_at" timestamp with time zone,
	"initialized_at" timestamp with time zone,
	"deleted_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "instances_namespace_matches_id" CHECK ("instances"."namespace" = 'oc-' || "instances"."id"::text),
	CONSTRAINT "instances_slug_format" CHECK ("instances"."slug" ~ '^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$')
);
--> statement-breakpoint
CREATE TABLE "operations" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"instance_id" uuid NOT NULL,
	"actor_id" text NOT NULL,
	"type" text NOT NULL,
	"status" text DEFAULT 'QUEUED' NOT NULL,
	"stage" text,
	"target_generation" integer NOT NULL,
	"idempotency_key" text NOT NULL,
	"request_hash" text NOT NULL,
	"attempt_count" integer DEFAULT 0 NOT NULL,
	"error_code" text,
	"error_summary" text,
	"lease_owner" text,
	"lease_expires_at" timestamp with time zone,
	"started_at" timestamp with time zone,
	"finished_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "operations_idempotency_key_length" CHECK (length("operations"."idempotency_key") between 8 and 128)
);
--> statement-breakpoint
CREATE TABLE "organizations" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"name" text NOT NULL,
	"slug" text NOT NULL,
	"status" text DEFAULT 'ACTIVE' NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "organizations_slug_unique" UNIQUE("slug")
);
--> statement-breakpoint
CREATE TABLE "outbox_events" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"operation_id" uuid NOT NULL,
	"event_type" text NOT NULL,
	"payload_json" jsonb NOT NULL,
	"published_at" timestamp with time zone,
	"attempts" integer DEFAULT 0 NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "runtime_versions" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"version" text NOT NULL,
	"image_digest" text NOT NULL,
	"adapter_version" text NOT NULL,
	"capabilities_json" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"status" text DEFAULT 'APPROVED' NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "runtime_versions_version_unique" UNIQUE("version")
);
--> statement-breakpoint
ALTER TABLE "instance_resources" ADD CONSTRAINT "instance_resources_instance_id_instances_id_fk" FOREIGN KEY ("instance_id") REFERENCES "public"."instances"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "instances" ADD CONSTRAINT "instances_organization_id_organizations_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organizations"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "instances" ADD CONSTRAINT "instances_cluster_id_clusters_id_fk" FOREIGN KEY ("cluster_id") REFERENCES "public"."clusters"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "instances" ADD CONSTRAINT "instances_runtime_version_id_runtime_versions_id_fk" FOREIGN KEY ("runtime_version_id") REFERENCES "public"."runtime_versions"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "operations" ADD CONSTRAINT "operations_instance_id_instances_id_fk" FOREIGN KEY ("instance_id") REFERENCES "public"."instances"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "outbox_events" ADD CONSTRAINT "outbox_events_operation_id_operations_id_fk" FOREIGN KEY ("operation_id") REFERENCES "public"."operations"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "instances_cluster_namespace_key" ON "instances" USING btree ("cluster_id","namespace");--> statement-breakpoint
CREATE UNIQUE INDEX "instances_org_slug_active_key" ON "instances" USING btree ("organization_id","slug") WHERE "instances"."deleted_at" is null;--> statement-breakpoint
CREATE UNIQUE INDEX "operations_actor_type_idempotency_key" ON "operations" USING btree ("actor_id","type","idempotency_key");--> statement-breakpoint
CREATE UNIQUE INDEX "operations_one_active_per_instance" ON "operations" USING btree ("instance_id") WHERE "operations"."status" in ('QUEUED', 'RUNNING');--> statement-breakpoint
CREATE INDEX "operations_instance_status_idx" ON "operations" USING btree ("instance_id","status");--> statement-breakpoint
CREATE INDEX "outbox_events_unpublished_idx" ON "outbox_events" USING btree ("created_at") WHERE "outbox_events"."published_at" is null;