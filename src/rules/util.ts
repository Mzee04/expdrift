export function levenshtein(a: string, b: string): number {
  if (a === b) return 0;
  const m = a.length;
  const n = b.length;
  if (!m) return n;
  if (!n) return m;
  let prev = Array.from({ length: n + 1 }, (_, i) => i);
  for (let i = 1; i <= m; i++) {
    const cur = [i];
    for (let j = 1; j <= n; j++) {
      cur[j] = Math.min(prev[j]! + 1, cur[j - 1]! + 1, prev[j - 1]! + (a[i - 1] === b[j - 1] ? 0 : 1));
    }
    prev = cur;
  }
  return prev[n]!;
}

/** Folds case, `_`, `-`, spaces and camelCase so `checkoutCompleted` == `checkout_completed`. */
export function fold(s: string): string {
  return s.toLowerCase().replace(/[_\-\s.]/g, "");
}

export function isNearMatch(candidate: string, target: string): boolean {
  if (candidate === target) return false;
  return fold(candidate) === fold(target) || levenshtein(candidate, target) <= 2 || levenshtein(fold(candidate), fold(target)) <= 1;
}

/**
 * The option a mistyped literal most likely meant, graded:
 * - "fold": the only option equal after folding case and separators (buynow -> buy_now). Safe to auto-apply.
 * - "edit": the single closest option within a small edit distance (at most 2, and at most a third
 *   of the literal's length). A guess: suggested for review only, never auto-applied.
 * Returns null when nothing is close enough or when two options are equally close (ambiguous).
 */
export function closestMatch(target: string, options: string[]): { value: string; kind: "fold" | "edit" } | null {
  const uniq = [...new Set(options)];
  const folded = uniq.filter((o) => fold(o) === fold(target));
  if (folded.length === 1) return { value: folded[0]!, kind: "fold" };
  if (folded.length > 1) return null;
  const scored = uniq.map((o) => ({ o, d: levenshtein(target.toLowerCase(), o.toLowerCase()) })).sort((a, b) => a.d - b.d);
  const best = scored[0];
  if (!best) return null;
  const limit = Math.min(2, Math.floor(target.length / 3));
  if (best.d === 0 || best.d > limit) return null;
  if (scored[1] && scored[1].d === best.d) return null;
  return { value: best.o, kind: "edit" };
}

export function normIdentity(expr: string): string {
  let e = expr.replace(/\s+/g, "").replace(/\?\./g, ".").replace(/!$/g, "");
  for (;;) {
    const m = /^(?:String|str)\((.*)\)$/.exec(e) ?? /^(.*)\.toString\(\)$/.exec(e) ?? /^`\$\{(.*)\}`$/.exec(e);
    if (!m) break;
    e = m[1]!;
  }
  return e;
}

/** True when two names differ only in their digits (pricing_page_v1 vs pricing_page_v2, purchase_v1 vs purchase_v2). */
export function differsOnlyByVersion(a: string, b: string): boolean {
  if (a === b || !/\d/.test(a + b)) return false;
  const strip = (s: string) => s.replace(/\d+/g, "#");
  const stripSuffix = (s: string) => s.replace(/[_\-.]?v?\d+$/i, "");
  return strip(a) === strip(b) || (stripSuffix(a) === stripSuffix(b) && stripSuffix(a) !== "");
}

/**
 * How close a candidate name is to a target:
 * - "fold": same after folding case and separators (checkoutCompleted vs checkout_completed). Strong evidence.
 * - "version": differs only by a version number (likely a deliberate new version, never auto-fixed).
 * - "edit": small edit distance (a guess; "likely", never auto-applied).
 */
export function nearKind(candidate: string, target: string): "fold" | "version" | "edit" | null {
  if (candidate === target) return null;
  if (differsOnlyByVersion(candidate, target)) return "version";
  if (fold(candidate) === fold(target)) return "fold";
  if (levenshtein(candidate, target) <= 2 || levenshtein(fold(candidate), fold(target)) <= 1) return "edit";
  return null;
}

/**
 * Inline code span for a value that comes from the PR (event names, identifiers, file paths).
 * Backticks are replaced so the value can't close the span, and newlines are flattened. Inside a
 * code span GitHub renders no Markdown, HTML, links or @mentions.
 */
export function code(value: unknown): string {
  return "`" + String(value).replace(/`/g, "ˋ").replace(/[\r\n]+/g, " ") + "`";
}

/** The first identifier of an expression: `user` for `user.id`, `session` for `session?.userId`. */
export function rootIdentifier(expr: string): string | null {
  const m = /^\s*(?:String\(|str\()?\s*([A-Za-z_$][\w$]*)/.exec(expr);
  return m ? m[1]! : null;
}

/** Escapes a value for a string literal delimited by `quote` (JS/TS ' " ` or Python ' "). */
export function escapeForQuote(value: string, quote: string): string {
  let v = value.replace(/\\/g, "\\\\").replace(/\r/g, "\\r").replace(/\n/g, "\\n").replace(/\u2028/g, "\\u2028").replace(/\u2029/g, "\\u2029");
  v = v.split(quote).join(`\\${quote}`);
  if (quote === "`") v = v.replace(/\$\{/g, "\\${");
  return v;
}
