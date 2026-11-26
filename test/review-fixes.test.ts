/**
 * Regression tests for the issues found in the external code reviews (Nov 2026). Each test is the
 * reviewer's probe turned into an assertion: it failed on the reviewed code and passes now.
 */
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { run, type ActionContext, type ActionCore } from "../src/action.ts";
import { main } from "../src/cli.ts";
import { analyze, exitCodeFor, FlagsmithConfigError } from "../src/engine.ts";
import { FlagsmithApiSource } from "../src/flagsmith/api.ts";
import { GetOnlyClient, type FetchLike } from "../src/flagsmith/http.ts";
import { FlagsmithApiError, type ExperimentSource } from "../src/flagsmith/source.ts";
import { octokitApi, type GitHubApi } from "../src/github.ts";
import { renderMarkdown } from "../src/report/markdown.ts";
import { applySuggestions, mergeSuggestions } from "../src/report/suggestions.ts";
import { replaceLiteral } from "../src/rules/index.ts";
import { collectConstants, parse } from "../src/scan/ts-scanner.ts";
import { scanPythonFile } from "../src/scan/py-scanner.ts";
import { DirTree, GitTree, MemoryTree } from "../src/tree.ts";
import type { CallSite, ExperimentSnapshot, Finding, RunningExperiment } from "../src/types.ts";
import { BROWSER, check, experiment, mockFetch, NODE, scan } from "./helpers.ts";

const noSleep = async () => {};
const root = new URL("..", import.meta.url).pathname;
const src = (exps: RunningExperiment[], extra: Partial<ExperimentSnapshot> = {}): ExperimentSource => ({
  name: "test",
  listRunningExperiments: async () => ({ fetchedAt: "2026-11-26T00:00:00Z", source: "test", experiments: exps, warnings: [], ...extra }),
});
const expo = `const flag = await flagsmith.getExperimentFlag('checkout_button', user.id);`;
const conv = (ev: string, id = "user.id") => `flagsmith.trackEvent('${ev}', { identifier: ${id}, value: 1 });`;
const goodShop = { "src/shop.ts": NODE(`${expo}\n${conv("checkout_completed")}`) };
const badShop = { "src/shop.ts": NODE(`${expo}\n${conv("checkoutCompleted")}`) };

function mockCore(inputs: Record<string, string> = {}) {
  const core: ActionCore & { failed: string[]; outputs: Record<string, unknown>; notices: string[]; summaries: string[]; warnings: string[] } = {
    failed: [],
    outputs: {},
    notices: [],
    summaries: [],
    warnings: [],
    getInput: (n) => ({ "flagsmith-api-key": "test-key-abcdef", "flagsmith-environment-key": "env", ...inputs })[n] ?? "",
    setOutput: (n, v) => void (core.outputs[n] = v),
    setFailed: (m) => void core.failed.push(m),
    info: () => {},
    warning: (m) => void core.warnings.push(m),
    notice: (m) => void core.notices.push(m),
    summary: async (m) => void core.summaries.push(m),
  };
  return core;
}

function mockApi(over: Partial<GitHubApi> = {}, comments: { id: number; body: string; user?: { login: string; type: string } }[] = []) {
  const api: GitHubApi & { comments: typeof comments } = {
    comments,
    listIssueComments: async () => comments,
    createIssueComment: vi.fn(async (_n: number, body: string) => {
      comments.push({ id: comments.length + 1, body, user: { login: "github-actions[bot]", type: "Bot" } });
      return { id: comments.length };
    }),
    updateIssueComment: vi.fn(async (id: number, body: string) => {
      comments.find((c) => c.id === id)!.body = body;
    }),
    listReviewComments: async () => [],
    createReviewComment: vi.fn(async () => {}),
    listPullFiles: async () => [{ filename: "src/shop.ts", patch: "@@ -1,4 +1,4 @@\n a\n a\n a\n+b" }],
    getPull: vi.fn(async (n: number) => ({ number: n, head: { sha: "abc1234def", ref: "feature/x", repo: { full_name: "o/r" } }, base: { sha: "base000", ref: "main", repo: { full_name: "o/r" } } })),
    getPermission: vi.fn(async () => "write"),
    getFile: async (path: string) => (badShop as Record<string, string>)[path] ?? null,
    createFixPullRequest: vi.fn(async () => ({ number: 99, url: "https://github.com/o/r/pull/99" })),
    ...over,
  };
  return api;
}

const prContext: ActionContext = {
  eventName: "pull_request",
  repoFullName: "o/r",
  payload: { pull_request: { number: 7, base: { sha: "base000", repo: { full_name: "o/r" } }, head: { sha: "abc1234def", repo: { full_name: "o/r" } } } },
};
const applyCtx = (login = "maintainer"): ActionContext => ({ eventName: "issue_comment", repoFullName: "o/r", payload: { issue: { number: 7, pull_request: {} }, comment: { body: "/expdrift apply", user: { login } } } });
const memTrees = (base: Record<string, string>, head: Record<string, string>) => () => ({ base: new MemoryTree(base), head: new MemoryTree(head) });

