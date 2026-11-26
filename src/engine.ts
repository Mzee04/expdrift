import { changedFilesBetween, diffFindings } from "./diff.ts";
import { FlagsmithApiError, type ExperimentSource } from "./flagsmith/source.ts";
import { loadConfig, readConfigText, scanTree } from "./scan/index.ts";
import type { FileTree } from "./tree.ts";
import type { ExperimentSnapshot, Report, RunningExperiment, ScanResult } from "./types.ts";

export interface AnalyzeOptions {
  source: ExperimentSource;
  base: FileTree;
  head: FileTree;
  /** Strict mode: an outage throws, and the exit code fails on an incomplete result. */
  failOnApiError?: boolean;
}

/** A Flagsmith setup problem (bad key, wrong environment, wrong URL). Always fails the check. */
export class FlagsmithConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "FlagsmithConfigError";
  }
}

const NO_SUPPRESSED = { count: 0, rules: [] as string[] };

export async function analyze(opts: AnalyzeOptions): Promise<Report> {
  // The config comes from the BASE branch: a PR must not be able to silence ExpDrift by
  // adding ignore:/include:/exclude: entries to its own .expdrift.yml.
  const config = loadConfig(opts.base);
  const checkedAt = new Date().toISOString();
  const configWarnings: string[] = [];
  if (readConfigText(opts.head) !== readConfigText(opts.base)) {
    configWarnings.push("This PR changes .expdrift.yml. ExpDrift used the base branch's config; the change takes effect after it is merged.");
  }

  let snap: ExperimentSnapshot;
  try {
    snap = await opts.source.listRunningExperiments();
  } catch (err) {
    if (err instanceof FlagsmithApiError && err.kind === "outage") {
      if (opts.failOnApiError) throw err;
      return {
        status: "unavailable",
        findings: [],
        unverifiable: [],
        experiments: [],
        warnings: [`Could not reach Flagsmith (${err.message}). The check passes with this warning so an outage never blocks merges; set fail-on-api-error to fail instead.`, ...configWarnings],
        incompleteReasons: [],
        suppressed: NO_SUPPRESSED,
        checkedAt,
        apiError: true,
      };
    }
    if (err instanceof FlagsmithApiError && err.kind === "limit") {
      return {
        status: "incomplete",
        findings: [],
        unverifiable: [],
        experiments: [],
        warnings: configWarnings,
        incompleteReasons: [`${err.message}. No experiments were checked.`],
        suppressed: NO_SUPPRESSED,
        checkedAt,
        apiError: false,
      };
    }
    // 401/403/404, a refused redirect, a non-JSON or unexpected response: a setup problem, so fail.
    throw new FlagsmithConfigError(`Flagsmith misconfiguration: ${(err as Error).message}`);
  }

  const experiments = snap.experiments;
  const base = scanTree(opts.base, config);
  const head = scanTree(opts.head, config);
  const read = (t: FileTree, files: string[]) => new Map(files.map((f) => [f, t.read(f)] as const));
  const changed = changedFilesBetween(read(opts.base, base.files), read(opts.head, head.files));
  const { findings, unverifiable, suppressed } = diffFindings({ experiments, base, head, changedFiles: changed, config });
  const warnings = [...snap.warnings, ...configWarnings, ...coverageWarnings(experiments, base, head)];
  const incompleteReasons = snap.incomplete ?? [];
  const status = findings.length ? "drift" : incompleteReasons.length ? "incomplete" : "clean";
  return { status, findings, unverifiable, experiments, warnings, incompleteReasons, suppressed, checkedAt, apiError: false };
}

/**
 * Fail-open guard: a running experiment whose flag or metric event appears in no scanned file means
 * ExpDrift is probably not looking at the code that feeds it (include/exclude too narrow, or a wrapper
 * that needs an alias). Say so instead of reporting a quiet "clean".
 */
export function coverageWarnings(experiments: RunningExperiment[], base: ScanResult, head: ScanResult): string[] {
  const out: string[] = [];
  // A name seen in base or head is covered (if the PR removed it, ED001/ED003 report that instead).
  const calls = [...base.calls, ...head.calls];
  const names = new Set(calls.filter((c) => !c.dynamic && c.name).map((c) => c.name!));
  const flags = new Set(calls.filter((c) => c.kind === "compare" && c.flag).map((c) => c.flag!));
  const anyDynamic = calls.some((c) => c.dynamic);
  if (anyDynamic) return out; // a dynamic name could be any of them; those sites are listed as unverifiable
  for (const e of experiments) {
    if (!names.has(e.flag.name) && !flags.has(e.flag.name)) {
      out.push(`Running experiment "${e.name}": flag ${e.flag.name} appears in no scanned file (${head.files.length} scanned). Check include/exclude in .expdrift.yml or add a wrapper alias.`);
    }
    for (const m of e.metrics) {
      if (m.event && !names.has(m.event)) {
        out.push(`Running experiment "${e.name}": metric event ${m.event} appears in no scanned file. Check include/exclude in .expdrift.yml or add a wrapper alias.`);
      }
    }
  }
  return out;
}

export type FailOn = "error" | "warning" | "never";
export const FAIL_ON_VALUES: readonly FailOn[] = ["error", "warning", "never"];

export function parseFailOn(value: string | undefined | null): FailOn {
  const v = (value ?? "").trim() || "error";
  if (!(FAIL_ON_VALUES as readonly string[]).includes(v)) throw new Error(`fail-on must be one of error, warning, never (got "${v}")`);
  return v as FailOn;
}

/** 0 pass, 1 findings at or above failOn, 3 strict mode and the result is incomplete or unavailable. */
export function exitCodeFor(report: Report, failOn: FailOn, strict = false): number {
  if (failOn !== "never") {
    const hit = report.findings.some((f) => f.severity === "error" || (failOn === "warning" && f.severity === "warning"));
    if (hit) return 1;
  }
  if (strict && (report.status === "incomplete" || report.status === "unavailable" || report.incompleteReasons.length)) return 3;
  return 0;
}
