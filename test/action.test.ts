import { describe, expect, it, vi } from "vitest";
import { run, type ActionCore, type ActionContext } from "../src/action.ts";
import { OfflineSource } from "../src/flagsmith/offline.ts";
import { FlagsmithApiError, type ExperimentSource } from "../src/flagsmith/source.ts";
import type { GitHubApi } from "../src/github.ts";
import { commentableLines } from "../src/github.ts";
import { DirTree } from "../src/tree.ts";

const snapshot = new URL("./fixtures/flagsmith-snapshot.json", import.meta.url).pathname;
const shop = new URL("../examples/demo-shop", import.meta.url).pathname;
const bad = new URL("../examples/demo-pr/bad", import.meta.url).pathname;

function mockCore(inputs: Record<string, string> = {}) {
  const out: Record<string, unknown> = {};
  const core: ActionCore & { failed: string[]; outputs: Record<string, unknown>; notices: string[]; summaries: string[] } = {
    failed: [],
    outputs: out,
    notices: [],
    summaries: [],
    getInput: (n) => ({ "flagsmith-api-key": "test-key-abcdef", "flagsmith-environment-key": "env", ...inputs })[n] ?? "",
    setOutput: (n, v) => void (out[n] = v),
    setFailed: (m) => void core.failed.push(m),
    info: () => {},
    warning: () => {},
    notice: (m) => void core.notices.push(m),
    summary: async (m) => void core.summaries.push(m),
  };
  return core;
}

function mockApi(over: Partial<GitHubApi> = {}) {
  const comments: { id: number; body: string; user?: { login: string; type: string } }[] = [];
  const api: GitHubApi & { comments: typeof comments; review: unknown[]; fixPRs: unknown[] } = {
    comments,
    review: [],
    fixPRs: [],
    listIssueComments: async () => comments,
    createIssueComment: vi.fn(async (_n: number, body: string) => {
      comments.push({ id: comments.length + 1, body, user: { login: "github-actions[bot]", type: "Bot" } });
      return { id: comments.length };
    }),
    updateIssueComment: vi.fn(async (id: number, body: string) => {
      comments.find((c) => c.id === id)!.body = body;
    }),
    listReviewComments: async () => [],
    createReviewComment: vi.fn(async (_pr, args) => void api.review.push(args)),
    listPullFiles: async () => [{ filename: "server/index.js", patch: "@@ -20,10 +20,10 @@\n a\n a\n+b\n a\n a\n a\n a\n+c\n a\n a" }],
    getPull: async (n) => ({ number: n, head: { sha: "abc1234def", ref: "feature/rename", repo: { full_name: "o/r" } }, base: { sha: "base000", ref: "main", repo: { full_name: "o/r" } } }),
    getPermission: async () => "write",
    getFile: async (path) => new DirTree(bad).read(path),
    createFixPullRequest: vi.fn(async (args) => {
      api.fixPRs.push(args);
      return { number: 99, url: "https://github.com/o/r/pull/99" };
    }),
    ...over,
  };
  return api;
}

const prContext: ActionContext = {
  eventName: "pull_request",
  repoFullName: "o/r",
  payload: { pull_request: { number: 7, base: { sha: "base000", repo: { full_name: "o/r" } }, head: { sha: "abc1234def", repo: { full_name: "o/r" } } } },
};
const trees = () => ({ base: new DirTree(shop), head: new DirTree(bad) });
const source = new OfflineSource(snapshot);

