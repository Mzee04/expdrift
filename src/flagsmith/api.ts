import type { ExperimentSnapshot, RunningExperiment, Variation } from "../types.ts";
import { GetOnlyClient, mapLimit, type FetchLike } from "./http.ts";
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
import { FlagsmithApiError, type ExperimentSource } from "./source.ts";

export interface ApiSourceOptions {
  apiUrl?: string;
  dashboardUrl?: string;
  apiKey: string;
  environmentKey: string;
  projectId?: string | number | null;
  fetch?: FetchLike;
  sleep?: (ms: number) => Promise<void>;
  maxRequests?: number;
  /** Requests in flight at once. Default 6. */
  concurrency?: number;
  /** Also read exposure counts (display only, one extra request per experiment). Default false. */
  includeExposures?: boolean;
  /** Allow plain http:// to a non-local API host (off by default). */
  allowInsecureHttp?: boolean;
}

export const DEFAULT_CONCURRENCY = 6;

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
      allowInsecureHttp: opts.allowInsecureHttp,
    });
  }

  async listRunningExperiments(): Promise<ExperimentSnapshot> {
    const env = encodeURIComponent(this.#opts.environmentKey);
    const warnings: string[] = [];
    const incomplete: string[] = [];
    let limitReached = false;
    /**
     * Setup problems (401/403/404, refused redirect or http) fail the whole check; the request cap is
     * remembered so it always fails; anything else (outage, unexpected shape) makes the result incomplete.
     */
    const softFail = (err: unknown): string => {
      if (err instanceof FlagsmithApiError && err.kind === "config") throw err;
      if (err instanceof FlagsmithApiError && err.kind === "limit") limitReached = true;
      return (err as Error).message;
    };
    const items = [];
    let next: string | null = `/api/v1/environments/${env}/experiments/?status=running`;
    while (next) {
      const page = pageSchema(experimentSchema).parse(await this.client.get(next));
      items.push(...page.results.filter((e) => e.status.toLowerCase() === "running"));
      next = page.next ?? null;
    }

    // One request per metric id, shared by every experiment that uses it.
    const metricCache = new Map<number, Promise<{ name: string; event: string | null } | { error: string }>>();
    const readMetric = (id: number) => {
      let p = metricCache.get(id);
      if (!p) {
        p = this.client
          .get(`/api/v1/environments/${env}/experiment-metrics/${id}/`)
          .then((raw) => {
            const metric = metricSchema.parse(raw);
            return { name: metric.name, event: metricEvent(metric.definition) };
          })
          .catch((err: unknown) => ({ error: softFail(err) }));
        metricCache.set(id, p);
      }
      return p;
    };

    const dash = (this.#opts.dashboardUrl || DEFAULT_DASHBOARD_URL).replace(/\/+$/, "");
    const experiments = await mapLimit(items, this.#opts.concurrency ?? DEFAULT_CONCURRENCY, async (e): Promise<RunningExperiment> => {
      let options: MvOption[] = e.feature.multivariate_options;
      if (this.#opts.projectId) {
        try {
          options = await this.#readAllOptions(e.feature.id);
        } catch (err) {
          incomplete.push(`Could not read the variations of flag ${e.feature.name} (${softFail(err)}), so variation keys were not checked against the live list.`);
        }
      }
      const variations: Variation[] = options.map((o) => ({ id: o.id, key: o.key ?? null, value: mvValue(o) }));

      const metrics = [];
      for (const m of e.metrics) {
        const r = await readMetric(m.metric);
        if ("error" in r) {
          incomplete.push(`Could not read metric ${m.metric} of experiment "${e.name}" (${r.error}).`);
          metrics.push({ id: m.metric, name: m.metric_name ?? `metric ${m.metric}`, event: null, definitionUnknown: true });
          continue;
        }
        if (!r.event) incomplete.push(`Unknown metric definition for metric "${r.name}" (id ${m.metric}) of experiment "${e.name}", so its event name was not checked.`);
        metrics.push({ id: m.metric, name: r.name, event: r.event, definitionUnknown: r.event === null });
      }

      let exposures: number | null = null;
      if (this.#opts.includeExposures) {
        try {
          const ex = exposuresSchema.parse(await this.client.get(`/api/v1/environments/${env}/experiments/${e.id}/exposures/`));
          exposures = totalExposures(ex.exposures?.payload ?? null);
        } catch {
          exposures = null; // display only; never affects the result
        }
      }

      return {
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
          ? `${dash}/project/${encodeURIComponent(String(this.#opts.projectId))}/environment/${env}/experiments/${e.id}`
          : null,
      };
    });
    return { fetchedAt: new Date().toISOString(), source: this.name, experiments, warnings, incomplete: [...new Set(incomplete)], ...(limitReached ? { limitReached } : {}) };
  }

  /** Reads every variation of a flag, following pagination (same-origin only, enforced by the client). */
  async #readAllOptions(featureId: number): Promise<MvOption[]> {
    const out: MvOption[] = [];
    let next: string | null = `/api/v1/projects/${encodeURIComponent(String(this.#opts.projectId))}/features/${featureId}/mv-options/`;
    while (next) {
      const raw = await this.client.get(next);
      if (Array.isArray(raw)) {
        out.push(...raw.map((o) => mvOptionSchema.parse(o)));
        break;
      }
      const page = pageSchema(mvOptionSchema).parse(raw);
      out.push(...page.results);
      next = page.next ?? null;
    }
    return out;
  }
}
