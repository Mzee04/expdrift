import { readFileSync } from "node:fs";

/** Loads KEY=VALUE pairs into a record. Never logs values. */
export function loadEnvFile(path: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const line of readFileSync(path, "utf8").split(/\r?\n/)) {
    const m = /^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)\s*$/.exec(line);
    if (!m) continue;
    let v = m[2]!;
    if ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'"))) v = v.slice(1, -1);
    out[m[1]!] = v;
  }
  return out;
}

/** Replaces any secret-looking value in text before it is printed or posted. */
export function scrub(text: string, secrets: (string | undefined)[]): string {
  let t = text;
  for (const s of secrets) if (s && s.length >= 6) t = t.split(s).join("***");
  return t.replace(/Api-Key\s+[A-Za-z0-9._-]{6,}/g, "Api-Key ***");
}
