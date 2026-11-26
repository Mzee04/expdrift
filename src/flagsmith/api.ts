import type { ExperimentSnapshot, RunningExperiment, Variation } from "../types.ts";
import { GetOnlyClient, type FetchLike } from "./http.ts";
import {
  exposuresSchema,
  experimentSchema,
  metricEvent,
  metricSchema,
  mvOptionSchema,
  mvValue,
  pageSchema,
  totalExposures,
  type MvOption,
} from "./schemas.ts";
import type { ExperimentSource } from "./source.ts";

export interface ApiSourceOptions {
  apiUrl?: string;
  dashboardUrl?: string;
  apiKey: string;
  environmentKey: string;
  projectId?: string | number | null;
  fetch?: FetchLike;
  sleep?: (ms: number) => Promise<void>;
  maxRequests?: number;
  includeExposures?: boolean;
}

export const DEFAULT_API_URL = "https://api.flagsmith.com";
export const DEFAULT_DASHBOARD_URL = "https://app.flagsmith.com";

/** Reads running experiments through the Flagsmith Management API. GET requests only. */
export class FlagsmithApiSource implements ExperimentSource {
  readonly name = "flagsmith-api";
  readonly client: GetOnlyClient;
  readonly #opts: ApiSourceOptions;

  constructor(opts: ApiSourceOptions) {
    this.#opts = opts;
    this.client = new GetOnlyClient({
      baseUrl: opts.apiUrl || DEFAULT_API_URL,
      apiKey: opts.apiKey,
      fetch: opts.fetch,
      sleep: opts.sleep,
      maxRequests: opts.maxRequests,
    });
  }

  async listRunningExperiments(): Promise<ExperimentSnapshot> {
    const env = encodeURIComponent(this.#opts.environmentKey);
    const warnings: string[] = [];
    const items = [];
    let next: string | null = `/api/v1/environments/${env}/experiments/?status=running`;
    while (next) {
      const page = pageSchema(experimentSchema).parse(await this.client.get(next));
      items.push(...page.results.filter((e) => e.status.toLowerCase() === "running"));
      next = page.next ?? null;
    }

    const metricCache = new Map<number, { name: string; event: string | null }>();
    const experiments: RunningExperiment[] = [];
    for (const e of items) {
      let options: MvOption[] = e.feature.multivariate_options;
      if (this.#opts.projectId) {
        try {
          const raw = await this.client.get(
            `/api/v1/projects/${encodeURIComponent(String(this.#opts.projectId))}/features/${e.feature.id}/mv-options/`,
          );
          const list = Array.isArray(raw) ? raw : pageSchema(mvOptionSchema).parse(raw).results;
          options = list.map((o) => mvOptionSchema.parse(o));
        } catch (err) {
          warnings.push(`Could not read variations for flag ${e.feature.name}: ${(err as Error).message}`);
        }
      }
      const variations: Variation[] = options.map((o) => ({ id: o.id, key: o.key ?? null, value: mvValue(o) }));

      const metrics = [];
      for (const m of e.metrics) {
        let cached = metricCache.get(m.metric);
        if (!cached) {
          const metric = metricSchema.parse(await this.client.get(`/api/v1/environments/${env}/experiment-metrics/${m.metric}/`));
          cached = { name: metric.name, event: metricEvent(metric.definition) };
          metricCache.set(m.metric, cached);
          if (!cached.event) warnings.push(`Unknown metric definition for metric "${metric.name}" (id ${metric.id})`);
        }
        metrics.push({ id: m.metric, name: cached.name, event: cached.event, definitionUnknown: cached.event === null });
      }

      let exposures: number | null = null;
      if (this.#opts.includeExposures !== false) {
        try {
          const ex = exposuresSchema.parse(await this.client.get(`/api/v1/environments/${env}/experiments/${e.id}/exposures/`));
          exposures = totalExposures(ex.exposures?.payload ?? null);
        } catch {
          exposures = null;
        }
      }

      const dash = (this.#opts.dashboardUrl || DEFAULT_DASHBOARD_URL).replace(/\/+$/, "");
      experiments.push({
        id: e.id,
        name: e.name,
        status: e.status.toLowerCase(),
        hypothesis: e.hypothesis ?? null,
        startedAt: e.started_at ?? null,
        flag: {
          id: e.feature.id,
          name: e.feature.name,
          controlValue: e.feature.initial_value ?? null,
          variations,
        },
        metrics,
        exposures,
        dashboardUrl: this.#opts.projectId
          ? `${dash}/project/${this.#opts.projectId}/environment/${this.#opts.environmentKey}/experiments/${e.id}`
          : null,
      });
    }
    return { fetchedAt: new Date().toISOString(), source: this.name, experiments, warnings };
  }
}
