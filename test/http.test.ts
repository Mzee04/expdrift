import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { FlagsmithApiSource } from "../src/flagsmith/api.ts";
import { GetOnlyClient } from "../src/flagsmith/http.ts";
import { FlagsmithApiError } from "../src/flagsmith/source.ts";
import { mockFetch } from "./helpers.ts";

const noSleep = async () => {};

describe("GetOnlyClient", () => {
  it("exposes no method other than get", () => {
    const methods = Object.getOwnPropertyNames(GetOnlyClient.prototype).filter((m) => m !== "constructor");
    expect(methods).toEqual(["get"]);
    const client = new GetOnlyClient({ baseUrl: "https://x", apiKey: "k" }) as unknown as Record<string, unknown>;
    for (const m of ["post", "put", "patch", "delete", "request"]) expect(client[m]).toBeUndefined();
  });

  it("sends only GET with the Api-Key header", async () => {
    const { fetch, calls } = mockFetch({ "/a": { ok: true } });
    const c = new GetOnlyClient({ baseUrl: "https://x/", apiKey: "secret-key-123", fetch });
    await c.get("/a");
    expect(calls[0]!.method).toBe("GET");
    expect(calls[0]!.headers.Authorization).toBe("Api-Key secret-key-123");
  });

  it("honours Retry-After on 429 and then succeeds", async () => {
    const waits: number[] = [];
    const { fetch } = mockFetch({ "/a": (n) => (n === 1 ? { status: 429, headers: { "retry-after": "2" } } : { status: 200, body: { ok: 1 } }) });
    const c = new GetOnlyClient({ baseUrl: "https://x", apiKey: "k", fetch, sleep: async (ms) => void waits.push(ms) });
    expect(await c.get("/a")).toEqual({ ok: 1 });
    expect(waits).toEqual([2000]);
  });

  it("raises a clear error on 401", async () => {
    const { fetch } = mockFetch({ "/a": () => ({ status: 401 }) });
    const c = new GetOnlyClient({ baseUrl: "https://x", apiKey: "k", fetch, sleep: noSleep });
    await expect(c.get("/a")).rejects.toThrow(/401/);
  });

  it("caps requests per run", async () => {
    const { fetch } = mockFetch({ "/a": {} });
    const c = new GetOnlyClient({ baseUrl: "https://x", apiKey: "k", fetch, maxRequests: 1 });
    await c.get("/a");
    await expect(c.get("/a")).rejects.toBeInstanceOf(FlagsmithApiError);
  });

  it("source code never issues a non-GET request to Flagsmith", () => {
    const files: string[] = [];
    const walk = (d: string) => {
      for (const n of readdirSync(d)) {
        const p = join(d, n);
        if (statSync(p).isDirectory()) walk(p);
        else files.push(p);
      }
    };
    walk(new URL("../src/flagsmith", import.meta.url).pathname);
    for (const f of files) {
      const text = readFileSync(f, "utf8");
      expect(text, f).not.toMatch(/method:\s*["'](POST|PUT|PATCH|DELETE)["']/i);
    }
  });
});

describe("FlagsmithApiSource", () => {
  const env = "ENV_KEY_PLACEHOLDER";
  it("paginates, filters to running and parses recorded self-hosted responses", async () => {
    const page1 = { count: 2, next: `https://x/api/v1/environments/${env}/experiments/?status=running&page=2`, results: [] };
    const raw = (await import("./fixtures/api/experiments.json", { with: { type: "json" } })).default;
    const metric = (await import("./fixtures/api/metric.json", { with: { type: "json" } })).default;
    const mv = (await import("./fixtures/api/mv-options.json", { with: { type: "json" } })).default;
    const paused = { ...raw.results[0], id: 9, status: "paused" };
    const { fetch, calls } = mockFetch({
      [`/api/v1/environments/${env}/experiments/?status=running`]: page1,
      [`/api/v1/environments/${env}/experiments/?status=running&page=2`]: { ...raw, results: [...raw.results, paused] },
      [`/api/v1/environments/${env}/experiment-metrics/2/`]: metric,
      [`/api/v1/projects/2/features/2/mv-options/`]: mv,
      [`/api/v1/environments/${env}/experiments/1/exposures/`]: { exposures: null },
    });
    const src = new FlagsmithApiSource({ apiKey: "k", environmentKey: env, projectId: 2, apiUrl: "https://x", dashboardUrl: "https://dash", fetch, sleep: noSleep });
    const snap = await src.listRunningExperiments();
    expect(calls[0]!.url).toContain("status=running");
    expect(calls.every((c) => c.method === "GET")).toBe(true);
    expect(snap.experiments).toHaveLength(1);
    const e = snap.experiments[0]!;
    expect(e.flag).toEqual({ id: 2, name: "checkout_button", controlValue: "Checkout", variations: [{ id: 2, key: "buy_now", value: "Buy now" }] });
    expect(e.metrics[0]).toMatchObject({ event: "checkout_completed", name: "Checkout completed" });
    expect(e.exposures).toBeNull();
    expect(e.dashboardUrl).toBe(`https://dash/project/2/environment/${env}/experiments/1`);
  });

  it("parses responses recorded from Flagsmith Cloud (api.flagsmith.com)", async () => {
    const raw = (await import("./fixtures/api/cloud/experiments.json", { with: { type: "json" } })).default;
    const metric = (await import("./fixtures/api/cloud/metric.json", { with: { type: "json" } })).default;
    const mv = (await import("./fixtures/api/cloud/mv-options.json", { with: { type: "json" } })).default;
    const exposures = (await import("./fixtures/api/cloud/exposures.json", { with: { type: "json" } })).default;
    const { fetch, calls } = mockFetch({
      [`/api/v1/environments/${env}/experiments/?status=running`]: raw,
      [`/api/v1/environments/${env}/experiment-metrics/579/`]: metric,
      [`/api/v1/projects/56477/features/305191/mv-options/`]: mv,
      [`/api/v1/environments/${env}/experiments/585/exposures/`]: exposures,
    });
    const src = new FlagsmithApiSource({ apiKey: "k", environmentKey: env, projectId: 56477, fetch, sleep: noSleep });
    const snap = await src.listRunningExperiments();
    expect(calls.every((c) => c.method === "GET" && c.url.startsWith("https://api.flagsmith.com/api/v1/"))).toBe(true);
    expect(snap.warnings).toEqual([]);
    expect(snap.experiments).toHaveLength(1);
    const e = snap.experiments[0]!;
    expect(e.status).toBe("running");
    expect(e.flag).toEqual({ id: 305191, name: "checkout_button", controlValue: "Checkout", variations: [{ id: 37104, key: "buy_now", value: "Buy now" }] });
    expect(e.metrics[0]).toMatchObject({ id: 579, event: "checkout_completed", name: "Checkout completed", definitionUnknown: false });
    expect(e.dashboardUrl).toBe(`https://app.flagsmith.com/project/56477/environment/${env}/experiments/585`);
  });

  it("reports an unknown metric definition instead of crashing", async () => {
    const raw = (await import("./fixtures/api/experiments.json", { with: { type: "json" } })).default;
    const { fetch } = mockFetch({
      [`/api/v1/environments/${env}/experiments/?status=running`]: raw,
      [`/api/v1/environments/${env}/experiment-metrics/2/`]: { id: 2, name: "Odd", definition: { version: 2, sql: "select 1" } },
    });
    const src = new FlagsmithApiSource({ apiKey: "k", environmentKey: env, fetch, sleep: noSleep, includeExposures: false });
    const snap = await src.listRunningExperiments();
    expect(snap.experiments[0]!.metrics[0]).toMatchObject({ event: null, definitionUnknown: true });
    expect((snap.incomplete ?? []).join()).toMatch(/Unknown metric definition/);
  });
});
