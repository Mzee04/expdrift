import type { Report } from "../types.ts";

function suppressedLine(r: Report): string {
  const n = r.suppressed.count;
  return `${n} ${n === 1 ? "finding" : "findings"} suppressed by config${n ? ` (${r.suppressed.rules.join(", ")})` : ""}`;
}

export function renderText(r: Report): string {
  const out: string[] = [];
  for (const w of r.warnings) out.push(`warning: ${w}`);
  for (const w of r.incompleteReasons) out.push(`incomplete: ${w}`);
  if (r.status === "unavailable") out.push("ExpDrift: Flagsmith unreachable; nothing was verified (passed with a warning)");
  else if (r.status === "incomplete") out.push(`ExpDrift: INCOMPLETE: no drift found, but not everything could be checked (${r.experiments.length} running ${r.experiments.length === 1 ? "experiment" : "experiments"})`);
  else if (!r.findings.length) out.push(`ExpDrift: no experiment drift (${r.experiments.length} running ${r.experiments.length === 1 ? "experiment" : "experiments"} checked)`);
  for (const f of r.findings) {
    const where = f.file ? `${f.file}${f.line ? `:${f.line}` : ""}` : "flagsmith-config";
    out.push(`${where}  ${f.severity}${f.confidence === "likely" ? " (likely)" : ""}  ${f.rule}  ${f.message}`);
    if (f.suggestion) out.push(`    ${f.confidence === "likely" || f.suggestion.manual ? "suggestion (review by hand, never auto-applied)" : "fix"}: ${f.suggestion.replacement.trim()}`);
  }
  for (const c of r.unverifiable) out.push(`${c.file}:${c.line}  unverifiable  ${c.method}(${c.nameExpr ?? "?"})`);
  const errors = r.findings.filter((f) => f.severity === "error").length;
  out.push(`${errors} errors, ${r.findings.length - errors} warnings, ${suppressedLine(r)}`);
  return out.join("\n");
}

/** One short line per finding, for coding agents and CI logs where every token counts. */
export function renderBrief(r: Report): string {
  const out: string[] = [];
  if (r.status === "unavailable") out.push("WARN flagsmith-unreachable unverified");
  if (r.status === "incomplete" || r.incompleteReasons.length) out.push(`WARN incomplete ${r.incompleteReasons.length} reason(s)`);
  for (const f of r.findings) {
    const where = f.file ? `${f.file}${f.line ? `:${f.line}` : ""}` : "flagsmith-config";
    const tail = f.suggestion && f.confidence !== "likely" && !f.suggestion.manual ? `fix: ${f.suggestion.replacement.trim()}` : `manual: ${f.message.split(". ")[0]}`;
    out.push(`${f.rule} ${f.severity === "error" ? "E" : "W"} ${where} | ${tail}`);
  }
  for (const c of r.unverifiable) out.push(`UNVERIFIABLE ${c.file}:${c.line} ${c.method}(${c.nameExpr ?? "?"})`);
  const errors = r.findings.filter((f) => f.severity === "error").length;
  out.push(`${errors}E ${r.findings.length - errors}W ${r.experiments.length}exp${r.suppressed.count ? ` ${r.suppressed.count}suppressed` : ""}`);
  return out.join("\n");
}
