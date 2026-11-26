import type { CallSite, Finding, RunningExperiment, RuleId, ScanResult, Suggestion } from "../types.ts";
import { RULES } from "./catalog.ts";
import { closest, isNearMatch, normIdentity } from "./util.ts";

export interface RuleContext {
  experiments: RunningExperiment[];
  /** Code before the PR. */
  prev: ScanResult;
  /** Code being judged (head for the real run, base again for the legacy run). */
  cur: ScanResult;
  changedFiles: Set<string>;
}

/** Rules whose findings come from live Flagsmith config, not from the PR, so the base/head diff never hides them. */
export const CONFIG_RULE_KEYS = (f: Finding) => f.key.startsWith("ED008|") || f.key.startsWith("ED009|metric|");

function expRef(e: RunningExperiment) {
  return { id: e.id, name: e.name, flag: e.flag.name };
}

function finding(rule: RuleId, partial: Omit<Finding, "rule" | "severity" | "why" | "confidence"> & Partial<Pick<Finding, "severity" | "confidence">>): Finding {
  return {
    rule,
    severity: partial.severity ?? RULES[rule].severity,
    confidence: partial.confidence ?? "certain",
    why: RULES[rule].why,
    ...partial,
  };
}

export function replaceLiteral(site: CallSite, value: string): Suggestion | undefined {
  if (!site.literal) return undefined;
  const { startCol, endCol, quote } = site.literal;
  const q = quote === "`" ? "`" : quote;
  const original = site.lineText;
  const replacement = original.slice(0, startCol) + q + value + q + original.slice(endCol);
  if (replacement === original) return undefined;
  return { file: site.file, line: site.literal.line, original, replacement };
}

const tracks = (s: ScanResult) => s.calls.filter((c) => c.kind === "track" && !c.dynamic);
const exposures = (s: ScanResult) => s.calls.filter((c) => c.kind === "exposure" && !c.dynamic);

function allMetricEvents(experiments: RunningExperiment[]): Set<string> {
  return new Set(experiments.flatMap((e) => e.metrics.map((m) => m.event).filter((x): x is string => !!x)));
}

export function ed001(ctx: RuleContext): Finding[] {
  const out: Finding[] = [];
  const known = allMetricEvents(ctx.experiments);
  for (const e of ctx.experiments) {
    for (const m of e.metrics) {
      if (!m.event) continue;
      const before = tracks(ctx.prev).filter((c) => c.name === m.event);
      const after = tracks(ctx.cur).filter((c) => c.name === m.event);
      if (!before.length || after.length) continue;
      const near = tracks(ctx.cur).filter((c) => c.name && !known.has(c.name) && isNearMatch(c.name, m.event!));
      if (near.length) {
        for (const n of near) {
          out.push(
            finding("ED001", {
              experiment: expRef(e),
              file: n.file,
              line: n.line,
              message: `Event \`${m.event}\` was renamed to \`${n.name}\`. Metric "${m.name}" only counts \`${m.event}\`, so conversions for this experiment stop being recorded.`,
              suggestion: replaceLiteral(n, m.event),
              key: `ED001|${e.id}|${m.event}|${n.name}`,
            }),
          );
        }
      } else {
        const b = before[0]!;
        out.push(
          finding("ED001", {
            experiment: expRef(e),
            file: b.file,
            line: null,
            message: `Event \`${m.event}\` (metric "${m.name}") was sent in the base branch at ${b.file}:${b.line} and is no longer sent anywhere.`,
            key: `ED001|${e.id}|${m.event}`,
          }),
        );
      }
    }
  }
  return out;
}

export function ed002(ctx: RuleContext): Finding[] {
  const touchesTracking = ctx.cur.calls.some((c) => c.kind === "track" && ctx.changedFiles.has(c.file));
  if (!touchesTracking) return [];
  const out: Finding[] = [];
  const known = allMetricEvents(ctx.experiments);
  for (const e of ctx.experiments) {
    for (const m of e.metrics) {
      if (!m.event) continue;
      if (tracks(ctx.cur).some((c) => c.name === m.event)) continue;
      if (tracks(ctx.prev).some((c) => c.name === m.event)) continue; // ED001 covers removals
      const near = tracks(ctx.cur).filter((c) => c.name && !known.has(c.name) && isNearMatch(c.name, m.event!));
      if (near.length) {
        for (const n of near) {
          out.push(
            finding("ED002", {
              experiment: expRef(e),
              file: n.file,
              line: n.line,
              message: `Metric "${m.name}" expects \`${m.event}\`, which is sent nowhere. \`${n.name}\` looks like a typo of it.`,
              suggestion: replaceLiteral(n, m.event),
              key: `ED002|${e.id}|${m.event}|${n.name}`,
            }),
          );
        }
      } else {
        out.push(
          finding("ED002", {
            experiment: expRef(e),
            file: null,
            line: null,
            message: `Metric "${m.name}" expects \`${m.event}\`, which no call site sends.`,
            key: `ED002|${e.id}|${m.event}`,
          }),
        );
      }
    }
  }
  return out;
}

