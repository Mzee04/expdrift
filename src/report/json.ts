import type { Report } from "../types.ts";

export function renderJson(r: Report): string {
  return JSON.stringify(
    {
      ok: !r.findings.some((f) => f.severity === "error"),
      status: r.status,
      checkedAt: r.checkedAt,
      apiError: r.apiError,
      limitReached: !!r.limitReached,
      incomplete: r.incompleteReasons,
      suppressed: r.suppressed,
      experiments: r.experiments.map((e) => ({ id: e.id, name: e.name, flag: e.flag.name, exposures: e.exposures ?? null })),
      findings: r.findings.map(({ key: _key, lineText: _lineText, ...f }) => f),
      unverifiable: r.unverifiable.map((c) => ({ file: c.file, line: c.line, method: c.method, expr: c.nameExpr })),
      warnings: r.warnings,
    },
    null,
    2,
  );
}