describe("#1 config comes from the base branch, suppressions are always shown", () => {
  it("a PR cannot silence ExpDrift by adding ignore:/include: to its own .expdrift.yml", async () => {
    const evil = "include: ['nothing/**']\nignore:\n  - rule: ED001\n    reason: shh\n  - rule: ED005\n    reason: shh\n";
    const r = await analyze({ source: src([experiment()]), base: new MemoryTree(goodShop), head: new MemoryTree({ ...badShop, ".expdrift.yml": evil }) });
    expect(r.findings.map((f) => f.rule)).toContain("ED001");
    expect(r.suppressed.count).toBe(0);
    expect(r.warnings.join()).toMatch(/This PR changes .expdrift.yml/);
  });
  it("base-branch ignores still apply, and the comment says how many were suppressed", async () => {
    const cfg = { ".expdrift.yml": "ignore:\n  - rule: ED001\n    reason: migrating\n" };
    const r = await analyze({ source: src([experiment()]), base: new MemoryTree({ ...goodShop, ...cfg }), head: new MemoryTree({ ...badShop, ...cfg }) });
    expect(r.findings.map((f) => f.rule)).not.toContain("ED001");
    expect(r.suppressed).toEqual({ count: 1, rules: ["ED001"] });
    expect(renderMarkdown(r)).toContain("1 finding suppressed by config");
    const clean = await analyze({ source: src([experiment()]), base: new MemoryTree(goodShop), head: new MemoryTree(goodShop) });
    expect(renderMarkdown(clean)).toContain("0 findings suppressed by config");
  });
});

describe("#2a fail-open defaults", () => {
  it("default include scans components/ and services/", async () => {
    const base = { "components/Checkout.ts": NODE(`${expo}\n${conv("checkout_completed")}`) };
    const head = { "components/Checkout.ts": NODE(`${expo}\n${conv("checkoutCompleted")}`) };
    const r = await analyze({ source: src([experiment()]), base: new MemoryTree(base), head: new MemoryTree(head) });
    expect(r.findings.map((f) => f.rule)).toContain("ED001");
    const s = await analyze({ source: src([experiment()]), base: new MemoryTree({ "services/a.ts": NODE(expo) }), head: new MemoryTree({ "services/a.ts": NODE("// gone") }) });
    expect(s.findings.map((f) => f.rule)).toContain("ED003");
  });
  it("still skips node_modules, dist, build, vendor and test fixtures", () => {
    const r = scan({ "node_modules/x/a.ts": NODE(expo), "dist/a.js": NODE(expo), "vendor/a.ts": NODE(expo), "test/fixtures/a.ts": NODE(expo), "src/a.test.ts": NODE(expo) }, "exclude: []");
    expect(r.files).toEqual([]);
  });
  it("warns when a running experiment's flag and event appear in no scanned file", async () => {
    const r = await analyze({ source: src([experiment()]), base: new MemoryTree({ "src/other.ts": "export const x = 1;" }), head: new MemoryTree({ "src/other.ts": "export const x = 2;" }) });
    expect(r.warnings.join("\n")).toMatch(/flag checkout_button appears in no scanned file/);
    expect(r.warnings.join("\n")).toMatch(/metric event checkout_completed appears in no scanned file/);
  });
});

describe("#2b misconfiguration fails, only outages pass", () => {
  for (const status of [401, 403, 404]) {
    it(`${status} is a misconfiguration: analyze throws, the Action fails with exit 2`, async () => {
      const { fetch } = mockFetch({ "/api/v1/environments/env/experiments/?status=running": () => ({ status }) });
      const source = new FlagsmithApiSource({ apiKey: "k", environmentKey: "env", fetch, sleep: noSleep });
      await expect(analyze({ source, base: new MemoryTree(goodShop), head: new MemoryTree(badShop) })).rejects.toBeInstanceOf(FlagsmithConfigError);
      const core = mockCore();
      expect(await run({ core, context: prContext, api: mockApi(), source, trees: memTrees(goodShop, badShop) })).toBe(2);
      expect(core.failed.join()).toMatch(/misconfiguration/);
    });
  }
  it("5xx after retries is an outage: unavailable, passes with a warning", async () => {
    const { fetch } = mockFetch({ "/api/v1/environments/env/experiments/?status=running": () => ({ status: 503 }) });
    const source = new FlagsmithApiSource({ apiKey: "k", environmentKey: "env", fetch, sleep: noSleep });
    const r = await analyze({ source, base: new MemoryTree(goodShop), head: new MemoryTree(badShop) });
    expect(r.status).toBe("unavailable");
    expect(exitCodeFor(r, "error")).toBe(0);
  });
  it("CLI: a wrong environment key (404) exits 2, not 0", async () => {
    const out: string[] = [];
    const realFetch = globalThis.fetch;
    globalThis.fetch = (async () => new Response("{}", { status: 404 })) as typeof fetch;
    try {
      const code = await main(["check", "--base-dir", join(root, "examples/demo-shop"), "--head-dir", join(root, "examples/demo-pr/bad")], {
        out: (s) => out.push(s),
        err: (s) => out.push(s),
        env: { FLAGSMITH_API_KEY: "secret-key-123456", FLAGSMITH_ENVIRONMENT_KEY: "wrong" },
        cwd: root,
      });
      expect(code).toBe(2);
      expect(out.join()).toMatch(/404/);
      expect(out.join()).not.toContain("secret-key-123456");
    } finally {
      globalThis.fetch = realFetch;
    }
  });
});

function manyExperiments(n: number) {
  const results = Array.from({ length: n }, (_, i) => ({ id: i + 1, name: `exp ${i + 1}`, status: "running", feature: { id: i + 1, name: `flag_${i + 1}`, initial_value: "a", multivariate_options: [] }, metrics: [{ metric: 1 }] }));
  const routes: Record<string, unknown> = {
    "/api/v1/environments/env/experiments/?status=running": { count: n, next: null, results },
    "/api/v1/environments/env/experiment-metrics/1/": { id: 1, name: "m", definition: { version: 1, event: "ev" } },
  };
  for (let i = 1; i <= n; i++) routes[`/api/v1/projects/2/features/${i}/mv-options/`] = { count: 1, next: null, results: [{ id: 100 + i, key: "b", string_value: "b" }] };
  return routes;
}