export function ed003(ctx: RuleContext): Finding[] {
  const out: Finding[] = [];
  for (const e of ctx.experiments) {
    const before = exposures(ctx.prev).filter((c) => c.name === e.flag.name);
    const after = exposures(ctx.cur).filter((c) => c.name === e.flag.name);
    if (!before.length || after.length) continue;
    const b = before[0]!;
    out.push(
      finding("ED003", {
        experiment: expRef(e),
        file: b.file,
        line: null,
        message: `Flag \`${e.flag.name}\` lost every exposure call (was ${b.method} at ${b.file}:${b.line}). The experiment stops collecting exposures.`,
        key: `ED003|${e.id}`,
      }),
    );
  }
  return out;
}

export function ed004(ctx: RuleContext): Finding[] {
  const out: Finding[] = [];
  const flags = ctx.experiments.map((e) => e.flag.name);
  for (const c of exposures(ctx.cur)) {
    if (!c.name || flags.includes(c.name)) continue;
    const e = ctx.experiments.find((x) => isNearMatch(c.name!, x.flag.name));
    if (!e) continue;
    out.push(
      finding("ED004", {
        experiment: expRef(e),
        file: c.file,
        line: c.line,
        message: `\`${c.method}('${c.name}')\` matches no running experiment. Did you mean \`${e.flag.name}\`?`,
        suggestion: replaceLiteral(c, e.flag.name),
        key: `ED004|${e.id}|${c.file}|${c.name}`,
      }),
    );
  }
  return out;
}

interface IdentityUse {
  site: CallSite;
  identity: string;
  resolved: boolean;
}

function identityOf(site: CallSite, scan: ScanResult): IdentityUse | null {
  if (site.identifier) return { site, identity: normIdentity(site.identifier), resolved: !!site.identifierResolved };
  if (site.sdk === "browser" || site.sdk === "react") {
    const ident = scan.calls.find((c) => c.kind === "identify" && c.file === site.file && c.identifier);
    if (ident) return { site, identity: normIdentity(ident.identifier!), resolved: !!ident.identifierResolved };
  }
  return null;
}

function identityPairs(e: RunningExperiment, scan: ScanResult, known: Set<string>) {
  const events = e.metrics.map((m) => m.event).filter((x): x is string => !!x);
  // A conversion is a call for the metric event, or a near-miss of it (a renamed event is still meant as this conversion).
  const isConversion = (name: string) => events.includes(name) || (!known.has(name) && events.some((ev) => isNearMatch(name, ev)));
  const expo = exposures(scan).filter((c) => c.name === e.flag.name).map((c) => identityOf(c, scan)).filter((x): x is IdentityUse => !!x);
  const conv = tracks(scan).filter((c) => c.name && isConversion(c.name)).map((c) => identityOf(c, scan)).filter((x): x is IdentityUse => !!x);
  return { expo, conv };
}

export function ed005(ctx: RuleContext): Finding[] {
  const out: Finding[] = [];
  for (const e of ctx.experiments) {
    const { expo, conv } = identityPairs(e, ctx.cur, allMetricEvents(ctx.experiments));
    if (!expo.length || !conv.length) continue;
    const expoIds = [...new Set(expo.map((x) => x.identity))];
    for (const c of conv) {
      if (expoIds.includes(c.identity)) continue;
      const x = expo[0]!;
      const certain = c.resolved && x.resolved;
      let suggestion: Suggestion | undefined;
      const raw = c.site.identifier ?? "";
      if (certain && raw && c.site.lineText.split(raw).length === 2 && expoIds.length === 1) {
        suggestion = { file: c.site.file, line: c.site.line, original: c.site.lineText, replacement: c.site.lineText.replace(raw, x.site.identifier ?? x.identity) };
      }
      out.push(
        finding("ED005", {
          severity: certain ? "error" : "warning",
          confidence: certain ? "certain" : "likely",
          experiment: expRef(e),
          file: c.site.file,
          line: c.site.line,
          message:
            `Conversion \`${c.site.name}\` is sent with identity \`${c.identity}\`, but exposures for \`${e.flag.name}\` use \`${expoIds.join("`, `")}\` (${x.site.file}:${x.site.line}). Flagsmith joins them per identity, so these conversions will not be attributed.` +
            (certain ? "" : " One side is a variable ExpDrift could not resolve, so this is likely rather than certain."),
          suggestion,
          key: `ED005|${e.id}|${c.site.file}|${c.site.name}|${c.identity}|${expoIds.join(",")}`,
        }),
      );
    }
  }
  return out;
}

