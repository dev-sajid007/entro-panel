-- Explicit value checks for text "enum" columns (Drizzle text enums are not enforced by PostgreSQL).
ALTER TABLE "clusters" ADD CONSTRAINT "clusters_status_check" CHECK ("status" in ('UNKNOWN', 'REACHABLE', 'UNAVAILABLE'));--> statement-breakpoint
ALTER TABLE "organizations" ADD CONSTRAINT "organizations_status_check" CHECK ("status" in ('ACTIVE', 'SUSPENDED'));--> statement-breakpoint
ALTER TABLE "runtime_versions" ADD CONSTRAINT "runtime_versions_status_check" CHECK ("status" in ('APPROVED', 'DEPRECATED', 'BLOCKED'));--> statement-breakpoint
ALTER TABLE "runtime_versions" ADD CONSTRAINT "runtime_versions_image_digest_check" CHECK ("image_digest" ~ '@sha256:[0-9a-f]{64}$');--> statement-breakpoint
ALTER TABLE "instances" ADD CONSTRAINT "instances_desired_state_check" CHECK ("desired_state" in ('RUNNING', 'STOPPED', 'DELETED'));--> statement-breakpoint
ALTER TABLE "instances" ADD CONSTRAINT "instances_observed_state_check" CHECK ("observed_state" in ('PENDING', 'PROVISIONING', 'STARTING', 'RUNNING', 'STOPPING', 'STOPPED', 'RESTARTING', 'UPDATING', 'DELETING', 'DELETED', 'FAILED', 'UNKNOWN'));--> statement-breakpoint
ALTER TABLE "instances" ADD CONSTRAINT "instances_generation_check" CHECK ("generation" >= 1 and "observed_generation" >= 0 and "observed_generation" <= "generation");--> statement-breakpoint
ALTER TABLE "operations" ADD CONSTRAINT "operations_type_check" CHECK ("type" in ('CREATE', 'START', 'STOP', 'RESTART', 'UPDATE', 'DELETE'));--> statement-breakpoint
ALTER TABLE "operations" ADD CONSTRAINT "operations_status_check" CHECK ("status" in ('QUEUED', 'RUNNING', 'SUCCEEDED', 'FAILED', 'CANCELLED'));--> statement-breakpoint
ALTER TABLE "operations" ADD CONSTRAINT "operations_finished_check" CHECK (("status" in ('SUCCEEDED', 'FAILED', 'CANCELLED')) = ("finished_at" is not null));--> statement-breakpoint
-- MVP runs one trusted organization on one configured cluster (SPEC 1.3, FR-02).
INSERT INTO "organizations" ("id", "name", "slug") VALUES ('00000000-0000-4000-8000-000000000001', 'Default organization', 'default') ON CONFLICT DO NOTHING;--> statement-breakpoint
INSERT INTO "clusters" ("id", "name", "connection_ref") VALUES ('00000000-0000-4000-8000-000000000101', 'primary', 'env:ENTRO_WORKER_KUBECONFIG') ON CONFLICT DO NOTHING;
