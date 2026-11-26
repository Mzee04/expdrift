#!/usr/bin/env node
import { writeFileSync } from "node:fs";
import { writeFixSafely } from "./fswrite.ts";
import { analyze, exitCodeFor, FlagsmithConfigError, parseFailOn } from "./engine.ts";
import { loadEnvFile, scrub } from "./env.ts";
import { DEFAULT_API_URL, DEFAULT_DASHBOARD_URL, FlagsmithApiSource } from "./flagsmith/api.ts";
import { OfflineSource } from "./flagsmith/offline.ts";
import { FlagsmithApiError, type ExperimentSource } from "./flagsmith/source.ts";
import { renderJson } from "./report/json.ts";
import { renderMarkdown } from "./report/markdown.ts";
import { applySuggestions } from "./report/suggestions.ts";
import { renderBrief, renderText } from "./report/text.ts";
import { RULES } from "./rules/catalog.ts";
import { DirTree, GitTree, type FileTree } from "./tree.ts";
import type { RuleId } from "./types.ts";

const HELP = `expdrift: catch PRs that silently break running Flagsmith experiments

Usage:
  expdrift check [--base <ref>] [--head <ref>] [--base-dir <dir>] [--head-dir <dir>]
                 [--env-file .env] [--offline snapshot.json] [--api-url <url>]
                 [--format text|brief|markdown|json] [--fail-on error|warning|never]
                 [--fail-on-api-error] [--output <file>]
  expdrift snapshot [--env-file .env] [--api-url <url>] [--output snapshot.json]
  expdrift fix [check options] [--yes]     apply suggested fixes to the working tree (dry run without --yes)
  expdrift explain <ED001..ED009>

Environment: FLAGSMITH_API_KEY, FLAGSMITH_ENVIRONMENT_KEY, FLAGSMITH_PROJECT_ID,
             FLAGSMITH_API_URL, FLAGSMITH_DASHBOARD_URL

Exit codes: 0 pass, 1 findings at or above --fail-on, 2 config error or Flagsmith misconfiguration
            (401/403/404, a redirect, http:// to a remote host, wrong environment), 3 the request cap
            was hit (always), or with --fail-on-api-error: Flagsmith unreachable or the result is
            incomplete (variations, metric definitions or source files could not be read, coverage gaps).
            snapshot: 2 misconfiguration, 3 Flagsmith unreachable or request cap hit, 3 incomplete with
            --fail-on-api-error. fix --yes never writes on an incomplete result (exit 3).`;

export interface CliIO {
  out: (s: string) => void;
  err: (s: string) => void;
  env: Record<string, string | undefined>;
  cwd: string;
}

export class ConfigError extends Error {}

function parseArgs(argv: string[]): { cmd: string | undefined; pos: string[]; flags: Record<string, string | true> } {
  const [cmd, ...rest] = argv;
  const pos: string[] = [];
  const flags: Record<string, string | true> = {};
  for (let i = 0; i < rest.length; i++) {
    const a = rest[i]!;
    if (a.startsWith("--")) {
      const [k, v] = a.slice(2).split("=", 2) as [string, string | undefined];
      if (v !== undefined) flags[k] = v;
      else if (rest[i + 1] !== undefined && !rest[i + 1]!.startsWith("--")) flags[k] = rest[++i]!;
      else flags[k] = true;
    } else pos.push(a);
  }
  return { cmd, pos, flags };
}

function str(flags: Record<string, string | true>, k: string): string | undefined {
  const v = flags[k];
  return typeof v === "string" ? v : undefined;
}

function buildSource(flags: Record<string, string | true>, env: Record<string, string | undefined>): ExperimentSource {
  const offline = str(flags, "offline");
  if (offline) return new OfflineSource(offline);
  const apiKey = env.FLAGSMITH_API_KEY;
  const environmentKey = env.FLAGSMITH_ENVIRONMENT_KEY;
  if (!apiKey || !environmentKey) {
    throw new ConfigError("FLAGSMITH_API_KEY and FLAGSMITH_ENVIRONMENT_KEY are required (or pass --offline <snapshot.json>)");
  }
  return new FlagsmithApiSource({
    apiKey,
    environmentKey,
    projectId: env.FLAGSMITH_PROJECT_ID || null,
    apiUrl: str(flags, "api-url") ?? (env.FLAGSMITH_API_URL || DEFAULT_API_URL),
    dashboardUrl: env.FLAGSMITH_DASHBOARD_URL || DEFAULT_DASHBOARD_URL,
    allowInsecureHttp: env.FLAGSMITH_ALLOW_INSECURE_HTTP === "true",
  });
}

