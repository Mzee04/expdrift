/**
 * Seeds a local, self-hosted Flagsmith (docker compose) with the demo experiment ExpDrift guards:
 * flag `checkout_button` (control "Checkout", variation key `buy_now`), metric event
 * `checkout_completed`, and a RUNNING experiment. Writes credentials to selfhosted/.state/
 * (git-ignored) and never prints them.
 *
 * This script writes to Flagsmith because it sets up a sandbox. ExpDrift itself only reads.
 */
import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const API = (process.env.FLAGSMITH_API_URL || "http://localhost:8000").replace(/\/+$/, "");
const here = dirname(fileURLToPath(import.meta.url));
const stateDir = join(here, ".state");
const stateFile = join(stateDir, "selfhosted.env");

type Json = Record<string, unknown>;

async function call(method: string, path: string, auth: string | null, body?: unknown): Promise<Json> {
  const res = await fetch(`${API}${path}`, {
    method,
    headers: { "Content-Type": "application/json", Accept: "application/json", ...(auth ? { Authorization: auth } : {}) },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  if (!res.ok) throw new Error(`${method} ${path} -> ${res.status}: ${text.slice(0, 400)}`);
  return text ? (JSON.parse(text) as Json) : {};
}

async function waitForApi(): Promise<void> {
  for (let i = 0; i < 90; i++) {
    try {
      const r = await fetch(`${API}/health`);
      if (r.ok) return;
    } catch {
      /* not up yet */
    }
    await new Promise((r) => setTimeout(r, 2000));
  }
  throw new Error(`Flagsmith did not become healthy at ${API}`);
}

async function main(): Promise<void> {
  if (existsSync(stateFile)) {
    console.log(`Already seeded. Credentials are in ${stateFile} (not printed). Delete it and run selfhosted:down -v to start over.`);
    return;
  }
  await waitForApi();
  const email = `expdrift-admin-${randomBytes(3).toString("hex")}@example.test`;
  const password = randomBytes(18).toString("base64url") + "Aa1!";
  await call("POST", "/api/v1/auth/users/", null, { email, password, re_password: password, first_name: "ExpDrift", last_name: "Demo" });
  const login = await call("POST", "/api/v1/auth/login/", null, { email, password });
  const token = `Token ${String(login.key)}`;

  const org = await call("POST", "/api/v1/organisations/", token, { name: "ExpDrift Demo" });
  const project = await call("POST", "/api/v1/projects/", token, { name: "Demo shop", organisation: org.id });
  const env = await call("POST", "/api/v1/environments/", token, { name: "Production", project: project.id });
  const envKey = String(env.api_key);

  const feature = await call("POST", `/api/v1/projects/${project.id}/features/`, token, {
    name: "checkout_button",
    initial_value: "Checkout",
    default_enabled: true,
    type: "MULTIVARIATE",
    description: "Checkout button copy. Experiment: does 'Buy now' lift completed checkouts?",
  });
  const mv = await call("POST", `/api/v1/projects/${project.id}/features/${feature.id}/mv-options/`, token, {
    feature: feature.id,
    type: "unicode",
    string_value: "Buy now",
    key: "buy_now",
    default_percentage_allocation: 50,
  });

  // Store SDK events in Flagsmith's own Postgres (self-hosted sandbox mode).
  await call("POST", `/api/v1/environments/${envKey}/warehouse-connections/`, token, {
    warehouse_type: "postgres",
    name: "Flagsmith database",
    config: { source: "flagsmith_database" },
  });

  const metric = await call("POST", `/api/v1/environments/${envKey}/experiment-metrics/`, token, {
    name: "Checkout completed",
    aggregation: "occurrence",
    direction: "up",
    definition: { version: 1, event: "checkout_completed" },
  });
  const experiment = await call("POST", `/api/v1/environments/${envKey}/experiments/`, token, {
    feature: feature.id,
    name: "Checkout button test",
    hypothesis: "A 'Buy now' button lifts completed checkouts",
    metrics: [{ metric: metric.id, expected_direction: "increase" }],
    experiment_rollout: {
      enabled: true,
      rollout_percentage: 100,
      feature_state_value: { type: "string", value: "Checkout" },
      multivariate_feature_state_values: [{ multivariate_feature_option: mv.id, percentage_allocation: 50 }],
    },
  });
  await call("POST", `/api/v1/environments/${envKey}/experiments/${experiment.id}/start/`, token, {});

  const orgKey = await call("POST", `/api/v1/organisations/${org.id}/master-api-keys/`, token, { name: "expdrift-readonly-demo", is_admin: true });
  const serverKey = await call("POST", `/api/v1/environments/${envKey}/api-keys/`, token, { name: "demo-shop" });

  mkdirSync(stateDir, { recursive: true });
  writeFileSync(
    stateFile,
    [
      "# Written by selfhosted/seed.ts. Local sandbox only. Do not commit.",
      `FLAGSMITH_API_URL=${API}`,
      `FLAGSMITH_DASHBOARD_URL=${API}`,
      `FLAGSMITH_API_KEY=${String(orgKey.key)}`,
      `FLAGSMITH_ENVIRONMENT_KEY=${envKey}`,
      `FLAGSMITH_PROJECT_ID=${String(project.id)}`,
      `FLAGSMITH_SERVER_SIDE_KEY=${String(serverKey.key)}`,
      `FLAGSMITH_SDK_API_URL=${API}/api/v1/`,
      `FLAGSMITH_EVENTS_API_URL=${API}/api/`,
      `FLAGSMITH_ADMIN_EMAIL=${email}`,
      `FLAGSMITH_ADMIN_PASSWORD=${password}`,
      "",
    ].join("\n"),
    { mode: 0o600 },
  );
  console.log(`Seeded self-hosted Flagsmith at ${API}: project ${String(project.id)}, flag checkout_button, experiment ${String(experiment.id)} running.`);
  console.log(`Credentials written to ${stateFile} (not printed).`);
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  main().catch((err) => {
    console.error(String((err as Error).message));
    process.exit(1);
  });
}

export { readFileSync };
