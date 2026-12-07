import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync } from "node:fs";
import { expect, test, type Page } from "@playwright/test";
import pg from "pg";

/**
 * Runs in order against the e2e API, whose database starts empty (see tests/e2e/server.ts).
 * The admin password is generated per run and never printed.
 */
test.describe.configure({ mode: "serial" });

if (!process.env.CI && existsSync(".env")) process.loadEnvFile(".env");
const e2eDatabaseUrl = (() => {
  const url = new URL(process.env.DATABASE_URL ?? "postgresql://localhost/entropanel");
  url.pathname = `/${process.env.E2E_DATABASE ?? "entropanel_e2e"}`;
  return url.toString();
})();

const EMAIL = "e2e-admin@example.test";
const PASSWORD = `e2e ${randomBytes(12).toString("base64url")}`;

function issueSetupCode(): string {
  const output = execFileSync(process.execPath, ["--import", "tsx", "apps/api/src/cli.ts", "setup-code"], {
    env: { ...process.env, DATABASE_URL: e2eDatabaseUrl },
    encoding: "utf8",
  });
  const code = /Setup code: (\S+)/.exec(output)?.[1];
  if (!code) throw new Error("The setup-code command did not print a code.");
  return code;
}

async function signIn(page: Page, password = PASSWORD) {
  await page.goto("/");
  await expect(page.getByRole("heading", { name: "Sign in" })).toBeVisible();
  await page.getByLabel("Email").fill(EMAIL);
  await page.getByLabel("Password").fill(password);
  await page.getByRole("button", { name: "Sign in" }).click();
}

test("creates the first admin with a one-time setup code", async ({ page }) => {
  await page.goto("/");
  await expect(page.getByRole("heading", { name: "Create admin account" })).toBeVisible();
  await expect(page.getByText("pnpm admin:setup-code")).toBeVisible();

  await page.getByLabel("Setup code").fill("AAAA-AAAA-AAAA-AAAA-AAAA");
  await page.getByLabel("Email").fill(EMAIL);
  await page.getByLabel("Password", { exact: true }).fill(PASSWORD);
  await page.getByLabel("Confirm password").fill(PASSWORD);
  await page.getByRole("button", { name: "Create admin account" }).click();
  await expect(page.getByText("Setup code is wrong, used or expired.")).toBeVisible();

  await page.getByLabel("Setup code").fill(issueSetupCode());
  await page.getByRole("button", { name: "Create admin account" }).click();
  await expect(page.getByRole("heading", { name: "Overview" })).toBeVisible();
  await expect(page.getByText(EMAIL)).toBeVisible();

  const cookies = await page.context().cookies();
  const session = cookies.find((cookie) => cookie.name === "entro_session");
  expect(session).toMatchObject({ httpOnly: true, sameSite: "Strict" });
  // The session token is not reachable from page script.
  expect(await page.evaluate(() => document.cookie)).not.toContain("entro_session");
});

test("rejects a wrong password and signs in with the right one", async ({ page }) => {
  await signIn(page, "definitely not the password");
  await expect(page.getByRole("alert")).toHaveText("Email or password is incorrect.");
  await expect(page.getByLabel("Password")).toHaveValue("");
  await page.getByLabel("Password").fill(PASSWORD);
  await page.getByRole("button", { name: "Sign in" }).click();
  await expect(page.getByRole("heading", { name: "Overview" })).toBeVisible();
});

test("shows cluster setup state and refreshes through the API", async ({ page }) => {
  await signIn(page);
  await expect(page.getByRole("heading", { name: "Connect your cluster" })).toBeVisible();
  const refresh = page.waitForResponse("**/api/v1/clusters/primary/health");
  await page.getByRole("button", { name: "Refresh status" }).click();
  expect((await refresh).ok()).toBe(true);

  await page.setViewportSize({ width: 375, height: 812 });
  await expect(page.getByRole("heading", { name: "Primary cluster" })).toBeVisible();
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(375);
});

test("shows the last response as stale after a refresh fails", async ({ page }) => {
  await signIn(page);
  await expect(page.getByText("Setup required")).toBeVisible();
  await page.route("**/api/v1/clusters/primary/health", (route) => route.abort());
  await page.getByRole("button", { name: "Refresh status" }).click();
  await expect(page.getByText("Stale", { exact: true })).toBeVisible();
  await expect(page.getByRole("status").filter({ hasText: "refresh failed" })).toHaveText("The refresh failed. Showing the last response.");
});

