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
 * Reports only drift this PR introduces. Base and head findings are compared as a multiset per
 * (stable key, file): if base already had one bad call and head has two identical ones, the extra
 * one is reported. Live Flagsmith config findings (ED008, reserved metric names) always show.
 * `ignore:` entries (from the BASE config) hide findings, and the count is always reported.
 */
export function diffFindings(input: DiffInput): { findings: Finding[]; unverifiable: CallSite[]; suppressed: { count: number; rules: string[] } } {
  const { experiments, base, head, changedFiles, config } = input;
  const headFindings = dedupe(runRules({ experiments, prev: base, cur: head, changedFiles }));
  const baseFindings = dedupe(runRules({ experiments, prev: base, cur: base, changedFiles }));
  const bucket = (f: Finding) => `${f.key}|${f.file ?? ""}`;
  const baseByBucket = new Map<string, Finding[]>();
  for (const f of baseFindings) baseByBucket.set(bucket(f), [...(baseByBucket.get(bucket(f)) ?? []), f]);
  const headByBucket = new Map<string, Finding[]>();
  for (const f of headFindings) headByBucket.set(bucket(f), [...(headByBucket.get(bucket(f)) ?? []), f]);

  const introduced: Finding[] = [];
  for (const [k, hs] of headByBucket) {
    if (CONFIG_RULE_KEYS(hs[0]!)) {
      introduced.push(...hs);
      continue;
    }
    const legacy = baseByBucket.get(k) ?? [];
    const extra = hs.length - legacy.length;
    if (extra <= 0) continue;
    // Prefer the occurrences whose line text is not in base (the new ones); fall back to the last ones.
    const legacyLines = legacy.map((f) => f.lineText ?? "");
    const fresh = hs.filter((f) => {
      const i = legacyLines.indexOf(f.lineText ?? "");
      if (i === -1) return true;
      legacyLines.splice(i, 1);
      return false;
    });
    introduced.push(...(fresh.length >= extra ? fresh.slice(0, extra) : hs.slice(hs.length - extra)));
  }

  const suppressedRules: string[] = [];
  const findings = mergeSuggestions(introduced)
    .filter((f) => {
      if (!isIgnored(f, config)) return true;
      suppressedRules.push(f.rule);
      return false;
    })
    .sort((a, b) => (a.severity === b.severity ? a.rule.localeCompare(b.rule) || (a.file ?? "").localeCompare(b.file ?? "") || (a.line ?? 0) - (b.line ?? 0) : a.severity === "error" ? -1 : 1));

  const baseDynamic = new Map<string, number>();
  for (const c of base.calls.filter((c) => c.dynamic)) baseDynamic.set(`${c.file}|${c.method}|${c.nameExpr}`, (baseDynamic.get(`${c.file}|${c.method}|${c.nameExpr}`) ?? 0) + 1);
  const unverifiable = head.calls.filter((c) => {
    if (!c.dynamic || (c.kind !== "track" && c.kind !== "exposure")) return false;
    const k = `${c.file}|${c.method}|${c.nameExpr}`;
    const n = baseDynamic.get(k) ?? 0;
    if (n > 0) {
      baseDynamic.set(k, n - 1);
      return false;
    }
    return true;
  });
  return { findings, unverifiable, suppressed: { count: suppressedRules.length, rules: [...new Set(suppressedRules)].sort() } };
}

function dedupe(fs: Finding[]): Finding[] {
  const seen = new Set<string>();
  return fs.filter((f) => {
    const k = `${f.key}|${f.file ?? ""}|${f.line}`;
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
