import { RULES } from "../rules/catalog.ts";
import type { Finding, Report } from "../types.ts";
import { isAuto, suggestionBlock, unifiedDiff } from "./suggestions.ts";

export const MARKER = "<!-- expdrift -->";

/** Identifies one posted inline suggestion: the line and the exact replacement. */
export function inlineKey(s: { file: string; line: number; replacement: string }): string {
  return `${s.file}:${s.line}\n${s.replacement}`;
}

export interface MarkdownOptions {
  /** Suggestions already posted inline (keys from inlineKey); those get no unified diff here. */
  inlineSuggestions?: Set<string>;
}

function headline(r: Report): string {
  const blocking = r.findings.filter((f) => f.severity === "error").length;
  const warnings = r.findings.length - blocking;
  if (r.status === "unavailable") return "ExpDrift: could not reach Flagsmith (unverified; passed with a warning)";
  if (r.status === "incomplete") return "ExpDrift: incomplete check (no drift found, but not everything could be checked; reasons above)";
  if (!r.findings.length) return "ExpDrift: no experiment drift";
  const parts = [];
  if (blocking) parts.push(`${blocking} ${blocking === 1 ? "problem" : "problems"} would break running experiments`);
  if (warnings) parts.push(`${warnings} ${warnings === 1 ? "warning" : "warnings"}`);
  return `ExpDrift: ${parts.join(", ")}`;
}

/**
 * Escapes text for a Markdown table cell. Code spans (`...`) are kept as code, with only `|`
 * escaped; everything else is treated as untrusted prose: HTML, links/images, emphasis and
 * @mentions are neutralised. PR-derived values are always wrapped in code spans by the rules
 * (with backticks inside them replaced), so the only backticks here are ExpDrift's own.
 */
export function esc(s: string): string {
  return s
    .replace(/\r?\n/g, " ")
    .split("`")
    .map((seg, i) => (i % 2 === 1 ? seg.replace(/\|/g, "\\|") : prose(seg)))
    .join("`");
}

/** Neutralises Markdown/HTML in prose: `<`/`>`/`&`, `[ ] ( ) ! * _ ~ |`, and @mentions (zero-width joiner after @). */
export function prose(s: string): string {
  return s
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/([\\[\]()!*_~|#])/g, "\\$1")
    .replace(/@/g, "@\u200d");
}

/** Inline code span for any untrusted string. */
function inlineCode(s: string): string {
  return "`" + s.replace(/`/g, "ˋ").replace(/[\r\n]+/g, " ").replace(/\|/g, "\\|") + "`";
}

function loc(f: Finding): string {
  if (!f.file) return "Flagsmith config";
  return inlineCode(f.line ? `${f.file}:${f.line}` : f.file);
}

export function renderMarkdown(r: Report, opts: MarkdownOptions = {}): string {
  const out: string[] = [MARKER, `## ${headline(r)}`, ""];
  for (const w of r.warnings) out.push(`> **Warning:** ${prose(w)}`, "");
  for (const w of r.incompleteReasons) out.push(`> **Incomplete:** ${prose(w)}`, "");

  const byExp = new Map<string, Finding[]>();
  for (const f of r.findings) {
    const k = f.experiment ? String(f.experiment.id) : "none";
    byExp.set(k, [...(byExp.get(k) ?? []), f]);
  }
  for (const [k, fs] of byExp) {
    const e = r.experiments.find((x) => String(x.id) === k);
    if (e) {
      const safeUrl = e.dashboardUrl && /^https?:\/\/[^\s()<>]+$/.test(e.dashboardUrl) ? e.dashboardUrl : null;
      const name = safeUrl ? `[${prose(e.name)}](${safeUrl})` : prose(e.name);
      const meta = [`flag ${inlineCode(e.flag.name)}`, `status ${prose(e.status)}`];
      if (typeof e.exposures === "number") meta.push(`${e.exposures} exposures so far`);
      out.push(`### Experiment: ${name}`, meta.join(" · "), "");
    } else out.push("### Other", "");
    out.push("| Rule | Where | What changed | Why it matters |", "| --- | --- | --- | --- |");
    for (const f of fs) {
      const sev = f.severity === "error" ? "error" : "warning";
      const conf = f.confidence === "likely" ? ", likely" : "";
      out.push(`| ${f.rule} ${RULES[f.rule].title} (${sev}${conf}) | ${loc(f)} | ${esc(f.message)} | ${esc(f.why)} |`);
    }
    out.push("");
    const fixes = fs.filter((f) => f.suggestion && !opts.inlineSuggestions?.has(inlineKey(f.suggestion)));
    const byLine = new Map<string, Finding[]>();
    for (const f of fixes) {
      const k = `${f.suggestion!.file}:${f.suggestion!.line}${isAuto(f) ? "" : "|manual"}`;
      byLine.set(k, [...(byLine.get(k) ?? []), f]);
    }
    for (const [key, group] of byLine) {
      const rules = [...new Set(group.map((g) => g.rule))].join(" + ");
      const where = key.replace(/\|manual$/, "");
      const label = isAuto(group[0]!) ? "Suggested fix" : "Possible fix, review by hand (never auto-applied)";
      out.push(`<details><summary>${label} for ${rules} at ${prose(where)}</summary>`, "", unifiedDiff(group[0]!.suggestion!), "", "</details>", "");
    }
  }
  if (r.unverifiable.length) {
    out.push("### Unverifiable call sites", "These calls use names ExpDrift could not resolve statically. Check them by hand.", "");
    for (const c of r.unverifiable) out.push(`- ${inlineCode(`${c.file}:${c.line}`)} ${inlineCode(`${c.method}(${c.nameExpr ?? "?"})`)}`);
    out.push("");
  }
  out.push("---");
  const n = r.suppressed.count;
  out.push(`${n} ${n === 1 ? "finding" : "findings"} suppressed by config (\`ignore:\` in the base branch's .expdrift.yml${n ? `: ${r.suppressed.rules.join(", ")}` : ""}).`);
  out.push("ExpDrift changed nothing. Commit a suggestion yourself, or a maintainer can reply `/expdrift apply` to open a separate fix PR.");
  out.push(`Read-only Flagsmith access. Checked ${r.experiments.length} running ${r.experiments.length === 1 ? "experiment" : "experiments"} at ${r.checkedAt.replace("T", " ").replace(/\.\d+Z$/, " UTC")}.`);
  return out.join("\n");
}

export function inlineCommentBody(f: Finding): string {
  return [`**ExpDrift ${f.rule}: ${RULES[f.rule].title}**`, "", esc(f.message), "", `> ${esc(f.why)}`, "", suggestionBlock(f.suggestion!)].join("\n");
}

/** Summary for a PR ExpDrift could not check (fork PRs have no secrets): neutral, never "no drift". */
export function renderSkipped(reason: string): string {
  return [MARKER, "## ExpDrift: skipped (unverified)", "", prose(reason), "", "This is not a pass: no running experiment was checked against this PR."].join("\n");
}