export function ed006(ctx: RuleContext): Finding[] {
  const out: Finding[] = [];
  for (const e of ctx.experiments) {
    const events = new Set(e.metrics.map((m) => m.event).filter(Boolean));
    for (const c of tracks(ctx.cur)) {
      if (!c.name || !events.has(c.name)) continue;
      if ((c.sdk === "node" || c.sdk === "python" || c.sdk === "wrapper") && !c.hasIdentifier) {
        if (c.sdk === "wrapper") continue; // wrappers may inject identity; can't tell
        out.push(
          finding("ED006", {
            experiment: expRef(e),
            file: c.file,
            line: c.line,
            message: `Server-side \`${c.method}('${c.name}')\` has no \`identifier\`, so Flagsmith drops this conversion.`,
            key: `ED006|${e.id}|${c.file}|${c.name}|server`,
          }),
        );
      } else if ((c.sdk === "browser" || c.sdk === "react") && !c.identifiedBefore) {
        const identifyLater = ctx.cur.calls.some((i) => i.kind === "identify" && i.file === c.file && i.line > c.line);
        if (!identifyLater) continue;
        out.push(
          finding("ED006", {
            experiment: expRef(e),
            file: c.file,
            line: c.line,
            message: `\`${c.method}('${c.name}')\` runs before \`identify()\` in this module, so the event has no identity and is skipped.`,
            key: `ED006|${e.id}|${c.file}|${c.name}|browser`,
          }),
        );
      }
    }
  }
  return out;
}

export function ed007(ctx: RuleContext): Finding[] {
  const out: Finding[] = [];
  for (const c of ctx.cur.calls) {
    if (c.kind !== "compare" || !c.flag || c.name === null) continue;
    const e = ctx.experiments.find((x) => x.flag.name === c.flag);
    if (!e) continue;
    const valid = new Set<string>(["control"]);
    if (e.flag.controlValue !== null && e.flag.controlValue !== undefined) valid.add(String(e.flag.controlValue));
    for (const v of e.flag.variations) {
      if (v.key) valid.add(v.key);
      if (v.value !== null && v.value !== undefined) valid.add(String(v.value));
    }
    if (valid.has(c.name)) continue;
    const keys = c.property === "variant" ? ["control", ...e.flag.variations.map((v) => v.key).filter((k): k is string => !!k)] : [...valid];
    const best = closest(c.name, keys);
    out.push(
      finding("ED007", {
        experiment: expRef(e),
        file: c.file,
        line: c.line,
        message: `\`${c.property} === '${c.name}'\` matches no variation of \`${e.flag.name}\` (valid: ${[...valid].map((v) => `\`${v}\``).join(", ")}). This branch never runs.`,
        suggestion: best ? replaceLiteral(c, best) : undefined,
        key: `ED007|${e.id}|${c.file}|${c.name}`,
      }),
    );
  }
  return out;
}

export function ed008(ctx: RuleContext): Finding[] {
  const out: Finding[] = [];
  for (const e of ctx.experiments) {
    for (const v of e.flag.variations) {
      if (v.key && v.key.trim()) continue;
      out.push(
        finding("ED008", {
          experiment: expRef(e),
          file: null,
          line: null,
          message: `Variation id ${v.id} (value \`${String(v.value)}\`) of \`${e.flag.name}\` has no key, so it records no exposures. Fix it in the Flagsmith dashboard: pause or complete the experiment (variations are locked while it runs), give the variation a key, then start a new run. ExpDrift will not change Flagsmith.`,
          key: `ED008|${e.id}|${v.id}`,
        }),
      );
    }
  }
  return out;
}

export function ed009(ctx: RuleContext): Finding[] {
  const out: Finding[] = [];
  for (const e of ctx.experiments) {
    for (const m of e.metrics) {
      if (m.event?.startsWith("$")) {
        out.push(
          finding("ED009", {
            experiment: expRef(e),
            file: null,
            line: null,
            message: `Metric "${m.name}" uses the reserved event name \`${m.event}\`.`,
            key: `ED009|metric|${e.id}|${m.event}`,
          }),
        );
      }
    }
  }
  for (const c of tracks(ctx.cur)) {
    if (!c.name?.startsWith("$")) continue;
    out.push(
      finding("ED009", {
        experiment: null,
        file: c.file,
        line: c.line,
        message: `\`${c.method}('${c.name}')\` uses a reserved event name. The Node SDK throws on names that start with \`$\`.`,
        suggestion: replaceLiteral(c, c.name.replace(/^\$+/, "")),
        key: `ED009|code|${c.file}|${c.name}`,
      }),
    );
  }
  return out;
}

export const ALL_RULES = [ed001, ed002, ed003, ed004, ed005, ed006, ed007, ed008, ed009];

export function runRules(ctx: RuleContext): Finding[] {
  return ALL_RULES.flatMap((r) => r(ctx));
}
