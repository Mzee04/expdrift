/** The small slice of the GitHub REST API that ExpDrift uses. Kept narrow so tests can mock it. */
export interface GitHubApi {
  listIssueComments(issue: number): Promise<{ id: number; body?: string | null; user?: { login?: string; type?: string } | null }[]>;
  createIssueComment(issue: number, body: string): Promise<{ id: number }>;
  updateIssueComment(id: number, body: string): Promise<void>;
  listReviewComments(pr: number): Promise<{ id: number; body?: string | null; user?: { login?: string; type?: string } | null }[]>;
  createReviewComment(pr: number, args: { commit_id: string; path: string; line: number; body: string }): Promise<void>;
  listPullFiles(pr: number): Promise<{ filename: string; patch?: string | null }[]>;
  getPull(pr: number): Promise<{
    number: number;
    head: { sha: string; ref: string; repo: { full_name: string } | null };
    base: { sha: string; ref: string; repo: { full_name: string } };
  }>;
  getPermission(username: string): Promise<string>;
  getFile(path: string, ref: string): Promise<string | null>;
  /** Login of the token's own account, or null when the token can't tell (GITHUB_TOKEN). */
  selfLogin?(): Promise<string | null>;
  /**
   * Creates `newBranch` with one commit on top of `parentSha`, keeping each file's original mode,
   * then opens a PR or reuses the open one. If the branch already exists it is only moved when its
   * tip is ExpDrift's own commit directly on `parentSha` (or `parentSha` itself), and then by a
   * fast-forward, never a force push: a branch with anyone else's commits throws
   * FixBranchConflictError. `beforeOpen` runs after the branch is written and before the PR is opened.
   */
  createFixPullRequest(args: {
    baseBranch: string;
    parentSha: string;
    newBranch: string;
    files: Map<string, string>;
    title: string;
    body: string;
    message: string;
    beforeOpen?: () => Promise<void>;
  }): Promise<{ number: number; url: string; reused?: boolean }>;
}

/** The fix branch has commits ExpDrift did not make (or moved under it), so ExpDrift left it alone. */
export class FixBranchConflictError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "FixBranchConflictError";
  }
}

/** Trailer on every commit ExpDrift creates; only commits carrying it for the same branch count as ExpDrift's. */
export const fixTrailer = (branch: string) => `ExpDrift-Fix: ${branch}`;

export const DEFAULT_BOT_LOGIN = "github-actions[bot]";

/** True for comments posted by ExpDrift's own account (never a human's comment that quotes the marker). */
export function isOwnComment(c: { user?: { login?: string; type?: string } | null }, selfLogin: string | null): boolean {
  const login = c.user?.login ?? "";
  if (selfLogin) return login === selfLogin;
  return login === DEFAULT_BOT_LOGIN && (c.user?.type ?? "Bot") === "Bot";
}

