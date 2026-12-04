CREATE TABLE "instance_revisions" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"instance_id" uuid NOT NULL,
	"generation" integer NOT NULL,
	"desired_state" text NOT NULL,
	"profile" text NOT NULL,
	"cpu_request_m" integer NOT NULL,
	"cpu_limit_m" integer NOT NULL,
	"ram_request_mib" integer NOT NULL,
	"ram_limit_mib" integer NOT NULL,
	"operation_id" uuid,
	"actor_id" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "instances" ADD COLUMN "data_retained_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "operations" ADD COLUMN "params_json" jsonb DEFAULT '{}'::jsonb NOT NULL;--> statement-breakpoint
ALTER TABLE "instance_revisions" ADD CONSTRAINT "instance_revisions_instance_id_instances_id_fk" FOREIGN KEY ("instance_id") REFERENCES "public"."instances"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "instance_revisions" ADD CONSTRAINT "instance_revisions_operation_id_operations_id_fk" FOREIGN KEY ("operation_id") REFERENCES "public"."operations"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "instance_revisions_instance_generation_key" ON "instance_revisions" USING btree ("instance_id","generation");--> statement-breakpoint
ALTER TABLE "instance_revisions" ADD CONSTRAINT "instance_revisions_desired_state_check" CHECK ("desired_state" in ('RUNNING', 'STOPPED', 'DELETED'));--> statement-breakpoint
INSERT INTO "instance_revisions" ("instance_id", "generation", "desired_state", "profile", "cpu_request_m", "cpu_limit_m", "ram_request_mib", "ram_limit_mib", "actor_id")
SELECT i."id", i."generation", i."desired_state", r."profile", r."cpu_request_m", r."cpu_limit_m", r."ram_request_mib", r."ram_limit_mib", 'system:migration'
FROM "instances" i JOIN "instance_resources" r ON r."instance_id" = i."id"
ON CONFLICT DO NOTHING;
