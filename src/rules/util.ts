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

export function closest(target: string, options: string[]): string | null {
  let best: string | null = null;
  let bestScore = Number.POSITIVE_INFINITY;
  for (const o of options) {
    const score = fold(o) === fold(target) ? 0 : levenshtein(target.toLowerCase(), o.toLowerCase());
    if (score < bestScore) {
      best = o;
      bestScore = score;
    }
  }
  return best;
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
