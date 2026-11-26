import type { Report } from "../types.ts";

export function renderText(r: Report): string {
  const out: string[] = [];
  for (const w of r.warnings) out.push(`warning: ${w}`);
  if (!r.findings.length) out.push(`ExpDrift: no experiment drift (${r.experiments.length} running ${r.experiments.length === 1 ? "experiment" : "experiments"} checked)`);
  for (const f of r.findings) {
    const where = f.file ? `${f.file}${f.line ? `:${f.line}` : ""}` : "flagsmith-config";
    out.push(`${where}  ${f.severity}${f.confidence === "likely" ? " (likely)" : ""}  ${f.rule}  ${f.message}`);
    if (f.suggestion) out.push(`    fix: ${f.suggestion.replacement.trim()}`);
  }
  for (const c of r.unverifiable) out.push(`${c.file}:${c.line}  unverifiable  ${c.method}(${c.nameExpr ?? "?"})`);
  const errors = r.findings.filter((f) => f.severity === "error").length;
  out.push(`${errors} errors, ${r.findings.length - errors} warnings`);
  return out.join("\n");
}

/** One short line per finding, for coding agents and CI logs where every token counts. */
export function renderBrief(r: Report): string {
  const out: string[] = [];
  if (r.apiError) out.push("WARN flagsmith-unreachable check-passed");
  for (const f of r.findings) {
    const where = f.file ? `${f.file}${f.line ? `:${f.line}` : ""}` : "flagsmith-config";
    const tail = f.suggestion ? `fix: ${f.suggestion.replacement.trim()}` : `manual: ${f.message.split(". ")[0]}`;
    out.push(`${f.rule} ${f.severity === "error" ? "E" : "W"} ${where} | ${tail}`);
  }
  for (const c of r.unverifiable) out.push(`UNVERIFIABLE ${c.file}:${c.line} ${c.method}(${c.nameExpr ?? "?"})`);
  const errors = r.findings.filter((f) => f.severity === "error").length;
  out.push(`${errors}E ${r.findings.length - errors}W ${r.experiments.length}exp`);
  return out.join("\n");
}
