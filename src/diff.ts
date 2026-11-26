import { matchesAny, type ExpDriftConfig } from "./config.ts";
import { mergeSuggestions } from "./report/suggestions.ts";
import { CONFIG_RULE_KEYS, runRules } from "./rules/index.ts";
import type { CallSite, Finding, RunningExperiment, ScanResult } from "./types.ts";

export interface DiffInput {
  experiments: RunningExperiment[];
  base: ScanResult;
  head: ScanResult;
  changedFiles: Set<string>;
  config: ExpDriftConfig;
}

/**
 * Reports only drift this PR introduces: a finding present in both base and head (same stable key)
 * is legacy and suppressed. Live Flagsmith config findings (ED008, reserved metric names) always show.
 */
export function diffFindings(input: DiffInput): { findings: Finding[]; unverifiable: CallSite[] } {
  const { experiments, base, head, changedFiles, config } = input;
  const headFindings = runRules({ experiments, prev: base, cur: head, changedFiles });
  const baseKeys = new Set(runRules({ experiments, prev: base, cur: base, changedFiles }).map((f) => f.key));
  const findings = mergeSuggestions(dedupe(headFindings))
    .filter((f) => CONFIG_RULE_KEYS(f) || !baseKeys.has(f.key))
    .filter((f) => !isIgnored(f, config))
    .sort((a, b) => (a.severity === b.severity ? a.rule.localeCompare(b.rule) : a.severity === "error" ? -1 : 1));

  const baseDynamic = new Set(base.calls.filter((c) => c.dynamic).map((c) => `${c.file}|${c.method}|${c.nameExpr}`));
  const unverifiable = head.calls.filter((c) => c.dynamic && (c.kind === "track" || c.kind === "exposure") && !baseDynamic.has(`${c.file}|${c.method}|${c.nameExpr}`));
  return { findings, unverifiable };
}

function dedupe(fs: Finding[]): Finding[] {
  const seen = new Set<string>();
  return fs.filter((f) => {
    const k = `${f.key}|${f.line}`;
    if (seen.has(k)) return false;
    seen.add(k);
    return true;
  });
}

function isIgnored(f: Finding, cfg: ExpDriftConfig): boolean {
  return cfg.ignore.some(
    (ig) =>
      ig.rule === f.rule &&
      (!ig.file || (f.file !== null && matchesAny(f.file, [ig.file]))) &&
      (!ig.experiment || ig.experiment === f.experiment?.name || ig.experiment === f.experiment?.flag),
  );
}

export function changedFilesBetween(base: Map<string, string | null>, head: Map<string, string | null>): Set<string> {
  const out = new Set<string>();
  for (const [f, t] of head) if (base.get(f) !== t) out.add(f);
  for (const f of base.keys()) if (!head.has(f)) out.add(f);
  return out;
}
