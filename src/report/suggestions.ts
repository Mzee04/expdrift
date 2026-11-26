import type { Finding, Suggestion } from "../types.ts";

export function suggestionBlock(s: Suggestion): string {
  return ["```suggestion", s.replacement, "```"].join("\n");
}

export function unifiedDiff(s: Suggestion): string {
  return ["```diff", `--- a/${s.file}`, `+++ b/${s.file}`, `@@ -${s.line} +${s.line} @@`, `-${s.original}`, `+${s.replacement}`, "```"].join("\n");
}

/** Applies suggestions to file contents (used by `/expdrift apply` and `expdrift fix`). Lines must still match. */
export function applySuggestions(files: Map<string, string>, findings: Finding[]): { files: Map<string, string>; applied: Suggestion[]; skipped: Suggestion[] } {
  const out = new Map(files);
  const applied: Suggestion[] = [];
  const skipped: Suggestion[] = [];
  const seen = new Set<string>();
  for (const f of findings) {
    const s = f.suggestion;
    if (!s) continue;
    const k = `${s.file}:${s.line}`;
    if (seen.has(k)) continue;
    seen.add(k);
    const text = out.get(s.file);
    if (text === undefined) {
      skipped.push(s);
      continue;
    }
    const eol = text.includes("\r\n") ? "\r\n" : "\n";
    const lines = text.split(/\r?\n/);
    if (lines[s.line - 1] !== s.original) {
      skipped.push(s);
      continue;
    }
    lines[s.line - 1] = s.replacement;
    out.set(s.file, lines.join(eol));
    applied.push(s);
  }
  return { files: out, applied, skipped };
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
 * identifier). GitHub takes one suggestion per line, so merge non-overlapping edits into one.
 */
export function mergeSuggestions(findings: Finding[]): Finding[] {
  const groups = new Map<string, Finding[]>();
  for (const f of findings) {
    if (!f.suggestion) continue;
    const k = `${f.suggestion.file}:${f.suggestion.line}`;
    groups.set(k, [...(groups.get(k) ?? []), f]);
  }
  for (const fs of groups.values()) {
    if (fs.length < 2) continue;
    const original = fs[0]!.suggestion!.original;
    if (fs.some((f) => f.suggestion!.original !== original)) continue;
    const edits = fs.map((f) => changedSegment(original, f.suggestion!.replacement)).sort((x, y) => y.start - x.start);
    let ok = true;
    for (let i = 1; i < edits.length; i++) if (edits[i]!.endA > edits[i - 1]!.start) ok = false;
    if (!ok) continue;
    let merged = original;
    for (const e of edits) merged = merged.slice(0, e.start) + e.insert + merged.slice(e.endA);
    for (const f of fs) f.suggestion = { ...f.suggestion!, replacement: merged };
  }
  return findings;
}