/** Right-hand line numbers added or modified by a unified diff patch (where review comments are allowed). */
export function commentableLines(patch: string | null | undefined): Set<number> {
  const out = new Set<number>();
  if (!patch) return out;
  let line = 0;
  for (const l of patch.split("\n")) {
    const h = /^@@ -\d+(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(l);
    if (h) {
      line = Number(h[1]);
      continue;
    }
    if (l.startsWith("+")) out.add(line++);
    else if (l.startsWith("-")) continue;
    else line++;
  }
  return out;
}

/* eslint-disable @typescript-eslint/no-explicit-any */
export function octokitApi(octokit: any, owner: string, repo: string): GitHubApi {
  const rest = octokit.rest;
  return {
    async listIssueComments(issue) {
      return octokit.paginate(rest.issues.listComments, { owner, repo, issue_number: issue, per_page: 100 });
    },
    async createIssueComment(issue, body) {
      const r = await rest.issues.createComment({ owner, repo, issue_number: issue, body });
      return { id: r.data.id };
    },
    async updateIssueComment(id, body) {
      await rest.issues.updateComment({ owner, repo, comment_id: id, body });
    },
    async listReviewComments(pr) {
      return octokit.paginate(rest.pulls.listReviewComments, { owner, repo, pull_number: pr, per_page: 100 });
    },
    async createReviewComment(pr, args) {
      await rest.pulls.createReviewComment({ owner, repo, pull_number: pr, side: "RIGHT", ...args });
    },
    async listPullFiles(pr) {
      return octokit.paginate(rest.pulls.listFiles, { owner, repo, pull_number: pr, per_page: 100 });
    },
    async getPull(pr) {
      return (await rest.pulls.get({ owner, repo, pull_number: pr })).data;
    },
    async getPermission(username) {
      const r = await rest.repos.getCollaboratorPermissionLevel({ owner, repo, username });
      return r.data.permission as string;
    },
    async getFile(path, ref) {
      try {
        const r = await rest.repos.getContent({ owner, repo, path, ref });
        if (Array.isArray(r.data) || r.data.type !== "file") return null;
        return Buffer.from(r.data.content, "base64").toString("utf8");
      } catch {
        return null;
      }
    },
    async selfLogin() {
      try {
        const r = await rest.users.getAuthenticated();
        return (r.data.login as string) || null;
      } catch {
        return null; // GITHUB_TOKEN can't call /user; the caller falls back to github-actions[bot]
      }
    },
    async createFixPullRequest({ baseBranch, parentSha, newBranch, files, title, body, message, beforeOpen }) {
      const parent = await rest.git.getCommit({ owner, repo, commit_sha: parentSha });
      const rootTree = parent.data.tree.sha as string;
      const entries = [];
      for (const [path, content] of files) {
        const mode = await fileMode(rest, owner, repo, rootTree, path);
        if (mode !== "100644" && mode !== "100755") throw new Error(`${path} is not a regular file (mode ${mode ?? "missing"}), so ExpDrift will not rewrite it`);
        entries.push({ path, mode, type: "blob", content });
      }
      const tree = await rest.git.createTree({ owner, repo, base_tree: rootTree, tree: entries });
      const fullMessage = `${message}\n\n${fixTrailer(newBranch)}`;
      const commit = await rest.git.createCommit({ owner, repo, message: fullMessage, tree: tree.data.sha, parents: [parentSha] });
      try {
        await rest.git.createRef({ owner, repo, ref: `refs/heads/${newBranch}`, sha: commit.data.sha });
      } catch (err) {
        if ((err as { status?: number }).status !== 422) throw err;
        // The branch exists. Only move it if it holds nothing but ExpDrift's own commit for this head.
        const ref = await rest.git.getRef({ owner, repo, ref: `heads/${newBranch}` });
        const tip = ref.data.object.sha as string;
        if (tip !== parentSha) {
          const tipCommit = await rest.git.getCommit({ owner, repo, commit_sha: tip });
          const parents = ((tipCommit.data.parents ?? []) as { sha: string }[]).map((p) => p.sha);
          const ours = parents.length === 1 && parents[0] === parentSha && String(tipCommit.data.message ?? "").split("\n").includes(fixTrailer(newBranch));
          if (!ours) {
            throw new FixBranchConflictError(
              `Branch \`${newBranch}\` has commits not made by ExpDrift (tip ${tip.slice(0, 7)}), so ExpDrift left it unchanged. Merge or delete that branch, then reply /expdrift apply again`,
            );
          }
        }
        // Same tree, but on top of the current tip so the update is a fast-forward (no force push):
        // if anyone pushes to the branch between the check above and this update, GitHub rejects it.
        const ff = tip === parentSha ? commit : await rest.git.createCommit({ owner, repo, message: fullMessage, tree: tree.data.sha, parents: [tip] });
        try {
          await rest.git.updateRef({ owner, repo, ref: `heads/${newBranch}`, sha: ff.data.sha, force: false });
        } catch (e) {
          if ((e as { status?: number }).status === 422) {
            throw new FixBranchConflictError(`Branch \`${newBranch}\` moved while ExpDrift was updating it, so ExpDrift left it unchanged. Reply /expdrift apply again`);
          }
          throw e;
        }
      }
      await beforeOpen?.();
      const open = await rest.pulls.list({ owner, repo, head: `${owner}:${newBranch}`, base: baseBranch, state: "open", per_page: 1 });
      if (open.data.length) return { number: open.data[0].number, url: open.data[0].html_url, reused: true };
      const pr = await rest.pulls.create({ owner, repo, title, body, head: newBranch, base: baseBranch });
      return { number: pr.data.number, url: pr.data.html_url };
    },
  };
}

/** Reads a path's git mode by walking the tree one directory at a time (works for any repo size). */
async function fileMode(rest: any, owner: string, repo: string, rootTree: string, path: string): Promise<string | null> {
  const parts = path.split("/");
  let sha = rootTree;
  for (let i = 0; i < parts.length; i++) {
    const t = await rest.git.getTree({ owner, repo, tree_sha: sha });
    const entry = (t.data.tree as { path: string; mode: string; type: string; sha: string }[]).find((e) => e.path === parts[i]);
    if (!entry) return null;
    if (i === parts.length - 1) return entry.mode;
    if (entry.type !== "tree") return null;
    sha = entry.sha;
  }
  return null;
}
