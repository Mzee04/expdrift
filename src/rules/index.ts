import type { CallSite, Finding, RunningExperiment, RuleId, ScanResult, Suggestion } from "../types.ts";
import { RULES } from "./catalog.ts";
import { closestMatch, code, escapeForQuote, nearKind, normIdentity, rootIdentifier } from "./util.ts";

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

type FindingInput = Omit<Finding, "rule" | "severity" | "why" | "confidence"> & Partial<Pick<Finding, "severity" | "confidence">>;

function finding(rule: RuleId, partial: FindingInput, site?: CallSite): Finding {
  return {
    ...(site ? { lineText: site.lineText } : {}),
    ...partial,
    rule,
    severity: partial.severity ?? RULES[rule].severity,
    confidence: partial.confidence ?? "certain",
    why: RULES[rule].why,
  };
}

/** Replaces the string literal at `site` with `value`, escaped for that literal's quote style. */
export function replaceLiteral(site: CallSite, value: string): Suggestion | undefined {
  if (!site.literal) return undefined;
  const { startCol, endCol, quote } = site.literal;
  const q = quote === "`" || quote === "'" || quote === '"' ? quote : '"';
  const original = site.lineText;
  const replacement = original.slice(0, startCol) + q + escapeForQuote(value, q) + q + original.slice(endCol);
  if (replacement === original) return undefined;
  return { file: site.file, line: site.literal.line, original, replacement };
}

const tracks = (s: ScanResult) => s.calls.filter((c) => c.kind === "track" && !c.dynamic);
const exposures = (s: ScanResult) => s.calls.filter((c) => c.kind === "exposure" && !c.dynamic);

function allMetricEvents(experiments: RunningExperiment[]): Set<string> {
  return new Set(experiments.flatMap((e) => e.metrics.map((m) => m.event).filter((x): x is string => !!x)));
}

/** Near-match grading shared by ED001, ED002 and ED004. */
function grade(kind: "fold" | "version" | "edit") {
  if (kind === "fold") return { confidence: "certain" as const, severity: undefined, suggest: true };
  return { confidence: "likely" as const, severity: "warning" as const, suggest: kind === "edit" };
}

const LIKELY_NOTE = " This is a near match, not a certainty, so review it by hand; `/expdrift apply` never applies it.";
const VERSION_NOTE = " The names differ only by a version number, which is usually a deliberate new version, so no fix is suggested.";

