import { readFileSync } from "node:fs";
import { z } from "zod";
import type { ExperimentSnapshot } from "../types.ts";
import type { ExperimentSource } from "./source.ts";

const scalar = z.union([z.string(), z.number(), z.boolean()]).nullable();
const snapshotSchema = z.object({
  fetchedAt: z.string().optional(),
  source: z.string().optional(),
  warnings: z.array(z.string()).optional(),
  incomplete: z.array(z.string()).optional(),
  experiments: z.array(
    z.object({
      id: z.number(),
      name: z.string(),
      status: z.string().default("running"),
      hypothesis: z.string().nullable().optional(),
      startedAt: z.string().nullable().optional(),
      flag: z.object({
        id: z.number(),
        name: z.string(),
        controlValue: scalar.default(null),
        variations: z.array(z.object({ id: z.number(), key: z.string().nullable(), value: scalar })),
      }),
      metrics: z.array(
        z.object({
          id: z.number(),
          name: z.string(),
          event: z.string().nullable(),
          definitionUnknown: z.boolean().default(false),
        }),
      ),
      exposures: z.number().nullable().optional(),
      dashboardUrl: z.string().nullable().optional(),
    }),
  ),
});

/** Reads a recorded snapshot (`expdrift snapshot` output) so demos and tests run with no key. */
export class OfflineSource implements ExperimentSource {
  readonly name = "offline-snapshot";
  readonly #file: string;
  constructor(file: string) {
    this.#file = file;
  }
  async listRunningExperiments(): Promise<ExperimentSnapshot> {
    const parsed = snapshotSchema.parse(JSON.parse(readFileSync(this.#file, "utf8")));
    return {
      fetchedAt: parsed.fetchedAt ?? new Date().toISOString(),
      source: `${this.name}:${this.#file}`,
      warnings: parsed.warnings ?? [],
      incomplete: parsed.incomplete ?? [],
      experiments: parsed.experiments.filter((e) => e.status.toLowerCase() === "running"),
    };
  }
}
