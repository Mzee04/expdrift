import type { CallSite } from "../types.ts";

/**
 * Best-effort Python scanner. It tokenizes just enough to find Flagsmith experiment calls with a
 * string-literal first argument and an `identifier=` keyword. It does not evaluate Python.
 *
 * Comments, string literals and docstrings (including triple-quoted and prefixed strings) are
 * masked before matching, so commented-out calls and calls mentioned inside strings are ignored.
 */
const CALL_RE = /\b(get_experiment_flag|track_event|track_exposure_event)\s*\(/g;
const STR_RE = /^\s*(?:[rRuUbB]{0,2})?(["'])((?:\\.|(?!\1).)*)\1/;

function readArgs(text: string, start: number): string | null {
  let depth = 1;
  let i = start;
  let quote: string | null = null;
  for (; i < text.length; i++) {
    const c = text[i];
    if (quote) {
      if (c === "\\") i++;
      else if (c === quote) quote = null;
      continue;
    }
    if (c === '"' || c === "'") quote = c;
    else if (c === "(" || c === "[" || c === "{") depth++;
    else if (c === ")" || c === "]" || c === "}") {
      depth--;
      if (depth === 0) return text.slice(start, i);
    }
  }
  return null;
}

function splitTopLevel(args: string): string[] {
  const out: string[] = [];
  let depth = 0;
  let quote: string | null = null;
  let cur = "";
  for (let i = 0; i < args.length; i++) {
    const c = args[i]!;
    if (quote) {
      cur += c;
      if (c === "\\") cur += args[++i] ?? "";
      else if (c === quote) quote = null;
      continue;
    }
    if (c === '"' || c === "'") quote = c;
    if ("([{".includes(c)) depth++;
    if (")]}".includes(c)) depth--;
    if (c === "," && depth === 0) {
      out.push(cur);
      cur = "";
    } else cur += c;
  }
  if (cur.trim()) out.push(cur);
  return out;
}

/**
 * Returns `text` with comments blanked and the *contents* of every string literal blanked (quotes
 * kept), preserving every offset and newline. "code" positions stay identical to the original.
 */
export function maskPython(text: string): string {
  const out = text.split("");
  const blank = (from: number, to: number) => {
    for (let k = from; k < to; k++) if (out[k] !== "\n" && out[k] !== "\r") out[k] = " ";
  };
  let i = 0;
  while (i < text.length) {
    const c = text[i]!;
    if (c === "#") {
      const end = text.indexOf("\n", i);
      const stop = end === -1 ? text.length : end;
      blank(i, stop);
      i = stop;
      continue;
    }
    if (c === '"' || c === "'") {
      const triple = text.startsWith(c.repeat(3), i);
      const q = triple ? c.repeat(3) : c;
      let j = i + q.length;
      while (j < text.length) {
        if (text[j] === "\\") {
          j += 2;
          continue;
        }
        if (!triple && text[j] === "\n") break; // unterminated single-line string
        if (text.startsWith(q, j)) break;
        j++;
      }
      blank(i + q.length, Math.min(j, text.length));
      i = Math.min(j + q.length, text.length);
      continue;
    }
    i++;
  }
  return out.join("");
}

/**
 * The enclosing `def` of a line (by its line number), or the module, judged by indentation on the
 * masked text (so strings and comments don't count). Classes and other blocks are walked through.
 */
function pythonScope(file: string, maskedLines: string[], line: number): string {
  const indent = (l: string) => l.length - l.trimStart().length;
  let min = indent(maskedLines[line - 1] ?? "");
  for (let i = line - 2; i >= 0 && min > 0; i--) {
    const l = maskedLines[i] ?? "";
    if (!l.trim()) continue;
    const ind = indent(l);
    if (ind >= min) continue;
    if (/^\s*(?:async\s+)?def\s/.test(l)) return `${file}#L${i + 1}`;
    min = ind;
  }
  return `${file}#module`;
}

export function scanPythonFile(file: string, text: string): CallSite[] {
  const lines = text.split(/\r?\n/);
  const masked = maskPython(text);
  const maskedLines = masked.split(/\r?\n/);
  const consts = new Map<string, string>();
  const aliases = new Map<string, string>();
  const flagVars = new Map<string, string | null>();
  // Assignments are matched on the masked text (so ones inside strings or comments don't count), values read from the original.
  for (const m of masked.matchAll(/^([A-Za-z_]\w*)\s*=\s*(["'])\s*\2\s*$/gm)) {
    const orig = /^([A-Za-z_]\w*)\s*=\s*(["'])((?:\\.|(?!\2).)*)\2\s*$/.exec(text.slice(m.index!, m.index! + m[0].length));
    if (orig) consts.set(orig[1]!, orig[3]!);
  }
  for (const m of masked.matchAll(/^\s*([A-Za-z_]\w*)\s*=\s*([A-Za-z_][\w.]*\.[\w.]+)\s*$/gm)) aliases.set(m[1]!, m[2]!);

  const lineOf = (idx: number) => text.slice(0, idx).split(/\r?\n/).length;
  const out: CallSite[] = [];
  for (const m of masked.matchAll(CALL_RE)) {
    const method = m[1]!;
    const argStart = m.index! + m[0].length;
    const args = readArgs(text, argStart);
    if (readArgs(masked, argStart) === null) continue;
    if (args === null) continue;
    const parts = splitTopLevel(args);
    const first = parts[0] ?? "";
    const line = lineOf(m.index!);
    const lineText = lines[line - 1] ?? "";
    let name: string | null = null;
    let dynamic = true;
    let literal: CallSite["literal"];
    const sm = STR_RE.exec(first);
    if (sm && !/^\s*f/i.test(first)) {
      name = sm[2]!;
      dynamic = false;
      const col = lineText.indexOf(sm[1]! + name + sm[1]!);
      if (col >= 0) literal = { line, startCol: col, endCol: col + name.length + 2, quote: sm[1]! };
    } else if (consts.has(first.trim())) {
      name = consts.get(first.trim())!;
      dynamic = false;
    }
    const kw = parts.find((p) => /^\s*identifier\s*=/.test(p));
    let idExpr: string | null = kw ? kw.replace(/^\s*identifier\s*=/, "").trim() : null;
    if (!idExpr && method === "get_experiment_flag" && parts[1] && !parts[1].includes("=")) idExpr = parts[1].trim();
    let resolved = false;
    if (idExpr) {
      if (aliases.has(idExpr)) idExpr = aliases.get(idExpr)!;
      resolved = idExpr.includes(".") || idExpr.includes("[");
    }
    out.push({
      kind: method === "track_event" ? "track" : "exposure",
      method,
      sdk: "python",
      name,
      dynamic,
      nameExpr: dynamic ? first.trim() : undefined,
      identifier: idExpr,
      identifierResolved: resolved,
      hasIdentifier: !!idExpr,
      file,
      line,
      column: m.index! - text.lastIndexOf("\n", m.index!) ,
      lineText,
      literal,
      identifiedBefore: false,
      scope: pythonScope(file, maskedLines, line),
    });
    const assign = /([A-Za-z_]\w*)\s*=\s*(?:await\s+)?[\w.]*$/.exec(text.slice(text.lastIndexOf("\n", m.index!) + 1, m.index!));
    if (method === "get_experiment_flag" && assign) flagVars.set(assign[1]!, name);
  }
  for (const m of text.matchAll(/\b([A-Za-z_]\w*)\.(value|variant)\s*(==|!=)\s*(["'])((?:\\.|(?!\4).)*)\4/g)) {
    if (!flagVars.has(m[1]!)) continue;
    if (masked[m.index!] !== text[m.index!] || masked.slice(m.index!, m.index! + m[1]!.length) !== m[1]) continue; // inside a comment or string
    const line = lineOf(m.index!);
    const lineText = lines[line - 1] ?? "";
    const lit = `${m[4]}${m[5]}${m[4]}`;
    const col = lineText.indexOf(lit);
    out.push({
      kind: "compare",
      method: m[2]!,
      sdk: "python",
      name: m[5]!,
      dynamic: false,
      flag: flagVars.get(m[1]!) ?? null,
      property: m[2]!,
      literalType: "string",
      strict: true,
      file,
      line,
      column: col + 1,
      lineText,
      literal: col >= 0 ? { line, startCol: col, endCol: col + lit.length, quote: m[4]! } : undefined,
    });
  }
  return out;
}