export function ed001(ctx: RuleContext): Finding[] {
  const out: Finding[] = [];
  const known = allMetricEvents(ctx.experiments);
  for (const e of ctx.experiments) {
    for (const m of e.metrics) {
      if (!m.event) continue;
      const before = tracks(ctx.prev).filter((c) => c.name === m.event);
      const after = tracks(ctx.cur).filter((c) => c.name === m.event);
      if (!before.length && !after.length) continue;
      const near = tracks(ctx.cur)
        .filter((c) => c.name && !known.has(c.name))
        .map((c) => ({ c, kind: nearKind(c.name!, m.event!) }))
        .filter((x): x is { c: CallSite; kind: "fold" | "version" | "edit" } => !!x.kind);
      if (after.length) {
        // The event is still sent somewhere, but a call that sends a near match (one call site
        // renamed, or a new call with a typo) loses the conversions from that code path.
        for (const { c: n, kind } of near) {
          const g = grade(kind);
          out.push(
            finding(
              "ED001",
              {
                experiment: expRef(e),
                file: n.file,
                line: n.line,
                severity: g.severity,
                confidence: g.confidence,
                message:
                  `This call sends ${code(n.name)}, but metric "${m.name}" only counts ${code(m.event)} (still sent at ${code(`${after[0]!.file}:${after[0]!.line}`)}), so conversions from this call are not recorded.` +
                  (kind === "version" ? VERSION_NOTE : kind === "edit" ? LIKELY_NOTE : ""),
                suggestion: g.suggest ? replaceLiteral(n, m.event) : undefined,
                key: `ED001|${e.id}|${m.event}|${n.name}`,
              },
              n,
            ),
          );
        }
        continue;
      }
      if (near.length) {
        for (const { c: n, kind } of near) {
          const g = grade(kind);
          out.push(
            finding(
              "ED001",
              {
                experiment: expRef(e),
                file: n.file,
                line: n.line,
                severity: g.severity,
                confidence: g.confidence,
                message:
                  `Event ${code(m.event)} was renamed to ${code(n.name)}. Metric "${m.name}" only counts ${code(m.event)}, so conversions for this experiment stop being recorded.` +
                  (kind === "version" ? VERSION_NOTE : kind === "edit" ? LIKELY_NOTE : ""),
                suggestion: g.suggest ? replaceLiteral(n, m.event) : undefined,
                key: `ED001|${e.id}|${m.event}|${n.name}`,
              },
              n,
            ),
          );
        }
      } else {
        const b = before[0]!;
        out.push(
          finding("ED001", {
            experiment: expRef(e),
            file: b.file,
            line: null,
            message: `Event ${code(m.event)} (metric "${m.name}") was sent in the base branch at ${code(`${b.file}:${b.line}`)} and is no longer sent anywhere.`,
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
      const near = tracks(ctx.cur)
        .filter((c) => c.name && !known.has(c.name))
        .map((c) => ({ c, kind: nearKind(c.name!, m.event!) }))
        .filter((x): x is { c: CallSite; kind: "fold" | "version" | "edit" } => !!x.kind);
      if (near.length) {
        for (const { c: n, kind } of near) {
          const g = grade(kind);
          out.push(
            finding(
              "ED002",
              {
                experiment: expRef(e),
                file: n.file,
                line: n.line,
                severity: g.severity,
                confidence: g.confidence,
                message:
                  `Metric "${m.name}" expects ${code(m.event)}, which is sent nowhere. ${code(n.name)} looks like a typo of it.` +
                  (kind === "version" ? VERSION_NOTE : kind === "edit" ? LIKELY_NOTE : ""),
                suggestion: g.suggest ? replaceLiteral(n, m.event) : undefined,
                key: `ED002|${e.id}|${m.event}|${n.name}`,
              },
              n,
            ),
          );
        }
      } else {
        out.push(
          finding("ED002", {
            experiment: expRef(e),
            file: null,
            line: null,
            message: `Metric "${m.name}" expects ${code(m.event)}, which no call site sends.`,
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
        message: `Flag ${code(e.flag.name)} lost every exposure call (was ${code(b.method)} at ${code(`${b.file}:${b.line}`)}). The experiment stops collecting exposures.`,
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
    let match: { e: RunningExperiment; kind: "fold" | "version" | "edit" } | null = null;
    for (const x of ctx.experiments) {
      const kind = nearKind(c.name, x.flag.name);
      if (kind && (!match || (kind === "fold" && match.kind !== "fold"))) match = { e: x, kind };
    }
    if (!match) continue;
    const { e, kind } = match;
    const g = grade(kind);
    out.push(
      finding(
        "ED004",
        {
          experiment: expRef(e),
          file: c.file,
          line: c.line,
          severity: g.severity,
          confidence: g.confidence,
          message:
            `${code(`${c.method}('${c.name}')`)} matches no running experiment. Did you mean ${code(e.flag.name)}?` + (kind === "version" ? VERSION_NOTE : kind === "edit" ? LIKELY_NOTE : ""),
          suggestion: g.suggest ? replaceLiteral(c, e.flag.name) : undefined,
          key: `ED004|${e.id}|${c.file}|${c.name}`,
        },
        c,
      ),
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
  // A conversion is a call for the metric event, or a renamed/typo'd form of it. A different version (purchase_v2) is not.
  const isConversion = (name: string) =>
    events.includes(name) || (!known.has(name) && events.some((ev) => { const k = nearKind(name, ev); return k === "fold" || k === "edit"; }));
  const expo = exposures(scan).filter((c) => c.name === e.flag.name).map((c) => identityOf(c, scan)).filter((x): x is IdentityUse => !!x);
  const conv = tracks(scan).filter((c) => c.name && isConversion(c.name)).map((c) => identityOf(c, scan)).filter((x): x is IdentityUse => !!x);
  return { expo, conv };
}

/**
 * True when `root` provably names the same value at both call sites: they are in the same function,
 * or they are in two module-private functions of the same file that take `root` as a parameter and
 * are only ever called directly, all from one scope, with the same variable for that parameter
 * (`buttonFor(user)` and `checkout(user, 42)` in one request handler).
 */
export function sameValueInScope(a: CallSite, b: CallSite, root: string): boolean {
  if (a.scope && a.scope === b.scope) return true;
  if (a.file !== b.file || !a.scopeFn || !b.scopeFn) return false;
  const fa = a.scopeFn;
  const fb = b.scopeFn;
  if (fa.escapes || fb.escapes || !fa.calls.length || !fb.calls.length) return false;
  const ia = fa.params.indexOf(root);
  const ib = fb.params.indexOf(root);
  if (ia < 0 || ib < 0) return false;
  const uses = [...fa.calls.map((c) => ({ scope: c.scope, arg: c.args[ia] })), ...fb.calls.map((c) => ({ scope: c.scope, arg: c.args[ib] }))];
  const first = uses[0]!;
  return !!first.arg && /^[A-Za-z_$][\w$]*$/.test(first.arg) && uses.every((u) => u.scope === first.scope && u.arg === first.arg);
}

export function ed005(ctx: RuleContext): Finding[] {
  const out: Finding[] = [];
  for (const e of ctx.experiments) {
    const { expo, conv } = identityPairs(e, ctx.cur, allMetricEvents(ctx.experiments));
    if (!expo.length || !conv.length) continue;
    const expoIds = [...new Set(expo.map((x) => x.identity))];
    for (const c of conv) {
      if (expoIds.includes(c.identity)) continue;
      // Prefer an exposure in the same function as the conversion.
      const x = expo.find((e) => e.site.scope && e.site.scope === c.site.scope) ?? expo.find((e) => e.site.file === c.site.file) ?? expo[0]!;
      const certain = c.resolved && x.resolved;
      let suggestion: Suggestion | undefined;
      let scopeNote = "";
      const raw = c.site.identifier ?? "";
      const want = x.site.identifier ?? x.identity;
      if (certain && raw && c.site.lineText.split(raw).length === 2 && expoIds.length === 1) {
        // Only offer the swap when the exposure's variable is provably the same value at the conversion:
        // the same root (user.email -> user.id) AND the same enclosing function in the same file.
        // `user` in two different functions or files can be two different objects.
        const wantRoot = rootIdentifier(want);
        if (!wantRoot || wantRoot !== rootIdentifier(raw)) {
          scopeNote = ` No automatic fix: ${code(wantRoot ?? want)} is not provably in scope at this call, so pass the same identity by hand.`;
        } else if (!sameValueInScope(c.site, x.site, wantRoot)) {
          scopeNote = ` No automatic fix: the exposure is in a different ${c.site.file === x.site.file ? "function" : "file"} and ExpDrift could not prove ${code(wantRoot)} there is the same value as here (not provably the same value), so pass the same identity by hand.`;
        } else {
          suggestion = { file: c.site.file, line: c.site.line, original: c.site.lineText, replacement: c.site.lineText.replace(raw, want) };
        }
      }
      out.push(
        finding(
          "ED005",
          {
            severity: certain ? "error" : "warning",
            confidence: certain ? "certain" : "likely",
            experiment: expRef(e),
            file: c.site.file,
            line: c.site.line,
            message:
              `Conversion ${code(c.site.name)} is sent with identity ${code(c.identity)}, but exposures for ${code(e.flag.name)} use ${expoIds.map(code).join(", ")} (${code(`${x.site.file}:${x.site.line}`)}). Flagsmith joins them per identity, so these conversions will not be attributed.` +
              (certain ? "" : " One side is a variable ExpDrift could not resolve, so this is likely rather than certain.") +
              scopeNote,
            suggestion,
            key: `ED005|${e.id}|${c.site.file}|${c.site.name}|${c.identity}|${expoIds.join(",")}`,
          },
          c.site,
        ),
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
          finding(
            "ED006",
            {
              experiment: expRef(e),
              file: c.file,
              line: c.line,
              message: `Server-side ${code(`${c.method}('${c.name}')`)} has no ${code("identifier")}, so Flagsmith drops this conversion.`,
              key: `ED006|${e.id}|${c.file}|${c.name}|server`,
            },
            c,
          ),
        );
      } else if (c.sdk === "browser" && !c.hasIdentifier && droppedIdentifier(c, ctx.prev)) {
        // A shared client imported from a local module looks like a browser call, but the same event
        // in the same file had an identifier in the base branch, so this PR removed it.
        out.push(
          finding(
            "ED006",
            {
              experiment: expRef(e),
              file: c.file,
              line: c.line,
              message: `${code(`${c.method}('${c.name}')`)} lost its ${code("identifier")} in this PR (the base branch passed one in this file), so Flagsmith cannot attribute this conversion.`,
              key: `ED006|${e.id}|${c.file}|${c.name}|server`,
            },
            c,
          ),
        );
      } else if ((c.sdk === "browser" || c.sdk === "react") && !c.identifiedBefore) {
        const identifyLater = ctx.cur.calls.some((i) => i.kind === "identify" && i.file === c.file && i.line > c.line);
        if (!identifyLater) continue;
        out.push(
          finding(
            "ED006",
            {
              experiment: expRef(e),
              file: c.file,
              line: c.line,
              message: `${code(`${c.method}('${c.name}')`)} runs before ${code("identify()")} in this module, so the event has no identity and is skipped.`,
              key: `ED006|${e.id}|${c.file}|${c.name}|browser`,
            },
            c,
          ),
        );
      }
    }
  }
  return out;
}

/** True when the base branch sent the same event from the same file with an identifier argument. */
function droppedIdentifier(c: CallSite, prev: ScanResult): boolean {
  return prev.calls.some((p) => p.kind === "track" && !p.dynamic && p.file === c.file && p.name === c.name && p.method === c.method && p.hasIdentifier);
}

type Scalar = string | number | boolean;

function literalValue(c: CallSite): Scalar {
  if (c.literalType === "number") return Number(c.name);
  if (c.literalType === "boolean") return c.name === "true";
  return c.name!;
}

/** Would `flag.value <op> literal` ever be true for this served value? Strict ops compare type and value. */
function valueMatches(served: Scalar, c: CallSite): boolean {
  const lit = literalValue(c);
  if (c.strict !== false) return typeof served === typeof lit && served === lit;
  // Loose JS ==: string/number coerce; booleans compare via Number().
  if (typeof served === "boolean" || typeof lit === "boolean") return Number(served) === Number(lit);
  return String(served) === String(lit);
}

export function ed007(ctx: RuleContext): Finding[] {
  const out: Finding[] = [];
  for (const c of ctx.cur.calls) {
    if (c.kind !== "compare" || !c.flag || c.name === null) continue;
    const e = ctx.experiments.find((x) => x.flag.name === c.flag);
    if (!e) continue;
    let validShown: string[];
    let best: { value: string; kind: "fold" | "edit" } | null;
    if (c.property === "variant") {
      // `.variant` is the variation KEY (or "control"): validate against keys only.
      const keys = ["control", ...e.flag.variations.map((v) => v.key).filter((k): k is string => !!k)];
      if ((c.literalType ?? "string") === "string" && keys.includes(c.name)) continue;
      validShown = keys.map((k) => code(JSON.stringify(k)));
      best = (c.literalType ?? "string") === "string" ? closestMatch(c.name, keys) : null;
    } else {
      // `.value` is the served VALUE: validate against the control value and variation values only, keeping types.
      const values = [e.flag.controlValue, ...e.flag.variations.map((v) => v.value)].filter((v): v is Scalar => v !== null && v !== undefined);
      if (values.some((v) => valueMatches(v, c))) continue;
      validShown = values.map((v) => code(JSON.stringify(v)));
      const sameTypeStrings = values.filter((v): v is string => typeof v === "string");
      best = (c.literalType ?? "string") === "string" && sameTypeStrings.length ? closestMatch(c.name, sameTypeStrings) : null;
    }
    // Only a case/separator-only difference is applied automatically; a nearby typo is offered for
    // review; anything else (or a tie between two options) gets no suggestion.
    const suggestion = best ? replaceLiteral(c, best.value) : undefined;
    if (suggestion && best!.kind === "edit") suggestion.manual = true;
    const shown = c.literalType && c.literalType !== "string" ? c.name : JSON.stringify(c.name);
    out.push(
      finding(
        "ED007",
        {
          experiment: expRef(e),
          file: c.file,
          line: c.line,
          message: `${code(`${c.property} ${c.strict === false ? "==" : "==="} ${shown}`)} matches no ${c.property === "variant" ? "variation key" : "served value"} of ${code(e.flag.name)} (valid: ${validShown.join(", ")}). This branch never runs.` +
            (suggestion?.manual ? ` ${code(best!.value)} is the nearest option but not a certain match, so review the suggestion by hand; \`/expdrift apply\` never applies it.` : ""),
          suggestion,
          key: `ED007|${e.id}|${c.file}|${c.property}|${c.literalType ?? "string"}|${c.name}`,
        },
        c,
      ),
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
          message: `Variation id ${v.id} (value ${code(String(v.value))}) of ${code(e.flag.name)} has no key, so it records no exposures. Fix it in the Flagsmith dashboard: pause or complete the experiment (variations are locked while it runs), give the variation a key, then start a new run. ExpDrift will not change Flagsmith.`,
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
            message: `Metric "${m.name}" uses the reserved event name ${code(m.event)}.`,
            key: `ED009|metric|${e.id}|${m.event}`,
          }),
        );
      }
    }
  }
  for (const c of tracks(ctx.cur)) {
    if (!c.name?.startsWith("$")) continue;
    out.push(
      finding(
        "ED009",
        {
          experiment: null,
          file: c.file,
          line: c.line,
          message: `${code(`${c.method}('${c.name}')`)} uses a reserved event name. The Node SDK throws on names that start with ${code("$")}.`,
          suggestion: replaceLiteral(c, c.name.replace(/^\$+/, "")),
          key: `ED009|code|${c.file}|${c.name}`,
        },
        c,
      ),
    );
  }
  return out;
}

export const ALL_RULES = [ed001, ed002, ed003, ed004, ed005, ed006, ed007, ed008, ed009];

export function runRules(ctx: RuleContext): Finding[] {
  return ALL_RULES.flatMap((r) => r(ctx));
}
