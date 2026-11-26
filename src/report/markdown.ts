import { RULES } from "../rules/catalog.ts";
import type { Finding, Report } from "../types.ts";
import { suggestionBlock, unifiedDiff } from "./suggestions.ts";

export const MARKER = "<!-- expdrift -->";

export interface MarkdownOptions {
  /** Lines (file:line) already posted as inline review suggestions; those get no unified diff here. */
  inlineSuggestions?: Set<string>;
}

function headline(r: Report): string {
  const blocking = r.findings.filter((f) => f.severity === "error").length;
  const warnings = r.findings.length - blocking;
  if (r.apiError) return "ExpDrift: could not reach Flagsmith (check passed with a warning)";
  if (!r.findings.length) return "ExpDrift: no experiment drift";
  const parts = [];
  if (blocking) parts.push(`${blocking} ${blocking === 1 ? "problem" : "problems"} would break running experiments`);
  if (warnings) parts.push(`${warnings} ${warnings === 1 ? "warning" : "warnings"}`);
  return `ExpDrift: ${parts.join(", ")}`;
}

function esc(s: string): string {
  return s.replace(/\|/g, "\\|").replace(/\n/g, " ");
}

function loc(f: Finding): string {
  if (!f.file) return "Flagsmith config";
  return f.line ? `\`${f.file}:${f.line}\`` : `\`${f.file}\``;
}

export function renderMarkdown(r: Report, opts: MarkdownOptions = {}): string {
  const out: string[] = [MARKER, `## ${headline(r)}`, ""];
  for (const w of r.warnings) out.push(`> **Warning:** ${w}`, "");

  const byExp = new Map<string, Finding[]>();
  for (const f of r.findings) {
    const k = f.experiment ? String(f.experiment.id) : "none";
    byExp.set(k, [...(byExp.get(k) ?? []), f]);
  }
  for (const [k, fs] of byExp) {
    const e = r.experiments.find((x) => String(x.id) === k);
    if (e) {
      const name = e.dashboardUrl ? `[${e.name}](${e.dashboardUrl})` : e.name;
      const meta = [`flag \`${e.flag.name}\``, `status ${e.status}`];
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
    const fixes = fs.filter((f) => f.suggestion && !opts.inlineSuggestions?.has(`${f.suggestion.file}:${f.suggestion.line}`));
    const byLine = new Map<string, Finding[]>();
    for (const f of fixes) {
      const k = `${f.suggestion!.file}:${f.suggestion!.line}`;
      byLine.set(k, [...(byLine.get(k) ?? []), f]);
    }
    for (const [where, group] of byLine) {
      const rules = [...new Set(group.map((g) => g.rule))].join(" + ");
      out.push(`<details><summary>Suggested fix for ${rules} at ${where}</summary>`, "", unifiedDiff(group[0]!.suggestion!), "", "</details>", "");
    }
  }
  if (r.unverifiable.length) {
    out.push("### Unverifiable call sites", "These calls use names ExpDrift could not resolve statically. Check them by hand.", "");
    for (const c of r.unverifiable) out.push(`- \`${c.file}:${c.line}\` \`${c.method}(${c.nameExpr ?? "?"})\``);
    out.push("");
  }
  out.push("---");
  out.push("ExpDrift changed nothing. Commit a suggestion yourself, or a maintainer can reply `/expdrift apply` to open a separate fix PR.");
  out.push(`Read-only Flagsmith access. Checked ${r.experiments.length} running ${r.experiments.length === 1 ? "experiment" : "experiments"} at ${r.checkedAt.replace("T", " ").replace(/\.\d+Z$/, " UTC")}.`);
  return out.join("\n");
}

export function inlineCommentBody(f: Finding): string {
  return [`**ExpDrift ${f.rule}: ${RULES[f.rule].title}**`, "", f.message, "", `> ${f.why}`, "", suggestionBlock(f.suggestion!)].join("\n");
}
