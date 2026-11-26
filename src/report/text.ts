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
