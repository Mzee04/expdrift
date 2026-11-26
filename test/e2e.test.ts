import { execFileSync } from "node:child_process";
import { mkdtempSync, cpSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { main } from "../src/cli.ts";
import { renderMarkdown } from "../src/report/markdown.ts";
import { analyze } from "../src/engine.ts";
import { OfflineSource } from "../src/flagsmith/offline.ts";
import { DirTree, GitTree } from "../src/tree.ts";

const root = new URL("..", import.meta.url).pathname;
const snap = join(root, "test/fixtures/flagsmith-snapshot.json");
const shop = join(root, "examples/demo-shop");

async function cli(args: string[], cwd = root) {
  const out: string[] = [];
  const err: string[] = [];
  const code = await main(args, { out: (s) => out.push(s), err: (s) => err.push(s), env: {}, cwd });
  return { code, out: out.join("\n"), err: err.join("\n") };
}

describe("demo-shop end to end (offline snapshot)", () => {
  it("bad PR: exactly ED001 + ED005 on the renamed conversion and ED007 on the variant typo; exit 1", async () => {
    const r = await cli(["check", "--base-dir", shop, "--head-dir", join(root, "examples/demo-pr/bad"), "--offline", snap, "--format", "json"]);
    expect(r.code).toBe(1);
    const json = JSON.parse(r.out);
    expect(json.findings.map((f: { rule: string; file: string; line: number }) => `${f.rule} ${f.file}:${f.line}`)).toEqual([
      "ED001 server/index.js:27",
      "ED005 server/index.js:27",
      "ED007 server/index.js:22",
    ]);
  });

  it("good PR: exit 0", async () => {
    const r = await cli(["check", "--base-dir", shop, "--head-dir", join(root, "examples/demo-pr/good"), "--offline", snap]);
    expect(r.code).toBe(0);
    expect(r.out).toContain("no experiment drift");
  });

  it("markdown report has the marker, suggestion diff and footer, and no secrets", async () => {
    const report = await analyze({ source: new OfflineSource(snap), base: new DirTree(shop), head: new DirTree(join(root, "examples/demo-pr/bad")) });
    const md = renderMarkdown(report);
    expect(md.startsWith("<!-- expdrift -->\n## ExpDrift: 3 problems would break running experiments")).toBe(true);
    expect(md).toContain("Suggested fix for ED001 + ED005 at server/index.js:27");
    expect(md).toContain("ExpDrift changed nothing.");
    expect(md).not.toMatch(/Api-Key/);
  });

  it("rendered comments never contain a Flagsmith key, even when dashboardUrl includes one", async () => {
    const envKey = "ser.v3_comment-test-key";
    const apiKey = "org-admin-api-key-xyz";
    const report = await analyze({ source: new OfflineSource(snap), base: new DirTree(shop), head: new DirTree(join(root, "examples/demo-pr/bad")) });
    const poisoned = {
      ...report,
      experiments: report.experiments.map((e) => ({
        ...e,
        dashboardUrl: `https://app.flagsmith.com/project/56477/environment/${envKey}/experiments/${e.id}?k=${apiKey}`,
      })),
    };
    const md = renderMarkdown(poisoned);
    expect(md).toContain("### Experiment: Checkout button test");
    expect(md).not.toContain(envKey);
    expect(md).not.toContain(apiKey);
    expect(md).not.toMatch(/\]\(https?:\/\/[^)]*environment\//);
  });

  it("works on git refs and `fix --yes` repairs the working tree so the re-run is clean", async () => {
    const dir = mkdtempSync(join(tmpdir(), "expdrift-e2e-"));
    cpSync(shop, dir, { recursive: true });
    const git = (...a: string[]) => execFileSync("git", a, { cwd: dir, stdio: "pipe" });
    git("init", "-q", "-b", "main");
    git("-c", "user.name=t", "-c", "user.email=t@example.test", "commit", "-qam", "base", "--allow-empty");
    git("add", "-A");
    git("-c", "user.name=t", "-c", "user.email=t@example.test", "commit", "-qm", "base");
    git("checkout", "-qb", "feature");
    cpSync(join(root, "examples/demo-pr/bad"), dir, { recursive: true });
    git("-c", "user.name=t", "-c", "user.email=t@example.test", "commit", "-qam", "rename");
    expect((await cli(["check", "--base", "main", "--head", "feature", "--offline", snap], dir)).code).toBe(1);
    expect(new GitTree("main", dir).list()).toContain("server/index.js");
    // A commit missing from a shallow checkout gets a hint instead of a bare git error.
    expect(() => new GitTree("1111111111111111111111111111111111111111", dir).list()).toThrow(/fetch-depth: 0/);

    const dry = await cli(["fix", "--base", "main", "--offline", snap], dir);
    expect(dry.out).toContain("Dry run: 2 fixes ready");
    expect(readFileSync(join(dir, "server/index.js"), "utf8")).toContain("checkoutCompleted");

    const fixed = await cli(["fix", "--base", "main", "--offline", snap, "--yes"], dir);
    expect(fixed.out).toContain("Applied 2 fixes");
    expect((await cli(["check", "--base", "main", "--offline", snap], dir)).code).toBe(0);
  });

  it("config errors exit 2 and never echo a key", async () => {
    const r = await main(["check", "--base-dir", shop, "--head-dir", shop], { out: () => {}, err: (s) => expect(s).not.toContain("sekret"), env: { FLAGSMITH_API_KEY: "sekret-value" }, cwd: root });
    expect(r).toBe(2);
  });

  it("brief format is one line per finding plus a summary", async () => {
    const r = await cli(["check", "--base-dir", shop, "--head-dir", join(root, "examples/demo-pr/bad"), "--offline", snap, "--format", "brief"]);
    const lines = r.out.split("\n");
    expect(lines).toHaveLength(4);
    expect(lines[0]).toMatch(/^ED001 E server\/index.js:27 \| fix: /);
    expect(lines.at(-1)).toBe("3E 0W 1exp");
  });

  it("explain prints the rule and the Flagsmith quote", async () => {
    const r = await cli(["explain", "ed001"]);
    expect(r.out).toContain("silently ignored");
  });
});