test("creates an instance and finds it in the inventory", async ({ page }) => {
  await signIn(page);
  await page.getByRole("navigation").getByRole("link", { name: "Instances" }).click();
  await expect(page.getByText("No instances yet.")).toBeVisible();
  await page.getByRole("link", { name: "New instance" }).click();

  await page.getByLabel("Name").fill("E2E Gateway");
  await page.getByLabel(/^Standard/).check();
  await page.getByRole("button", { name: "Create instance" }).click();

  await expect(page.getByRole("heading", { name: "E2E Gateway" })).toBeVisible();
  await expect(page.getByText("Create is waiting for a worker.")).toBeVisible();
  await expect(page.getByRole("region", { name: "Details" }).getByText("Standard", { exact: true })).toBeVisible();

  await page.getByRole("link", { name: "Instances" }).first().click();
  const row = page.getByRole("row", { name: /E2E Gateway/ });
  await expect(row).toContainText("Pending");
  await page.getByRole("searchbox", { name: "Search instances" }).fill("nothing-like-this");
  await expect(page.getByText("No instances match these filters.")).toBeVisible();

  await page.getByRole("navigation").getByRole("link", { name: "Overview" }).click();
  await expect(page.getByRole("link", { name: "E2E Gateway" })).toBeVisible();
});

/** There is no worker in e2e runs: this finishes an instance's active operation the way the worker would. */
async function settle(name: string, observed: string, sql = "") {
  const pool = new pg.Pool({ connectionString: e2eDatabaseUrl, max: 1 });
  try {
    await pool.query(
      `update operations set status = 'SUCCEEDED', finished_at = now()
        where instance_id = (select id from instances where name = $1) and status in ('QUEUED', 'RUNNING')`,
      [name],
    );
    await pool.query(
      `update instances set observed_state = $2, observed_generation = generation,
              initialized_at = coalesce(initialized_at, now()) ${sql} where name = $1`,
      [name, observed],
    );
  } finally {
    await pool.end();
  }
}

test("sets a provider key and default model without ever showing the key again", async ({ page }) => {
  const fakeKey = `sk-ant-e2e-${randomBytes(12).toString("base64url")}`;
  await signIn(page);
  await settle("E2E Gateway", "RUNNING");
  await page.getByRole("navigation").getByRole("link", { name: "Instances" }).click();
  await expect(page.getByRole("heading", { name: "Instances" })).toBeVisible();
  await page.getByRole("table").getByRole("link", { name: "E2E Gateway" }).click();

  const panel = page.getByRole("region", { name: "Model configuration" });
  await expect(panel).toContainText("Not configured");
  const apply = panel.getByRole("button", { name: "Apply and restart" });
  await expect(apply).toBeDisabled();

  await panel.getByRole("listitem").filter({ hasText: "Anthropic" }).getByRole("button", { name: "Add key" }).click();
  const keyField = panel.getByLabel("Anthropic API key");
  await expect(keyField).toHaveAttribute("type", "password");
  await keyField.fill(fakeKey);
  await panel.getByLabel("Default model").fill("anthropic/claude-sonnet-4-6");
  await apply.click();

  await expect(page.getByText("Configure is waiting for a worker.")).toBeVisible();
  await expect(panel.getByLabel("Anthropic API key")).toHaveCount(0);
  await expect(panel).toContainText("Key set · version 1 · not applied yet");
  await expect(panel).toContainText("Revision 1 · Applying");

  // Finish the operation as the worker would.
  const pool = new pg.Pool({ connectionString: e2eDatabaseUrl, max: 1 });
  await pool.query("update instance_configs set status = 'APPLIED', applied_at = now()");
  await pool.query("update instance_secrets set applied_version = rotation_version");
  await pool.query("update credential_staging set encrypted_payload = null, consumed_at = now()");
  await pool.end();
  await settle("E2E Gateway", "RUNNING");
  await expect(panel).toContainText("Revision 1 · Applied", { timeout: 10_000 });
  await expect(panel).toContainText(/Key set · version 1 ·/);
  await expect(panel.getByLabel("Default model")).toHaveValue("anthropic/claude-sonnet-4-6");

  // A model from a provider without a key is refused with a clear message.
  await panel.getByLabel("Default model").fill("openai/gpt-6-astra");
  await apply.click();
  await expect(panel.getByRole("alert")).toContainText("Add an API key for OpenAI");

  // The key never appears again: not in the page, the API responses or local storage.
  await page.reload();
  expect(await page.content()).not.toContain(fakeKey);
  const config = await page.evaluate(async () => (await fetch("/api/v1/instances").then((r) => r.text())) + JSON.stringify(localStorage) + JSON.stringify(sessionStorage));
  expect(config).not.toContain(fakeKey);
});

