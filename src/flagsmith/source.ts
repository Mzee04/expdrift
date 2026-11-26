import type { ExperimentSnapshot } from "../types.ts";

/** Anything that can list the running experiments for one Flagsmith environment. Read-only by design. */
export interface ExperimentSource {
  readonly name: string;
  listRunningExperiments(): Promise<ExperimentSnapshot>;
}

export class FlagsmithApiError extends Error {
  readonly status: number | null;
  constructor(message: string, status: number | null) {
    super(message);
    this.name = "FlagsmithApiError";
    this.status = status;
  }
}
