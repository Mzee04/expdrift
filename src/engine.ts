import { changedFilesBetween, diffFindings } from "./diff.ts";
import type { ExperimentSource } from "./flagsmith/source.ts";
import { loadConfig, scanTree } from "./scan/index.ts";
import type { FileTree } from "./tree.ts";
import type { Report } from "./types.ts";

export interface AnalyzeOptions {
  source: ExperimentSource;
  base: FileTree;
  head: FileTree;
  failOnApiError?: boolean;
}

export async function analyze(opts: AnalyzeOptions): Promise<Report> {
  const config = loadConfig(opts.head);
  const checkedAt = new Date().toISOString();
  let experiments;
  let warnings: string[] = [];
  try {
    const snap = await opts.source.listRunningExperiments();
    experiments = snap.experiments;
    warnings = snap.warnings;
  } catch (err) {
    if (opts.failOnApiError) throw err;
    return {
      findings: [],
      unverifiable: [],
      experiments: [],
      warnings: [`Could not read experiments from Flagsmith (${(err as Error).message}). The check passes with this warning so an outage never blocks merges.`],
      checkedAt,
      apiError: true,
    };
  }
  const base = scanTree(opts.base, config);
  const head = scanTree(opts.head, config);
  const read = (t: FileTree, files: string[]) => new Map(files.map((f) => [f, t.read(f)] as const));
  const changed = changedFilesBetween(read(opts.base, base.files), read(opts.head, head.files));
  const { findings, unverifiable } = diffFindings({ experiments, base, head, changedFiles: changed, config });
  return { findings, unverifiable, experiments, warnings, checkedAt, apiError: false };
}

export function exitCodeFor(report: Report, failOn: "error" | "warning" | "never"): number {
  if (failOn === "never") return 0;
  const hit = report.findings.some((f) => f.severity === "error" || (failOn === "warning" && f.severity === "warning"));
  return hit ? 1 : 0;
}