test("shows live status and logs, and says plainly when the cluster can't be read", async ({ page }) => {
  await signIn(page);
  await settle("E2E Gateway", "RUNNING");
  await page.getByRole("navigation").getByRole("link", { name: "Instances" }).click();
  await expect(page.getByRole("heading", { name: "Instances" })).toBeVisible();
  await page.getByRole("table").getByRole("link", { name: "E2E Gateway" }).click();

  // The e2e API has no cluster connection: everything reads "unavailable", never zero.
  const status = page.getByRole("region", { name: "Live status" });
  await expect(status).toContainText("no cluster connection configured");
  await expect(status.getByRole("definition")).toHaveText(["Unavailable", "Unavailable", "Unavailable", "Unavailable"]);
  const logs = page.getByRole("region", { name: "Logs" });
  await expect(logs).toContainText("Logs are unavailable while the cluster can't be read.");
  await expect(logs.getByRole("button", { name: "Follow" })).toBeDisabled();
  const direct = await page.evaluate(async () => {
    const list = (await fetch("/api/v1/instances").then((r) => r.json())) as { data: { id: string; name: string }[] };
    const id = list.data.find((i) => i.name === "E2E Gateway")!.id;
    const snapshot = await fetch(`/api/v1/instances/${id}/logs`);
    const stream = await fetch(`/api/v1/instances/${id}/logs/stream`);
    return [snapshot.status, (await snapshot.json()).error.code, stream.status];
  });
  expect(direct).toEqual([503, "CLUSTER_UNCONFIGURED", 503]);

  // With a cluster (stood in for by the browser), the page shows pods, events, metrics and logs.
  const pod = "openclaw-gateway-5c9d7-x2x4q";
  await page.route("**/api/v1/instances/*/status", (route) =>
    route.fulfill({
      json: {
        data: {
          cluster: "reachable",
          checkedAt: new Date().toISOString(),
          pods: [{
            name: pod, component: "gateway", phase: "Running", ready: true, restarts: 1, terminating: false,
            createdAt: new Date(Date.now() - 600_000).toISOString(),
            containers: [{ name: "gateway", init: false, ready: true, restarts: 1, state: "running" }],
          }],
          events: [{ type: "Warning", reason: "BackOff", message: "Back-off restarting failed container", object: `Pod/${pod}`, count: 2 }],
          metrics: { status: "unavailable", reason: "The cluster has no metrics server (metrics.k8s.io is not available)." },
        },
      },
    }),
  );
  await page.route("**/api/v1/instances/*/logs?*", (route) =>
    route.fulfill({
      json: {
        data: {
          target: { pod, container: "gateway", previous: false },
          lines: [{ time: "2026-12-07T10:00:00.123456789Z", text: "gateway listening on 18789" }, { text: "token=[REDACTED]" }],
          truncated: false,
        },
      },
    }),
  );
  await page.route("**/api/v1/instances/*/logs/stream?*", (route) =>
    route.fulfill({
      headers: { "Content-Type": "text/event-stream" },
      body: [
        `event: ready\ndata: ${JSON.stringify({ target: { pod, container: "gateway", previous: false }, maxSeconds: 900 })}\n\n`,
        ": keep-alive\n\n",
        `event: lines\ndata: ${JSON.stringify([{ time: "2026-12-07T10:00:05Z", text: "agent main ready" }])}\n\n`,
        `event: end\ndata: ${JSON.stringify({ reason: "ended", message: "The container stopped writing logs (it may have restarted or stopped)." })}\n\n`,
      ].join(""),
    }),
  );
  await page.reload();
  await expect(status.getByRole("definition")).toHaveText(["1 of 1", "1", "Unavailable", "Unavailable"]);
  await expect(status).toContainText("CPU and memory: The cluster has no metrics server");
  await expect(status.getByRole("table")).toContainText(pod);
  await expect(status).toContainText("Back-off restarting failed container");

  const view = logs.getByRole("log", { name: "Container log" });
  await expect(view).toContainText("2026-12-07 10:00:00Z gateway listening on 18789");
  await expect(view).toContainText("token=[REDACTED]");
  await logs.getByLabel("Timestamps").uncheck();
  await expect(view).not.toContainText("2026-12-07");

  await logs.getByRole("button", { name: "Follow" }).click();
  await expect(view).toContainText("agent main ready");
  await expect(logs).toContainText("The container stopped writing logs");
  await expect(logs.getByRole("button", { name: "Follow" })).toBeEnabled();
  await logs.getByRole("button", { name: "Clear" }).click();
  await expect(view).toContainText("No lines loaded.");
  // Nothing from the logs is kept in browser storage.
  expect(await page.evaluate(() => JSON.stringify(localStorage) + JSON.stringify(sessionStorage))).not.toContain("gateway listening");
});

