import type { Finding, Suggestion } from "../types.ts";

/** A code fence longer than any run of backticks in the content, so PR text can't close it early. */
export function fence(content: string, info = ""): [string, string] {
  const longest = Math.max(0, ...(content.match(/`+/g) ?? []).map((r) => r.length));
  const f = "`".repeat(Math.max(3, longest + 1));
  return [f + info, f];
}

export function suggestionBlock(s: Suggestion): string {
  const [open, close] = fence(s.replacement, "suggestion");
  return [open, s.replacement, close].join("\n");
}

export function unifiedDiff(s: Suggestion): string {
  const body = [`--- a/${s.file}`, `+++ b/${s.file}`, `@@ -${s.line} +${s.line} @@`, `-${s.original}`, `+${s.replacement}`].join("\n");
  const [open, close] = fence(body, "diff");
  return [open, body, close].join("\n");
}

export type SkipReason = "line-changed" | "missing-file" | "conflict" | "likely";

export interface SkippedSuggestion extends Suggestion {
  reason: SkipReason;
  /** Human-readable explanation, including what to do next. */
  detail: string;
}

/**
 * Applies suggestions to file contents (used by `/expdrift apply` and `expdrift fix`). A suggestion
 * is applied only if its line still matches exactly. "likely" findings are never applied, and two
 * different replacements for the same line are a conflict: neither is applied and both are reported.
 */
export function applySuggestions(files: Map<string, string>, findings: Finding[]): { files: Map<string, string>; applied: Suggestion[]; skipped: SkippedSuggestion[] } {
  const out = new Map(files);
  const applied: Suggestion[] = [];
  const skipped: SkippedSuggestion[] = [];
  const byLine = new Map<string, Finding[]>();
  for (const f of findings) {
    if (!f.suggestion) continue;
    if (!isAuto(f)) {
      skipped.push({
        ...f.suggestion,
        reason: "likely",
        detail: f.suggestion.manual
          ? `${f.rule} offers this edit for review only, so it is never applied automatically. Review it and edit by hand.`
          : `${f.rule} is a likely match, not a certain one, so it is never applied automatically. Review it and edit by hand.`,
      });
      continue;
    }
    const k = `${f.suggestion.file}:${f.suggestion.line}`;
    byLine.set(k, [...(byLine.get(k) ?? []), f]);
  }
  for (const [where, group] of byLine) {
    const s = group[0]!.suggestion!;
    const replacements = new Set(group.map((g) => g.suggestion!.replacement));
    if (replacements.size > 1 || group.some((g) => g.suggestion!.original !== s.original)) {
      for (const g of group) {
        skipped.push({ ...g.suggestion!, reason: "conflict", detail: `${group.map((x) => x.rule).join(" and ")} suggest different edits to ${where}. Neither was applied; fix the line by hand.` });
      }
      continue;
    }
    const text = out.get(s.file);
    if (text === undefined) {
      skipped.push({ ...s, reason: "missing-file", detail: `${s.file} could not be read, so nothing was applied. Re-run \`expdrift check\`.` });
      continue;
    }
    const eol = text.includes("\r\n") ? "\r\n" : "\n";
    const lines = text.split(/\r?\n/);
    if (lines[s.line - 1] !== s.original) {
      skipped.push({ ...s, reason: "line-changed", detail: `${where} changed since the check ran, so this fix was not applied. Re-run \`expdrift check\` (or push again so ExpDrift re-checks) and apply the new suggestion.` });
      continue;
    }
    lines[s.line - 1] = s.replacement;
    out.set(s.file, lines.join(eol));
    applied.push(s);
  }
  return { files: out, applied, skipped };
}

/** A suggestion that may be applied automatically: a certain finding whose suggestion is not marked manual-only. */
export function isAuto(f: Finding): boolean {
  return !!f.suggestion && f.confidence !== "likely" && !f.suggestion.manual;
}

/** The single changed segment between two strings (common prefix and suffix removed). */
function changedSegment(a: string, b: string): { start: number; endA: number; insert: string } {
  let start = 0;
  while (start < a.length && start < b.length && a[start] === b[start]) start++;
  let endA = a.length;
  let endB = b.length;
  while (endA > start && endB > start && a[endA - 1] === b[endB - 1]) {
    endA--;
    endB--;
  }
  return { start, endA, insert: b.slice(start, endB) };
}

/**
 * Several findings can suggest edits to the same line (a renamed event that also swapped the
 * identifier). GitHub takes one suggestion per line, so non-overlapping edits are merged into one.
 * Overlapping edits are a conflict: the suggestions are removed from every finding involved and
 * the conflict is stated in each message, so nothing is silently dropped.
 *
 * Automatic (certain) and manual-only (likely, or `suggestion.manual`) edits are merged in separate
 * groups, so a likely edit can never ride along inside a patch that `/expdrift apply` applies.
 */
export function mergeSuggestions(findings: Finding[]): Finding[] {
  const groups = new Map<string, Finding[]>();
  for (const f of findings) {
    if (!f.suggestion) continue;
    const k = `${f.suggestion.file}:${f.suggestion.line}${isAuto(f) ? "" : " (manual)"}`;
    groups.set(k, [...(groups.get(k) ?? []), f]);
  }
  for (const [where, fs] of groups) {
    if (fs.length < 2) continue;
    if (new Set(fs.map((f) => f.suggestion!.replacement)).size === 1) continue;
    const original = fs[0]!.suggestion!.original;
    let ok = !fs.some((f) => f.suggestion!.original !== original);
    const edits = ok ? fs.map((f) => changedSegment(original, f.suggestion!.replacement)).sort((x, y) => y.start - x.start) : [];
    for (let i = 1; i < edits.length; i++) if (edits[i]!.endA > edits[i - 1]!.start) ok = false;
    if (!ok) {
      const rules = [...new Set(fs.map((f) => f.rule))].join(" and ");
      for (const f of fs) {
        f.suggestion = undefined;
        f.message += ` Conflicting fixes: ${rules} suggest overlapping edits to \`${where.replace(" (manual)", "")}\`, so no fix is offered; edit the line by hand.`;
      }
      continue;
    }
    let merged = original;
    for (const e of edits) merged = merged.slice(0, e.start) + e.insert + merged.slice(e.endA);
    for (const f of fs) f.suggestion = { ...f.suggestion!, replacement: merged };
  }
  return findings;
}