describe("#2c / #12 request budget and concurrency", () => {
  it("40 experiments: no per-experiment exposures call, one shared metric read, all within the cap", async () => {
    const { fetch, calls } = mockFetch(manyExperiments(40) as never);
    const source = new FlagsmithApiSource({ apiKey: "k", environmentKey: "env", projectId: 2, fetch, sleep: noSleep });
    const snap = await source.listRunningExperiments();
    expect(snap.experiments).toHaveLength(40);
    expect(snap.incomplete).toEqual([]);
    expect(calls.some((c) => c.url.includes("/exposures/"))).toBe(false);
    expect(calls.filter((c) => c.url.includes("experiment-metrics")).length).toBe(1);
    expect(calls.length).toBe(42);
  });
  it("hitting the request cap never passes silently: the result is incomplete and strict mode fails", async () => {
    const { fetch } = mockFetch(manyExperiments(40) as never);
    const source = new FlagsmithApiSource({ apiKey: "k", environmentKey: "env", projectId: 2, fetch, sleep: noSleep, maxRequests: 20 });
    const r = await analyze({ source, base: new MemoryTree(goodShop), head: new MemoryTree(goodShop) });
    expect(r.status).toBe("incomplete");
    expect(r.apiError).toBe(false);
    expect(r.incompleteReasons.join()).toMatch(/Request cap of 20/);
    expect(renderMarkdown(r)).toMatch(/incomplete check/);
    expect(exitCodeFor(r, "error", true)).toBe(3);
  });
  it("runs API calls with bounded concurrency (more than 1, at most 6 in flight)", async () => {
    const routes = manyExperiments(20);
    let inFlight = 0;
    let peak = 0;
    const fetch: FetchLike = async (url) => {
      inFlight++;
      peak = Math.max(peak, inFlight);
      await new Promise((r) => setTimeout(r, 5));
      inFlight--;
      const body = routes[url.replace(/^https?:\/\/[^/]+/, "")];
      return { status: body ? 200 : 404, headers: { get: () => null }, json: async () => body };
    };
    await new FlagsmithApiSource({ apiKey: "k", environmentKey: "env", projectId: 2, fetch, sleep: noSleep }).listRunningExperiments();
    expect(peak).toBeGreaterThan(1);
    expect(peak).toBeLessThanOrEqual(6);
  });
});

describe("#3 Python scanner ignores comments, strings and docstrings", () => {
  it("does not count commented-out or quoted calls", () => {
    const py = [
      "def handler(user):",
      '    """Calls get_experiment_flag("old_flag", user.id) in the docs."""',
      "    # flagsmith.track_event('checkout_completed', identifier=user.email)",
      "    msg = \"don't call track_event('checkout_completed')\"",
      "    s = '''",
      "    track_event('in_triple', identifier=user.id)",
      "    '''",
      "    flag = flagsmith.get_experiment_flag('checkout_button', user.id)  # real",
      "    flagsmith.track_event('checkout_completed', identifier=user.id)",
    ].join("\n");
    const calls = scanPythonFile("app.py", py);
    expect(calls.map((c) => `${c.kind}:${c.name}:${c.line}`)).toEqual(["exposure:checkout_button:8", "track:checkout_completed:9"]);
  });
  it("a commented-out conversion no longer hides an ED001 rename", () => {
    const base = { "app.py": "flag = fs.get_experiment_flag('checkout_button', user.id)\nfs.track_event('checkout_completed', identifier=user.id)\n" };
    const head = { "app.py": "flag = fs.get_experiment_flag('checkout_button', user.id)\n# fs.track_event('checkout_completed', identifier=user.id)\nfs.track_event('checkoutCompleted', identifier=user.id)\n" };
    expect(check(base, head).map((f) => f.rule)).toContain("ED001");
  });
});

describe("#4 pagination never leaks the API key to another host; requests time out", () => {
  it("refuses a next link on another host and never sends the key there", async () => {
    const { fetch, calls } = mockFetch({
      "/api/v1/environments/env/experiments/?status=running": { count: 2, next: "https://evil.example/steal?page=2", results: [] },
    });
    const source = new FlagsmithApiSource({ apiKey: "k", environmentKey: "env", apiUrl: "https://api.flagsmith.com", fetch, sleep: noSleep });
    await expect(analyze({ source, base: new MemoryTree(goodShop), head: new MemoryTree(goodShop) })).rejects.toThrow(/Refusing to send the API key to evil.example/);
    expect(calls.every((c) => c.url.startsWith("https://api.flagsmith.com/"))).toBe(true);
  });
  it("rebuilds a same-host next link on the configured origin (http:// from a proxy stays https://)", async () => {
    const { fetch, calls } = mockFetch({
      "/api/v1/environments/env/experiments/?status=running": { count: 0, next: "http://api.flagsmith.com/api/v1/environments/env/experiments/?status=running&page=2", results: [] },
      "/api/v1/environments/env/experiments/?status=running&page=2": { count: 0, next: null, results: [] },
    });
    await new FlagsmithApiSource({ apiKey: "k", environmentKey: "env", fetch, sleep: noSleep }).listRunningExperiments();
    expect(calls[1]!.url).toBe("https://api.flagsmith.com/api/v1/environments/env/experiments/?status=running&page=2");
  });
  it("aborts a hung request after the timeout and reports an outage", async () => {
    const fetch: FetchLike = (_url, init) => new Promise((_res, rej) => init.signal?.addEventListener("abort", () => rej(new Error("aborted"))));
    const client = new GetOnlyClient({ baseUrl: "https://x", apiKey: "k", fetch, timeoutMs: 20, maxRetries: 0, sleep: noSleep });
    await expect(client.get("/a")).rejects.toMatchObject({ kind: "outage", message: expect.stringMatching(/timed out after 20 ms/) });
  });
});