function trees(flags: Record<string, string | true>, cwd: string): { base: FileTree; head: FileTree; headDir: string | null } {
  const baseDir = str(flags, "base-dir");
  const headDir = str(flags, "head-dir");
  const baseRef = str(flags, "base");
  const headRef = str(flags, "head");
  if (!baseDir && !baseRef) throw new ConfigError("Pass --base <ref> or --base-dir <dir>");
  const base = baseDir ? new DirTree(baseDir) : new GitTree(baseRef!, cwd);
  // No --head means the working tree, so uncommitted edits are checked too.
  const head = headDir ? new DirTree(headDir) : headRef ? new GitTree(headRef, cwd) : new DirTree(cwd);
  return { base, head, headDir: headDir ?? (headRef ? null : cwd) };
}

export async function main(argv: string[], io: CliIO): Promise<number> {
  const { cmd, pos, flags } = parseArgs(argv);
  let env = { ...io.env };
  try {
    const envFile = str(flags, "env-file");
    if (envFile) env = { ...env, ...loadEnvFile(envFile) };
    switch (cmd) {
      case "explain": {
        const id = (pos[0] ?? "").toUpperCase() as RuleId;
        const r = RULES[id];
        if (!r) throw new ConfigError(`Unknown rule ${pos[0] ?? ""}. Rules: ${Object.keys(RULES).join(", ")}`);
        io.out(`${r.id} ${r.title} (${r.severity})\n\n${r.explain}\n\nFlagsmith rule: ${r.why}\n\nExample: ${r.example}`);
        return 0;
      }
      case "snapshot": {
        const source = buildSource(flags, env);
        const strict = !!flags["fail-on-api-error"];
        let snap;
        try {
          snap = await source.listRunningExperiments();
        } catch (err) {
          if (!(err instanceof FlagsmithApiError)) throw err;
          if (err.kind === "config") throw new ConfigError(`Flagsmith misconfiguration: ${err.message}`);
          io.err(scrub(`${err.kind === "limit" ? "Flagsmith request cap hit" : "Flagsmith unreachable"}: ${err.message}`, [env.FLAGSMITH_API_KEY]));
          return 3;
        }
        const json = JSON.stringify(snap, null, 2);
        const output = str(flags, "output");
        if (output) {
          writeFileSync(output, json + "\n");
          io.out(`Wrote ${snap.experiments.length} running experiments to ${output}`);
        } else io.out(json);
        for (const w of snap.incomplete ?? []) io.err(scrub(`incomplete: ${w}`, [env.FLAGSMITH_API_KEY]));
        if (snap.limitReached) return 3;
        return strict && snap.incomplete?.length ? 3 : 0;
      }
      case "check":
      case "fix": {
        const source = buildSource(flags, env);
        const { base, head, headDir } = trees(flags, io.cwd);
        let failOn;
        try {
          failOn = parseFailOn(flags["fail-on"] === true ? "" : str(flags, "fail-on"));
        } catch (err) {
          throw new ConfigError(`--${(err as Error).message}`);
        }
        const strict = !!flags["fail-on-api-error"];
        let report;
        try {
          report = await analyze({ source, base, head, failOnApiError: strict });
        } catch (err) {
          if (err instanceof FlagsmithConfigError) throw new ConfigError(err.message);
          if (!(err instanceof FlagsmithApiError)) throw err;
          io.err(scrub(`Flagsmith unreachable: ${err.message}`, [env.FLAGSMITH_API_KEY]));
          return 3;
        }
        if (cmd === "fix") {
          if (!headDir) throw new ConfigError("fix edits files, so it needs a directory head (omit --head or pass --head-dir)");
          const incomplete = report.status === "incomplete" || report.status === "unavailable" || report.incompleteReasons.length > 0 || !!report.limitReached;
          for (const w of report.incompleteReasons) io.err(scrub(`incomplete: ${w}`, [env.FLAGSMITH_API_KEY]));
          if (incomplete && flags.yes) {
            io.err(`Refusing to apply fixes: the check is ${report.status === "unavailable" ? "unavailable" : "incomplete"}, so the suggestions may rest on partial data. Nothing was written. Fix the cause and re-run.`);
            return 3;
          }
          const files = new Map<string, string>();
          for (const f of report.findings) {
            if (f.suggestion && !files.has(f.suggestion.file)) files.set(f.suggestion.file, head.read(f.suggestion.file) ?? "");
          }
          const res = applySuggestions(files, report.findings);
          const say = (t: string) => io.out(scrub(t, [env.FLAGSMITH_API_KEY]));
          if (!flags.yes) for (const s of res.applied) say(`would fix ${s.file}:${s.line}\n  - ${s.original.trim()}\n  + ${s.replacement.trim()}`);
          for (const s of res.skipped) say(`skipped ${s.file}:${s.line}: ${s.detail}`);
          const manual = report.findings.filter((f) => !f.suggestion);
          for (const f of manual) say(`manual ${f.rule} ${f.file ?? "flagsmith-config"}${f.line ? `:${f.line}` : ""} ${f.message}`);
          if (flags.yes) {
            const tried = new Set<string>();
            const failedFiles = new Set<string>();
            for (const s of res.applied) {
              if (tried.has(s.file)) continue;
              tried.add(s.file);
              try {
                writeFixSafely(headDir, s.file, res.files.get(s.file)!, files.get(s.file)!);
              } catch (err) {
                failedFiles.add(s.file);
                io.err(scrub(`not written: ${(err as Error).message}`, [env.FLAGSMITH_API_KEY]));
              }
            }
            const done = res.applied.filter((s) => !failedFiles.has(s.file));
            for (const s of done) say(`fixed ${s.file}:${s.line}\n  - ${s.original.trim()}\n  + ${s.replacement.trim()}`);
            const failed = failedFiles.size;
            say(`Applied ${done.length} ${done.length === 1 ? "fix" : "fixes"} to the working tree${failed ? ` (${failed} ${failed === 1 ? "file was" : "files were"} not written, see above)` : ""}. Nothing was committed or pushed, and Flagsmith was not changed.`);
            return failed ? 2 : 0;
          }
          if (incomplete) {
            io.out(`Dry run: ${res.applied.length} fixes found, but the check is incomplete, so --yes will refuse to apply them until it is complete.`);
            return strict || report.limitReached ? 3 : 0;
          }
          io.out(`Dry run: ${res.applied.length} fixes ready. Re-run with --yes after a human approves them.`);
          return 0;
        }
        const format = str(flags, "format") ?? "text";
        const rendered = scrub(format === "json" ? renderJson(report) : format === "markdown" ? renderMarkdown(report) : format === "brief" ? renderBrief(report) : renderText(report), [env.FLAGSMITH_API_KEY]);
        const output = str(flags, "output");
        if (output) writeFileSync(output, rendered + "\n");
        io.out(rendered);
        return exitCodeFor(report, failOn, strict);
      }
      case undefined:
      case "help":
      case "--help":
      case "-h":
        io.out(HELP);
        return cmd ? 0 : 2;
      default:
        throw new ConfigError(`Unknown command ${cmd}\n\n${HELP}`);
    }
  } catch (err) {
    io.err(scrub(err instanceof ConfigError ? err.message : `Error: ${(err as Error).message}`, [env.FLAGSMITH_API_KEY]));
    return 2;
  }
}

const isEntry = process.argv[1] && /(?:^|[\\/])(cli\.(?:ts|js)|expdrift)$/.test(process.argv[1]);
if (isEntry) {
  main(process.argv.slice(2), { out: (s) => console.log(s), err: (s) => console.error(s), env: process.env, cwd: process.cwd() }).then(
    (code) => (process.exitCode = code),
  );
}
