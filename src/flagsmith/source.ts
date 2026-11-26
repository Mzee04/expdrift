import type { ExperimentSnapshot } from "../types.ts";

/** Anything that can list the running experiments for one Flagsmith environment. Read-only by design. */
export interface ExperimentSource {
  readonly name: string;
  listRunningExperiments(): Promise<ExperimentSnapshot>;
}

/**
 * - `outage`: network error, timeout, 5xx or 429 after retries. Only this may pass the check (with a warning).
 * - `config`: 401/403/404/other 4xx, a wrong environment key, a refused redirect. Always fails: it is a setup problem, not an outage.
 * - `limit`: the per-run request cap was hit, so the result would be incomplete. Never passes silently.
 */
export type FlagsmithErrorKind = "outage" | "config" | "limit";

export class FlagsmithApiError extends Error {
  readonly status: number | null;
  readonly kind: FlagsmithErrorKind;
  constructor(message: string, status: number | null, kind?: FlagsmithErrorKind) {
    super(message);
    this.name = "FlagsmithApiError";
    this.status = status;
    this.kind = kind ?? (status === null || status === 429 || status >= 500 ? "outage" : "config");
  }
}