describe("GitHub Action", () => {
  it("posts one sticky comment, then updates it instead of duplicating", async () => {
    const api = mockApi();
    const core = mockCore();
    expect(await run({ core, context: prContext, api, source, trees })).toBe(1);
    expect(await run({ core, context: prContext, api, source, trees })).toBe(1);
    expect(api.comments).toHaveLength(1);
    expect(api.createIssueComment).toHaveBeenCalledTimes(1);
    expect(api.updateIssueComment).toHaveBeenCalledTimes(1);
    expect(api.comments[0]!.body).toContain("<!-- expdrift -->");
    expect(api.comments[0]!.body).not.toMatch(/Api-Key|test-key-abcdef/);
    expect(core.outputs["errors-count"]).toBe(3);
  });

  it("sticky comment never includes Flagsmith keys, even when a dashboard URL contains the environment key", async () => {
    const envKey = "ser.v3_comment-test-key";
    const apiKey = "test-key-abcdef";
    const poisoned: ExperimentSource = {
      name: "poisoned",
      listRunningExperiments: async () => {
        const snap = await source.listRunningExperiments();
        return {
          ...snap,
          experiments: snap.experiments.map((e) => ({
            ...e,
            dashboardUrl: `https://app.flagsmith.com/project/2/environment/${envKey}/experiments/${e.id}`,
          })),
        };
      },
    };
    const api = mockApi();
    const core = mockCore({ "flagsmith-environment-key": envKey, "flagsmith-api-key": apiKey });
    expect(await run({ core, context: prContext, api, source: poisoned, trees })).toBe(1);
    const body = api.comments[0]!.body;
    expect(body).toContain("<!-- expdrift -->");
    expect(body).toContain("Checkout button test");
    expect(body).not.toContain(envKey);
    expect(body).not.toContain(apiKey);
    expect(body).not.toMatch(/\]\(https?:\/\/[^)]*environment\//);
  });

  it("posts inline suggestion blocks only on lines in the diff", async () => {
    const api = mockApi();
    await run({ core: mockCore(), context: prContext, api, source, trees });
    const posted = api.review as { line: number; body: string }[];
    expect(posted.map((p) => p.line).sort()).toEqual([22, 27]);
    expect(posted[0]!.body).toContain("```suggestion");
  });

  it("passes with a warning when Flagsmith is down", async () => {
    const down: ExperimentSource = { name: "down", listRunningExperiments: async () => Promise.reject(new FlagsmithApiError("Flagsmith unreachable: ECONNREFUSED", null)) };
    const api = mockApi();
    const core = mockCore();
    expect(await run({ core, context: prContext, api, source: down, trees })).toBe(0);
    expect(api.comments[0]!.body).toContain("could not reach Flagsmith");
  });

  it("fails on outage only when fail-on-api-error is true", async () => {
    const down: ExperimentSource = { name: "down", listRunningExperiments: async () => Promise.reject(new FlagsmithApiError("Flagsmith returned 503 after 4 attempts", 503)) };
    expect(await run({ core: mockCore({ "fail-on-api-error": "true" }), context: prContext, api: mockApi(), source: down, trees })).toBe(3);
  });

  it("exits cleanly on fork PRs without secrets", async () => {
    const core = mockCore({ "flagsmith-api-key": "" });
    const fork: ActionContext = { ...prContext, payload: { pull_request: { ...prContext.payload.pull_request!, head: { sha: "x", repo: { full_name: "someone/r" } } } } };
    expect(await run({ core, context: fork, api: mockApi() })).toBe(0);
    expect(core.notices[0]).toMatch(/fork PRs/);
  });
});

describe("/expdrift apply", () => {
  const ctx = (login: string): ActionContext => ({ eventName: "issue_comment", repoFullName: "o/r", payload: { issue: { number: 7, pull_request: {} }, comment: { body: "/expdrift apply", user: { login } } } });

  it("refuses a user with read permission", async () => {
    const api = mockApi({ getPermission: async () => "read" });
    await run({ core: mockCore(), context: ctx("reader"), api, source, trees });
    expect(api.createFixPullRequest).not.toHaveBeenCalled();
    expect(api.comments[0]!.body).toMatch(/needs write, maintain or admin/);
  });

  it("opens a separate fix PR against the PR head branch for a writer, never pushing to the PR branch", async () => {
    const api = mockApi();
    await run({ core: mockCore(), context: ctx("maintainer"), api, source, trees });
    expect(api.createFixPullRequest).toHaveBeenCalledTimes(1);
    const args = api.fixPRs[0] as { baseBranch: string; newBranch: string; parentSha: string; files: Map<string, string> };
    expect(args.baseBranch).toBe("feature/rename");
    expect(args.newBranch).toBe("expdrift/fix-pr-7-abc1234");
    expect(args.newBranch).not.toBe("feature/rename");
    expect(args.parentSha).toBe("abc1234def");
    const fixed = args.files.get("server/index.js")!;
    expect(fixed).toContain(`flagsmith.trackEvent("checkout_completed", { identifier: user.id, value: total });`);
    expect(fixed).toContain(`flag.variant === "buy_now"`);
    expect(api.comments.at(-1)!.body).toContain("#99");
  });

  it("ignores other comments", async () => {
    const api = mockApi();
    const c = ctx("x");
    c.payload.comment!.body = "looks good";
    await run({ core: mockCore(), context: c, api, source, trees });
    expect(api.comments).toHaveLength(0);
  });
});

describe("commentableLines", () => {
  it("returns right-side added line numbers", () => {
    expect([...commentableLines("@@ -1,3 +1,4 @@\n a\n-b\n+c\n+d\n e")]).toEqual([2, 3]);
  });
});
