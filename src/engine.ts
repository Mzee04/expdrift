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
  const configWarnings: string[] = [...config.warnings];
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
        limitReached: true,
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
  const warnings = [...snap.warnings, ...configWarnings, ...scanLimitWarnings(base, "base"), ...scanLimitWarnings(head, "head")];
  const incompleteReasons = [...(snap.incomplete ?? []), ...coverageGaps(experiments, base, head), ...unreadableReasons(head)];
  const limitReached = !!snap.limitReached;
  const status = findings.length ? "drift" : incompleteReasons.length || limitReached ? "incomplete" : "clean";
  return { status, findings, unverifiable, experiments, warnings, incompleteReasons, suppressed, checkedAt, apiError: false, ...(limitReached ? { limitReached } : {}) };
}

/**
 * Fail-open guard, judged per running experiment: a flag or metric event that appears in no scanned
 * file means ExpDrift is probably not looking at the code that feeds it (include/exclude too narrow,
 * a wrapper that needs an alias, or the experiment lives in another repo). Each gap makes the result
 * incomplete, so strict mode never reports it as clean. Calls with names ExpDrift could not resolve
 * are mentioned (they might be the missing name) but no longer hide the gap.
 */
export function coverageGaps(experiments: RunningExperiment[], base: ScanResult, head: ScanResult): string[] {
  const out: string[] = [];
  // A name seen in base or head is covered (if the PR removed it, ED001/ED003 report that instead).
  const calls = [...base.calls, ...head.calls];
  const names = new Set(calls.filter((c) => !c.dynamic && c.name).map((c) => c.name!));
  const flags = new Set(calls.filter((c) => c.kind === "compare" && c.flag).map((c) => c.flag!));
  const dynamicIn = (kind: "exposure" | "track") => head.calls.filter((c) => c.dynamic && c.kind === kind).length;
  const maybe = (n: number, what: string) => (n ? ` ${n} ${what} ${n === 1 ? "call uses a name" : "calls use names"} ExpDrift could not resolve (listed as unverifiable); check whether one of them sends it.` : "");
  for (const e of experiments) {
    if (!names.has(e.flag.name) && !flags.has(e.flag.name)) {
      out.push(
        `Running experiment "${e.name}": flag ${e.flag.name} appears in no scanned file (${head.files.length} scanned), so it was not checked. Check include/exclude in .expdrift.yml or add a wrapper alias.` +
          maybe(dynamicIn("exposure"), "exposure"),
      );
    }
    for (const m of e.metrics) {
      if (m.event && !names.has(m.event)) {
        out.push(`Running experiment "${e.name}": metric event ${m.event} appears in no scanned file, so it was not checked. Check include/exclude in .expdrift.yml or add a wrapper alias.` + maybe(dynamicIn("track"), "trackEvent"));
      }
    }
  }
  return out;
}

/** Source files of the PR head that were listed but could not be read: the scan did not see them. */
function unreadableReasons(head: ScanResult): string[] {
  const u = head.unreadable ?? [];
  if (!u.length) return [];
  if (u.length === 1) return [`${u[0]} could not be read, so it was not scanned.`];
  return [`${u.length} source files could not be read, so they were not scanned: ${u.slice(0, 10).join(", ")}${u.length > 10 ? `, and ${u.length - 10} more` : ""}.`];
}

/** Files left out of the scan for safety (symlinks pointing outside the repo) or unreadable in base. */
function scanLimitWarnings(scan: ScanResult, side: "base" | "head"): string[] {
  const out: string[] = [];
  const skipped = scan.skipped ?? [];
  if (skipped.length) out.push(`Skipped ${skipped.length} symlinked source ${skipped.length === 1 ? "file" : "files"} in the ${side} tree that ${skipped.length === 1 ? "points" : "point"} outside the repo: ${skipped.slice(0, 10).join(", ")}${skipped.length > 10 ? ", ..." : ""}.`);
  if (side === "base" && scan.unreadable?.length) out.push(`${scan.unreadable.length} base-branch source ${scan.unreadable.length === 1 ? "file" : "files"} could not be read: ${scan.unreadable.slice(0, 10).join(", ")}.`);
  return out;
}

export type FailOn = "error" | "warning" | "never";
export const FAIL_ON_VALUES: readonly FailOn[] = ["error", "warning", "never"];

export function parseFailOn(value: string | undefined | null): FailOn {
  const v = (value ?? "").trim() || "error";
  if (!(FAIL_ON_VALUES as readonly string[]).includes(v)) throw new Error(`fail-on must be one of error, warning, never (got "${v}")`);
  return v as FailOn;
}

/**
 * 0 pass, 1 findings at or above failOn, 3 the request cap was hit (always), or strict mode and the
 * result is incomplete or unavailable.
 */
export function exitCodeFor(report: Report, failOn: FailOn, strict = false): number {
  if (failOn !== "never") {
    const hit = report.findings.some((f) => f.severity === "error" || (failOn === "warning" && f.severity === "warning"));
    if (hit) return 1;
  }
  if (report.limitReached) return 3;
  if (strict && (report.status === "incomplete" || report.status === "unavailable" || report.incompleteReasons.length)) return 3;
  return 0;
}