test("stops, resizes, retries and deletes an instance", async ({ page }) => {
  await signIn(page);
  await settle("E2E Gateway", "RUNNING");
  await page.getByRole("navigation").getByRole("link", { name: "Instances" }).click();
  await expect(page.getByRole("heading", { name: "Instances" })).toBeVisible();
  await page.getByRole("table").getByRole("link", { name: "E2E Gateway" }).click();
  await expect(page.getByRole("button", { name: "Start" })).toHaveCount(0);

  await page.getByRole("button", { name: "Stop" }).click();
  const stopDialog = page.getByRole("dialog", { name: "Stop E2E Gateway?" });
  await expect(stopDialog).toContainText("volumes and credentials are kept");
  await stopDialog.getByRole("button", { name: "Stop" }).click();
  await expect(page.getByText("Stop is waiting for a worker.")).toBeVisible();
  await expect(page.getByRole("button", { name: "Delete" })).toBeDisabled();

  await settle("E2E Gateway", "STOPPED");
  await expect(page.getByRole("button", { name: "Start" })).toBeVisible({ timeout: 10_000 });

  await page.getByLabel(/^Heavy/).check();
  await page.getByRole("button", { name: "Apply profile" }).click();
  await expect(page.getByText("Update is waiting for a worker.")).toBeVisible();

  // The update fails; the admin retries it from the failure notice.
  const pool = new pg.Pool({ connectionString: e2eDatabaseUrl, max: 1 });
  await pool.query(
    `update operations set status = 'FAILED', error_code = 'GATEWAY_TIMEOUT', error_summary = 'The Gateway did not become ready in time.', finished_at = now()
      where type = 'UPDATE' and status = 'QUEUED'`,
  );
  await pool.end();
  await expect(page.getByText("Update failed (GATEWAY_TIMEOUT)")).toBeVisible({ timeout: 10_000 });
  await page.getByRole("button", { name: "Retry update" }).click();
  await expect(page.getByText("Update is waiting for a worker.")).toBeVisible();
  await settle("E2E Gateway", "STOPPED");

  const revisions = page.getByRole("region", { name: "Revisions" });
  // Header, then generations 4 (resize), 3 (stop), 2 (configure) and 1 (create).
  await expect(revisions.getByRole("row")).toHaveCount(5, { timeout: 10_000 });
  await expect(revisions.getByRole("row").nth(1)).toContainText("Heavy");

  await page.getByRole("button", { name: "Delete" }).click();
  const deleteDialog = page.getByRole("dialog", { name: "Delete E2E Gateway?" });
  const confirm = deleteDialog.getByRole("button", { name: "Delete and keep data" });
  await expect(confirm).toBeDisabled();
  await deleteDialog.getByLabel("Type E2E Gateway to confirm").fill("E2E Gateway");
  await confirm.click();
  await expect(page.getByText("Delete is waiting for a worker.")).toBeVisible();

  await settle("E2E Gateway", "DELETED", ", data_retained_at = now()");
  await expect(page.getByRole("button", { name: "Purge data" })).toBeVisible({ timeout: 10_000 });
  await expect(page.getByText("Deleted with its data kept.")).toBeVisible();
});

test("returns to sign-in when the session ends", async ({ page }) => {
  await signIn(page);
  await expect(page.getByRole("heading", { name: "Overview" })).toBeVisible();
  await page.context().clearCookies();
  await page.getByRole("navigation").getByRole("link", { name: "Settings" }).click();
  await expect(page.getByRole("heading", { name: "Sign in" })).toBeVisible();
  await expect(page.getByText("Your session ended. Sign in again to continue.")).toBeVisible();
});

test("signs out and lists security activity", async ({ page }) => {
  await signIn(page);
  await page.getByRole("navigation").getByRole("link", { name: "Settings" }).click();
  const activity = page.getByRole("region", { name: "Security activity" });
  const rows = activity.getByRole("row");
  await expect(rows.filter({ hasText: "Admin account setup" }).filter({ hasText: "Succeeded" })).toHaveCount(1);
  await expect(rows.filter({ hasText: "Admin account setup" }).filter({ hasText: "Failed" })).toHaveCount(1);
  await expect(rows.filter({ hasText: "Sign-in" }).filter({ hasText: "Failed" })).toHaveCount(1);

  await page.getByRole("button", { name: "Sign out" }).click();
  await expect(page.getByRole("heading", { name: "Sign in" })).toBeVisible();
  await page.goto("/#/settings");
  await expect(page.getByRole("heading", { name: "Sign in" })).toBeVisible();
});

test("the API refuses unauthenticated and cross-site requests", async ({ request }) => {
  expect((await request.get("/api/v1/instances")).status()).toBe(401);
  expect((await request.get("/api/v1/audit-logs")).status()).toBe(401);
  const crossSite = await request.post("/api/v1/auth/login", {
    headers: { Origin: "https://evil.example" },
    data: { email: EMAIL, password: PASSWORD },
  });
  expect(crossSite.status()).toBe(403);
});