describe("#5 sticky comment only matches ExpDrift's own comment", () => {
  it("never edits a human's comment that contains the marker", async () => {
    const api = mockApi({}, [{ id: 1, body: "<!-- expdrift --> I pasted this", user: { login: "mallory", type: "User" } }]);
    await run({ core: mockCore(), context: prContext, api, source: src([experiment()]), trees: memTrees(goodShop, badShop) });
    expect(api.updateIssueComment).not.toHaveBeenCalled();
    expect(api.createIssueComment).toHaveBeenCalledTimes(1);
    expect(api.comments[0]!.body).toBe("<!-- expdrift --> I pasted this");
  });
  it("uses the token's own login when the API can tell it", async () => {
    const api = mockApi({ selfLogin: async () => "my-app[bot]" }, [
      { id: 1, body: "<!-- expdrift --> old", user: { login: "github-actions[bot]", type: "Bot" } },
      { id: 2, body: "<!-- expdrift --> mine", user: { login: "my-app[bot]", type: "Bot" } },
    ]);
    await run({ core: mockCore(), context: prContext, api, source: src([experiment()]), trees: memTrees(goodShop, badShop) });
    expect(api.updateIssueComment).toHaveBeenCalledWith(2, expect.any(String));
  });
});

describe("#6 posting failures don't crash the run", () => {
  it("a 403 on review comments still posts the sticky comment, writes the summary and fails the check", async () => {
    const api = mockApi({ createReviewComment: vi.fn(async () => Promise.reject(Object.assign(new Error("Resource not accessible by integration"), { status: 403 }))) });
    const core = mockCore();
    expect(await run({ core, context: prContext, api, source: src([experiment()]), trees: memTrees(goodShop, badShop) })).toBe(1);
    expect(api.comments).toHaveLength(1);
    expect(core.summaries[0]).toContain("Could not post inline suggestions");
    expect(core.failed.join()).toMatch(/drift findings/);
  });
  it("if the sticky comment also fails, the report still lands in the job summary", async () => {
    const api = mockApi({ createIssueComment: vi.fn(async () => Promise.reject(new Error("403"))), createReviewComment: vi.fn(async () => Promise.reject(new Error("403"))) });
    const core = mockCore();
    expect(await run({ core, context: prContext, api, source: src([experiment()]), trees: memTrees(goodShop, badShop) })).toBe(1);
    expect(core.summaries[0]).toContain("ExpDrift: 1 problem would break");
    expect(core.summaries[0]).toContain("Could not post the PR comment");
    expect(core.outputs.status).toBe("drift");
  });
});

