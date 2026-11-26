import { z } from "zod";

/**
 * Shapes observed in the Flagsmith Management API (v2.295, self-hosted and the public OpenAPI spec).
 * Parsed loosely on purpose: Experimentation is in beta, so unknown extra fields are ignored and
 * loosely typed fields (metric `definition`, exposures `payload`) are handled defensively.
 */
const scalar = z.union([z.string(), z.number(), z.boolean()]).nullable().optional();

export const mvOptionSchema = z
  .object({
    id: z.number(),
    key: z.string().nullable().optional(),
    type: z.string().nullable().optional(),
    string_value: z.string().nullable().optional(),
    integer_value: z.number().nullable().optional(),
    boolean_value: z.boolean().nullable().optional(),
    default_percentage_allocation: z.number().nullable().optional(),
  })
  .passthrough();
export type MvOption = z.infer<typeof mvOptionSchema>;

export const experimentMetricSchema = z
  .object({
    id: z.number().optional(),
    metric: z.number(),
    metric_name: z.string().optional(),
    aggregation: z.string().optional(),
    direction: z.string().optional(),
    expected_direction: z.string().nullable().optional(),
  })
  .passthrough();

export const experimentSchema = z
  .object({
    id: z.number(),
    name: z.string(),
    hypothesis: z.string().nullable().optional(),
    status: z.string(),
    started_at: z.string().nullable().optional(),
    feature: z
      .object({
        id: z.number(),
        name: z.string(),
        type: z.string().nullable().optional(),
        initial_value: scalar,
        multivariate_options: z.array(mvOptionSchema).optional().default([]),
      })
      .passthrough(),
    metrics: z.array(experimentMetricSchema).optional().default([]),
  })
  .passthrough();
export type ApiExperiment = z.infer<typeof experimentSchema>;

export const pageSchema = <T extends z.ZodTypeAny>(item: T) =>
  z
    .object({
      count: z.number().optional(),
      next: z.string().nullable().optional(),
      results: z.array(item),
    })
    .passthrough();

export const metricSchema = z
  .object({
    id: z.number(),
    name: z.string(),
    aggregation: z.string().optional(),
    direction: z.string().optional(),
    definition: z.unknown().optional(),
  })
  .passthrough();
export type ApiMetric = z.infer<typeof metricSchema>;

export const exposuresSchema = z
  .object({
    exposures: z
      .object({ payload: z.unknown().optional() })
      .passthrough()
      .nullable()
      .optional(),
  })
  .passthrough();

/** Reads `definition.event` from `{"version": 1, "event": "..."}`; returns null for any other shape. */
export function metricEvent(definition: unknown): string | null {
  if (definition && typeof definition === "object" && "event" in definition) {
    const ev = (definition as { event: unknown }).event;
    if (typeof ev === "string" && ev.length > 0) return ev;
  }
  return null;
}

/** Best-effort total exposure count from an exposures payload; null means "not computed yet". */
export function totalExposures(payload: unknown): number | null {
  if (payload == null) return null;
  if (typeof payload === "number") return payload;
  if (Array.isArray(payload)) {
    let sum = 0;
    let seen = false;
    for (const row of payload) {
      if (row && typeof row === "object") {
        for (const k of ["exposures", "count", "identities"]) {
          const v = (row as Record<string, unknown>)[k];
          if (typeof v === "number") {
            sum += v;
            seen = true;
            break;
          }
        }
      }
    }
    return seen ? sum : null;
  }
  if (typeof payload === "object") {
    const rec = payload as Record<string, unknown>;
    for (const k of ["total", "total_exposures", "count"]) {
      if (typeof rec[k] === "number") return rec[k] as number;
    }
    for (const k of ["variants", "results"]) {
      if (rec[k] !== undefined) return totalExposures(rec[k]);
    }
  }
  return null;
}

export function mvValue(o: MvOption): string | number | boolean | null {
  if (o.string_value != null && o.string_value !== "") return o.string_value;
  if (o.integer_value != null) return o.integer_value;
  if (o.boolean_value != null) return o.boolean_value;
  return o.string_value ?? null;
}
