import { parse as parseYaml } from "yaml";
import { z } from "zod";

/** Every source file by default, so code in components/, services/, packages/ etc. is never missed. */
export const DEFAULT_INCLUDE = ["**"];
export const DEFAULT_EXCLUDE = [
  "**/node_modules/**",
  "**/dist/**",
  "**/build/**",
  "**/vendor/**",
  "**/coverage/**",
  "**/.next/**",
  "**/.venv/**",
  "**/venv/**",
  "**/site-packages/**",
  "**/*.min.js",
  "**/*.test.*",
  "**/*.spec.*",
  "**/__tests__/**",
  "**/__mocks__/**",
  "**/test/fixtures/**",
  "**/tests/fixtures/**",
  "**/__fixtures__/**",
];

const configSchema = z.object({
  include: z.array(z.string()).optional(),
  exclude: z.array(z.string()).optional(),
  environmentKeyVariable: z.string().optional(),
  aliases: z
    .object({
      trackEvent: z.array(z.string()).optional(),
      getExperimentFlag: z.array(z.string()).optional(),
      trackExposureEvent: z.array(z.string()).optional(),
      identify: z.array(z.string()).optional(),
    })
    .optional(),
  ignore: z
    .array(
      z.object({
        rule: z.string(),
        file: z.string().optional(),
        experiment: z.string().optional(),
        reason: z.string(),
      }),
    )
    .optional(),
});

export interface ExpDriftConfig {
  include: string[];
  exclude: string[];
  aliases: { trackEvent: string[]; getExperimentFlag: string[]; trackExposureEvent: string[]; identify: string[] };
  ignore: { rule: string; file?: string | undefined; experiment?: string | undefined; reason: string }[];
}

export function defaultConfig(): ExpDriftConfig {
  return {
    include: [...DEFAULT_INCLUDE],
    exclude: [...DEFAULT_EXCLUDE],
    aliases: { trackEvent: [], getExperimentFlag: [], trackExposureEvent: [], identify: [] },
    ignore: [],
  };
}

export function parseConfig(text: string | null | undefined): ExpDriftConfig {
  const base = defaultConfig();
  if (!text || !text.trim()) return base;
  const raw = configSchema.parse(parseYaml(text) ?? {});
  return {
    include: raw.include ?? base.include,
    exclude: [...base.exclude, ...(raw.exclude ?? [])],
    aliases: {
      trackEvent: raw.aliases?.trackEvent ?? [],
      getExperimentFlag: raw.aliases?.getExperimentFlag ?? [],
      trackExposureEvent: raw.aliases?.trackExposureEvent ?? [],
      identify: raw.aliases?.identify ?? [],
    },
    ignore: raw.ignore ?? [],
  };
}

/** Minimal glob matcher: `**`, `*`, `?` and `{a,b}`. */
export function globToRegExp(glob: string): RegExp {
  let re = "";
  for (let i = 0; i < glob.length; i++) {
    const c = glob[i]!;
    if (c === "*") {
      if (glob[i + 1] === "*") {
        const slash = glob[i + 2] === "/";
        re += slash ? "(?:.*/)?" : ".*";
        i += slash ? 2 : 1;
      } else re += "[^/]*";
    } else if (c === "?") re += "[^/]";
    else if (c === "{") {
      const end = glob.indexOf("}", i);
      if (end === -1) re += "\\{";
      else {
        re += "(?:" + glob.slice(i + 1, end).split(",").map(escapeRe).join("|") + ")";
        i = end;
      }
    } else re += escapeRe(c);
  }
  return new RegExp(`^${re}$`);
}

function escapeRe(s: string): string {
  return s.replace(/[.+^${}()|[\]\\]/g, "\\$&");
}

export function matchesAny(path: string, globs: string[]): boolean {
  return globs.some((g) => globToRegExp(g).test(path));
}

export const SOURCE_EXTENSIONS = [".ts", ".tsx", ".js", ".jsx", ".mjs", ".cjs", ".mts", ".cts", ".py"];

export function shouldScan(path: string, cfg: ExpDriftConfig): boolean {
  if (!SOURCE_EXTENSIONS.some((e) => path.endsWith(e))) return false;
  if (path.endsWith(".d.ts")) return false;
  return matchesAny(path, cfg.include) && !matchesAny(path, cfg.exclude);
}