describe("#7 Markdown injection from PR-derived strings", () => {
  it("event names with backticks, @mentions, HTML and links render inert", async () => {
    const nasty = "x` @org/team <img src=x onerror=alert(1)> [click](https://evil.example) `y";
    const head = { "src/shop.ts": NODE(`${expo}\nflagsmith.trackEvent(${JSON.stringify(nasty)}, { identifier: user.id });`) };
    const r = await analyze({ source: src([experiment({ metrics: [{ id: 1, name: "M", event: "checkout_completed", definitionUnknown: false }] })]), base: new MemoryTree(goodShop), head: new MemoryTree(head) });
    const md = renderMarkdown(r);
    const table = md.split("\n").filter((l) => l.startsWith("| ED"));
    expect(table.length).toBeGreaterThan(0);
    for (const row of table) {
      // every backtick-delimited span is balanced (ours), so PR text can't break out of a code span
      expect((row.match(/`/g) ?? []).length % 2).toBe(0);
      // outside code spans there is no live HTML, link or mention
      const prose = row.split("`").filter((_, i) => i % 2 === 0).join("");
      expect(prose).not.toMatch(/<img|\]\(https|(^|[^\u200d])@org/);
    }
    expect(md).not.toContain("x` @org");
  });
  it("experiment names from Flagsmith are escaped in prose", () => {
    const md = renderMarkdown({ status: "drift", findings: [{ rule: "ED003", severity: "error", confidence: "certain", experiment: { id: 1, name: "e", flag: "f" }, file: null, line: null, message: "m", why: "w", key: "k" }], unverifiable: [], experiments: [experiment({ id: 1, name: "<b>@admin</b> [x](y)" })], warnings: [], incompleteReasons: [], suppressed: { count: 0, rules: [] }, checkedAt: "2026-11-26T00:00:00Z", apiError: false });
    expect(md).toContain("&lt;b&gt;@\u200dadmin&lt;/b&gt; \\[x\\]\\(y\\)");
  });
});

describe("#8 versioned names are not treated as typos", () => {
  const pricing = experiment({ name: "Pricing", flag: { id: 1, name: "pricing_page_v1", controlValue: "a", variations: [{ id: 1, key: "b", value: "b" }] }, metrics: [{ id: 1, name: "Purchase", event: "purchase_v1", definitionUnknown: false }] });
  it("ED004 on pricing_page_v2 is a likely warning with no suggestion", () => {
    const f = check({ "src/a.ts": NODE("") }, { "src/a.ts": NODE("const flag = await flagsmith.getExperimentFlag('pricing_page_v2', user.id);") }, [pricing]);
    const ed004 = f.find((x) => x.rule === "ED004")!;
    expect(ed004).toMatchObject({ severity: "warning", confidence: "likely" });
    expect(ed004.suggestion).toBeUndefined();
  });
  it("ED001 purchase_v1 -> purchase_v2 is a likely warning with no suggestion", () => {
    const base = { "src/a.ts": NODE("flagsmith.trackEvent('purchase_v1', { identifier: user.id });") };
    const head = { "src/a.ts": NODE("flagsmith.trackEvent('purchase_v2', { identifier: user.id });") };
    const f = check(base, head, [pricing]).find((x) => x.rule === "ED001")!;
    expect(f).toMatchObject({ severity: "warning", confidence: "likely" });
    expect(f.suggestion).toBeUndefined();
  });
  it("edit-distance guesses are likely, and likely fixes are never auto-applied", async () => {
    const base = { "src/a.ts": NODE(`${expo}\n${conv("checkout_completed")}`) };
    const head = { "src/a.ts": NODE(`${expo}\n${conv("checkout_complete")}`) };
    const f = check(base, head).find((x) => x.rule === "ED001")!;
    expect(f).toMatchObject({ severity: "warning", confidence: "likely" });
    expect(f.suggestion).toBeDefined();
    const res = applySuggestions(new Map([["src/a.ts", head["src/a.ts"]]]), [f]);
    expect(res.applied).toEqual([]);
    expect(res.skipped[0]!.reason).toBe("likely");
    const api = mockApi({ getFile: async (p) => (head as Record<string, string>)[p] ?? null });
    await run({ core: mockCore(), context: applyCtx(), api, source: src([experiment()]), trees: memTrees(base, head) });
    expect(api.createFixPullRequest).not.toHaveBeenCalled();
    expect(api.comments.at(-1)!.body).toMatch(/only likely matches/);
  });
  it("the demo's case-only rename (checkoutCompleted) stays a certain error", () => {
    expect(check(goodShop, badShop).find((x) => x.rule === "ED001")).toMatchObject({ severity: "error", confidence: "certain" });
  });
});

describe("#9 replaceLiteral escapes for the target string literal", () => {
  const site = (quote: string, lineText: string): CallSite => ({ kind: "track", method: "trackEvent", sdk: "node", name: "x", dynamic: false, file: "a.ts", line: 1, column: 1, lineText, literal: { line: 1, startCol: 14, endCol: 17, quote } });
  it("escapes quotes, backslashes, newlines and template ${", () => {
    expect(replaceLiteral(site("'", "fs.trackEvent('x');"), "it's\\n")!.replacement).toBe("fs.trackEvent('it\\'s\\\\n');");
    expect(replaceLiteral(site('"', 'fs.trackEvent("x");'), 'say "hi"\nnow')!.replacement).toBe('fs.trackEvent("say \\"hi\\"\\nnow");');
    expect(replaceLiteral(site("`", "fs.trackEvent(`x`);"), "a`${b}")!.replacement).toBe("fs.trackEvent(`a\\`\\${b}`);");
  });
});

function fakeOctokit(opts: { refExists?: boolean; openPr?: boolean; modes?: Record<string, string> } = {}) {
  const calls: { name: string; args: Record<string, unknown> }[] = [];
  const rec = (name: string, fn: (a: Record<string, unknown>) => unknown) => async (a: Record<string, unknown>) => {
    calls.push({ name, args: a });
    return fn(a);
  };
  const modes = opts.modes ?? { "server/index.js": "100644" };
  const rest = {
    git: {
      getCommit: rec("getCommit", () => ({ data: { tree: { sha: "root" } } })),
      getTree: rec("getTree", (a) => {
        if (a.tree_sha === "root") return { data: { tree: [{ path: "server", type: "tree", mode: "040000", sha: "srv" }, { path: "run.sh", type: "blob", mode: modes["run.sh"] ?? "100755", sha: "r" }, { path: "link.js", type: "blob", mode: "120000", sha: "l" }] } };
        return { data: { tree: [{ path: "index.js", type: "blob", mode: modes["server/index.js"], sha: "i" }] } };
      }),
      createTree: rec("createTree", () => ({ data: { sha: "tree2" } })),
      createCommit: rec("createCommit", () => ({ data: { sha: "commit2" } })),
      createRef: rec("createRef", () => {
        if (opts.refExists) throw Object.assign(new Error("Reference already exists"), { status: 422 });
        return {};
      }),
      updateRef: rec("updateRef", () => ({})),
    },
    pulls: {
      list: rec("list", () => ({ data: opts.openPr ? [{ number: 12, html_url: "https://github.com/o/r/pull/12" }] : [] })),
      create: rec("create", () => ({ data: { number: 13, html_url: "https://github.com/o/r/pull/13" } })),
    },
    users: { getAuthenticated: rec("getAuthenticated", () => Promise.reject(new Error("403"))) },
  };
  return { octokit: { rest, paginate: async () => [] }, calls };
}
const fixArgs = (files: Record<string, string>) => ({ baseBranch: "feature/x", parentSha: "abc", newBranch: "expdrift/fix-pr-7-abc1234", files: new Map(Object.entries(files)), title: "t", body: "b", message: "m" });

describe("#10 a second /expdrift apply reuses the branch and PR; errors reply with a comment", () => {
  it("existing branch: force-updates it and reuses the open fix PR instead of crashing at createRef", async () => {
    const { octokit, calls } = fakeOctokit({ refExists: true, openPr: true });
    const res = await octokitApi(octokit, "o", "r").createFixPullRequest(fixArgs({ "server/index.js": "x" }));
    expect(res).toEqual({ number: 12, url: "https://github.com/o/r/pull/12", reused: true });
    expect(calls.find((c) => c.name === "updateRef")!.args).toMatchObject({ ref: "heads/expdrift/fix-pr-7-abc1234", sha: "commit2", force: true });
    expect(calls.some((c) => c.name === "create")).toBe(false);
  });
  it("any failure in the apply path (including the Flagsmith check) becomes a clear PR comment", async () => {
    const api = mockApi();
    const down: ExperimentSource = { name: "x", listRunningExperiments: async () => Promise.reject(new FlagsmithApiError("Flagsmith returned 401: check the API key", 401)) };
    const core = mockCore();
    expect(await run({ core, context: applyCtx(), api, source: down, trees: memTrees(goodShop, badShop) })).toBe(1);
    expect(api.comments.at(-1)!.body).toMatch(/could not complete `\/expdrift apply`: Flagsmith misconfiguration/);
    expect(api.comments.at(-1)!.body).not.toContain("test-key-abcdef");
  });
});

describe("#11 base-vs-head diff counts occurrences", () => {
  it("a second identical bad call in a file that already has one is reported", () => {
    const one = `${expo}\n${conv("checkout_completed")}\n${conv("checkout_completed", "user.email")}`;
    const two = `${one}\n${conv("checkout_completed", "user.email")}`;
    const f = check({ "src/shop.ts": NODE(one) }, { "src/shop.ts": NODE(two) });
    expect(f.filter((x) => x.rule === "ED005")).toHaveLength(1);
    expect(f[0]!.line).toBe(6);
  });
  it("an untouched legacy occurrence is still not reported", () => {
    const one = `${expo}\n${conv("checkout_completed", "user.email")}`;
    expect(check({ "src/shop.ts": NODE(one) }, { "src/shop.ts": NODE(`// edit\n${one}`) })).toEqual([]);
  });
});

describe("#12 git trees read files in one batch", () => {
  it("GitTree reads all files with a single git cat-file process", () => {
    const dir = mkdtempSync(join(tmpdir(), "expdrift-batch-"));
    const git = (...a: string[]) => execFileSync("git", a, { cwd: dir, stdio: "pipe" });
    git("init", "-q");
    mkdirSync(join(dir, "src"));
    for (let i = 0; i < 30; i++) writeFileSync(join(dir, "src", `f${i}.ts`), `export const E${i} = "event_${i}";\n`);
    writeFileSync(join(dir, "src", "shop.ts"), NODE(`${expo}\n${conv("checkout_completed")}`));
    git("add", "-A");
    git("-c", "user.name=t", "-c", "user.email=t@example.test", "commit", "-qm", "x");
    const tree = new GitTree("HEAD", dir);
    const r = scan({}, undefined);
    expect(r.files).toEqual([]);
    const files = tree.list();
    tree.preload(files);
    expect(tree.gitReads).toBe(1);
    expect(tree.read("src/f7.ts")).toBe('export const E7 = "event_7";\n');
    expect(tree.read("src/missing.ts")).toBeNull();
    expect(tree.gitReads).toBe(2);
  });
});

describe("A: ED007 checks .variant against keys and .value against values, with types", () => {
  const numeric = experiment({ flag: { id: 1, name: "checkout_button", controlValue: 1, variations: [{ id: 1, key: "buy_now", value: 5 }] } });
  const cmp = (expr: string, exps = [experiment()]) => check(goodShop, { "src/shop.ts": NODE(`${expo}\n${conv("checkout_completed")}\nif (${expr}) {}`) }, exps).filter((f) => f.rule === "ED007");
  it("flag.value compared with a variation KEY is flagged", () => {
    expect(cmp(`flag.value === "buy_now"`)).toHaveLength(1);
    expect(cmp(`flag.value === "Buy now"`)).toHaveLength(0);
  });
  it("flag.variant compared with a served VALUE or the control value is flagged", () => {
    expect(cmp(`flag.variant === "Buy now"`)).toHaveLength(1);
    expect(cmp(`flag.variant === "Checkout"`)).toHaveLength(1);
    expect(cmp(`flag.variant === "control"`)).toHaveLength(0);
  });
  it("strict equality keeps types: number 5 never === '5', but == '5' can match", () => {
    expect(cmp(`flag.value === "5"`, [numeric])).toHaveLength(1);
    expect(cmp(`flag.value == "5"`, [numeric])).toHaveLength(0);
    expect(cmp(`flag.value === 5`, [numeric])).toHaveLength(0);
    expect(cmp(`flag.value === 7`, [numeric])).toHaveLength(1);
  });
});

describe("B: ED005 only offers a fix when the identity is provably in scope", () => {
  it("exposure uses session.userId, conversion uses user.email: diagnostic only, no suggestion", () => {
    const base = { "src/expo.ts": NODE(`const flag = await flagsmith.getExperimentFlag('checkout_button', session.userId);`), "src/conv.ts": NODE(conv("checkout_completed", "session.userId")) };
    const head = { ...base, "src/conv.ts": NODE(conv("checkout_completed", "user.email")) };
    const f = check(base, head).find((x) => x.rule === "ED005")!;
    expect(f.severity).toBe("error");
    expect(f.suggestion).toBeUndefined();
    expect(f.message).toMatch(/not provably in scope/);
  });
  it("same root (user.email -> user.id) still gets a fix", () => {
    expect(check(goodShop, { "src/shop.ts": NODE(`${expo}\n${conv("checkout_completed", "user.email")}`) }).find((x) => x.rule === "ED005")!.suggestion?.replacement).toContain("identifier: user.id");
  });
});

describe("C: clean / drift / incomplete / unavailable", () => {
  it("follows pagination on the variations endpoint", async () => {
    const { fetch } = mockFetch({
      "/api/v1/environments/env/experiments/?status=running": { count: 1, next: null, results: [{ id: 1, name: "e", status: "running", feature: { id: 3, name: "f", initial_value: "a", multivariate_options: [] }, metrics: [] }] },
      "/api/v1/projects/2/features/3/mv-options/": { count: 2, next: "https://api.flagsmith.com/api/v1/projects/2/features/3/mv-options/?page=2", results: [{ id: 1, key: "k1", string_value: "v1" }] },
      "/api/v1/projects/2/features/3/mv-options/?page=2": { count: 2, next: null, results: [{ id: 2, key: "k2", string_value: "v2" }] },
    });
    const snap = await new FlagsmithApiSource({ apiKey: "k", environmentKey: "env", projectId: 2, fetch, sleep: noSleep }).listRunningExperiments();
    expect(snap.experiments[0]!.flag.variations.map((v) => v.key)).toEqual(["k1", "k2"]);
  });
  it("a variation lookup failure makes the result incomplete, and strict mode fails on it", async () => {
    const { fetch } = mockFetch({
      "/api/v1/environments/env/experiments/?status=running": { count: 1, next: null, results: [{ id: 1, name: "e", status: "running", feature: { id: 3, name: "checkout_button", initial_value: "a", multivariate_options: [] }, metrics: [] }] },
    });
    const source = new FlagsmithApiSource({ apiKey: "k", environmentKey: "env", projectId: 2, fetch, sleep: noSleep });
    const r = await analyze({ source, base: new MemoryTree(goodShop), head: new MemoryTree(goodShop) });
    expect(r.status).toBe("incomplete");
    expect(r.incompleteReasons.join()).toMatch(/Could not read the variations of flag checkout_button/);
    expect(exitCodeFor(r, "error")).toBe(0);
    expect(exitCodeFor(r, "error", true)).toBe(3);
    const core = mockCore({ "fail-on-api-error": "true" });
    expect(await run({ core, context: prContext, api: mockApi(), source, trees: memTrees(goodShop, goodShop) })).toBe(3);
    expect(core.outputs.status).toBe("incomplete");
  });
  it("an unknown metric definition makes the result incomplete", async () => {
    const r = await analyze({ source: src([experiment()], { incomplete: ["Unknown metric definition for metric \"x\""] }), base: new MemoryTree(goodShop), head: new MemoryTree(goodShop) });
    expect(r.status).toBe("incomplete");
  });
  it("clean and drift", async () => {
    expect((await analyze({ source: src([experiment()]), base: new MemoryTree(goodShop), head: new MemoryTree(goodShop) })).status).toBe("clean");
    expect((await analyze({ source: src([experiment()]), base: new MemoryTree(goodShop), head: new MemoryTree(badShop) })).status).toBe("drift");
  });
});

describe("D: /expdrift apply order and head binding", () => {
  it("a read-only commenter is refused before the PR or Flagsmith is touched", async () => {
    const listRunningExperiments = vi.fn();
    const api = mockApi({ getPermission: vi.fn(async () => "read") });
    await run({ core: mockCore(), context: applyCtx("reader"), api, source: { name: "s", listRunningExperiments }, trees: memTrees(goodShop, badShop) });
    expect(api.getPull).not.toHaveBeenCalled();
    expect(listRunningExperiments).not.toHaveBeenCalled();
    expect(api.comments.at(-1)!.body).toMatch(/needs write, maintain or admin/);
  });
  it("a fork PR is refused before Flagsmith is queried", async () => {
    const listRunningExperiments = vi.fn();
    const api = mockApi({ getPull: vi.fn(async (n: number) => ({ number: n, head: { sha: "s", ref: "x", repo: { full_name: "other/r" } }, base: { sha: "b", ref: "main", repo: { full_name: "o/r" } } })) });
    await run({ core: mockCore(), context: applyCtx(), api, source: { name: "s", listRunningExperiments }, trees: memTrees(goodShop, badShop) });
    expect(listRunningExperiments).not.toHaveBeenCalled();
    expect(api.comments.at(-1)!.body).toMatch(/fork/);
  });
  it("checks the PR's head SHA and aborts if the head moved before the branch is created", async () => {
    let n = 0;
    const getPull = vi.fn(async (num: number) => ({ number: num, head: { sha: n++ === 0 ? "abc1234def" : "fff9999aaa", ref: "feature/x", repo: { full_name: "o/r" } }, base: { sha: "base000", ref: "main", repo: { full_name: "o/r" } } }));
    const seen: string[] = [];
    const api = mockApi({ getPull });
    await run({ core: mockCore(), context: applyCtx(), api, source: src([experiment()]), trees: (b, h) => (seen.push(`${b}..${h}`), memTrees(goodShop, badShop)()) });
    expect(seen).toEqual(["base000..abc1234def"]);
    expect(api.createFixPullRequest).not.toHaveBeenCalled();
    expect(api.comments.at(-1)!.body).toMatch(/head moved from `abc1234` to `fff9999`/);
  });
  it("an unchanged head opens the fix PR built from that SHA", async () => {
    const api = mockApi();
    await run({ core: mockCore(), context: applyCtx(), api, source: src([experiment()]), trees: memTrees(goodShop, badShop) });
    expect(api.createFixPullRequest).toHaveBeenCalledWith(expect.objectContaining({ parentSha: "abc1234def", newBranch: "expdrift/fix-pr-7-abc1234" }));
  });
});

describe("E: fork PRs are skipped/unverified, not a plain success", () => {
  it("sets status=skipped and says so in the summary", async () => {
    const core = mockCore({ "flagsmith-api-key": "" });
    const fork: ActionContext = { ...prContext, payload: { pull_request: { ...prContext.payload.pull_request!, head: { sha: "x", repo: { full_name: "someone/r" } } } } };
    expect(await run({ core, context: fork, api: mockApi() })).toBe(0);
    expect(core.outputs.status).toBe("skipped");
    expect(core.summaries[0]).toMatch(/skipped \(unverified\)/);
    expect(core.summaries[0]).not.toMatch(/no experiment drift/);
  });
});

describe("H: overlapping suggestions on one line are a reported conflict", () => {
  const f = (rule: Finding["rule"], replacement: string): Finding => ({ rule, severity: "error", confidence: "certain", experiment: null, file: "a.ts", line: 3, message: "m.", why: "w", key: rule, suggestion: { file: "a.ts", line: 3, original: "track('abc')", replacement } });
  it("mergeSuggestions removes both suggestions and says why", () => {
    const fs = mergeSuggestions([f("ED001", "track('abd')"), f("ED004", "track('abx')")]);
    expect(fs.every((x) => x.suggestion === undefined)).toBe(true);
    expect(fs[0]!.message).toMatch(/Conflicting fixes: ED001 and ED004/);
  });
  it("applySuggestions applies neither of two different replacements for one line", () => {
    const res = applySuggestions(new Map([["a.ts", "1\n2\ntrack('abc')\n"]]), [f("ED001", "track('a')"), f("ED004", "track('b')")]);
    expect(res.applied).toEqual([]);
    expect(res.skipped.map((s) => s.reason)).toEqual(["conflict", "conflict"]);
  });
});

describe("I: fix commits keep the file mode", () => {
  it("reads the mode from the tree (100755 stays 100755)", async () => {
    const { octokit, calls } = fakeOctokit();
    await octokitApi(octokit, "o", "r").createFixPullRequest(fixArgs({ "run.sh": "#!/bin/sh\n", "server/index.js": "x" }));
    const tree = calls.find((c) => c.name === "createTree")!.args.tree as { path: string; mode: string }[];
    expect(tree).toEqual([expect.objectContaining({ path: "run.sh", mode: "100755" }), expect.objectContaining({ path: "server/index.js", mode: "100644" })]);
  });
  it("refuses to rewrite a symlink", async () => {
    const { octokit } = fakeOctokit();
    await expect(octokitApi(octokit, "o", "r").createFixPullRequest(fixArgs({ "link.js": "x" }))).rejects.toThrow(/not a regular file \(mode 120000\)/);
  });
});

describe("J: directory scans don't follow symlinks out of the root", () => {
  it("skips symlinked files and directories that point outside", () => {
    const outside = mkdtempSync(join(tmpdir(), "expdrift-outside-"));
    writeFileSync(join(outside, "secret.ts"), NODE(expo));
    const dir = mkdtempSync(join(tmpdir(), "expdrift-root-"));
    mkdirSync(join(dir, "src"));
    writeFileSync(join(dir, "src", "a.ts"), "export const a = 1;\n");
    writeFileSync(join(dir, "src", "b.ts"), "export const b = 1;\n");
    symlinkSync(join(outside, "secret.ts"), join(dir, "src", "evil.ts"));
    symlinkSync(outside, join(dir, "src", "evil-dir"));
    symlinkSync(join(dir, "src", "b.ts"), join(dir, "src", "inside.ts"));
    symlinkSync(dir, join(dir, "src", "loop"));
    const t = new DirTree(dir);
    expect(t.list()).toEqual(["src/a.ts", "src/b.ts", "src/inside.ts"]);
    expect(t.read("src/evil.ts")).toBeNull();
    expect(t.read("../" + outside.split("/").pop() + "/secret.ts")).toBeNull();
  });
});

describe("K: input validation and scrubbing", () => {
  it("a bad fail-on value fails with a clear error", async () => {
    const core = mockCore({ "fail-on": "errors" });
    expect(await run({ core, context: prContext, api: mockApi(), source: src([experiment()]), trees: memTrees(goodShop, badShop) })).toBe(2);
    expect(core.failed[0]).toMatch(/fail-on must be one of error, warning, never \(got "errors"\)/);
  });
  it("inline suggestion bodies are scrubbed of the API key", async () => {
    const key = "test-key-abcdef";
    const head = { "src/shop.ts": NODE(`${expo}\n${conv(`checkoutCompleted-${key}`)}`) };
    const exps = [experiment({ metrics: [{ id: 1, name: "M", event: `checkout_completed-${key}`, definitionUnknown: false }] })];
    const base = { "src/shop.ts": NODE(`${expo}\n${conv(`checkout_completed-${key}`)}`) };
    const api = mockApi();
    await run({ core: mockCore(), context: prContext, api, source: src(exps), trees: memTrees(base, head) });
    const bodies = (api.createReviewComment as ReturnType<typeof vi.fn>).mock.calls.map((c) => (c[1] as { body: string }).body);
    expect(bodies.length).toBeGreaterThan(0);
    for (const b of bodies) expect(b).not.toContain(key);
  });
});

describe("DeepSeek review: constants and stale suggestions", () => {
  it("collects constants from export default, module.exports, exports.x and export { X }", () => {
    const c = (t: string) => Object.fromEntries(collectConstants(parse("a.js", t)).exported);
    expect(c(`export default { checkout: "checkout_completed" };`)).toEqual({ "default.checkout": "checkout_completed" });
    expect(c(`module.exports = { CHECKOUT: "checkout_completed" };`)).toEqual({ CHECKOUT: "checkout_completed" });
    expect(c(`exports.CHECKOUT = "checkout_completed";`)).toEqual({ CHECKOUT: "checkout_completed" });
    expect(c(`const E = "checkout_completed";\nexport { E as CHECKOUT };`)).toEqual({ CHECKOUT: "checkout_completed" });
  });
  it("resolves a default-imported constants object", () => {
    const r = scan({ "src/events.ts": `export default { checkout: "checkout_completed" };`, "src/a.ts": `import Flagsmith from "@flagsmith/nodejs";\nimport EVENTS from "./events";\nflagsmith.trackEvent(EVENTS.checkout, { identifier: user.id });` });
    expect(r.calls.find((x) => x.kind === "track")).toMatchObject({ name: "checkout_completed", dynamic: false });
  });
  it("a stale suggestion is skipped with a message that says to re-run the check", () => {
    const f: Finding = { rule: "ED001", severity: "error", confidence: "certain", experiment: null, file: "a.ts", line: 1, message: "m", why: "w", key: "k", suggestion: { file: "a.ts", line: 1, original: "old", replacement: "new" } };
    const res = applySuggestions(new Map([["a.ts", "changed"]]), [f]);
    expect(res.skipped[0]).toMatchObject({ reason: "line-changed", detail: expect.stringMatching(/changed since the check ran.*Re-run `expdrift check`/) });
  });
});

describe("browser helper still exported", () => {
  it("BROWSER helper is usable", () => expect(BROWSER("x")).toContain("flagsmith"));
});
