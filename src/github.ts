/** The small slice of the GitHub REST API that ExpDrift uses. Kept narrow so tests can mock it. */
export interface GitHubApi {
  listIssueComments(issue: number): Promise<{ id: number; body?: string | null; user?: { login?: string; type?: string } | null }[]>;
  createIssueComment(issue: number, body: string): Promise<{ id: number }>;
  updateIssueComment(id: number, body: string): Promise<void>;
  listReviewComments(pr: number): Promise<{ id: number; body?: string | null }[]>;
  createReviewComment(pr: number, args: { commit_id: string; path: string; line: number; body: string }): Promise<void>;
  listPullFiles(pr: number): Promise<{ filename: string; patch?: string | null }[]>;
  getPull(pr: number): Promise<{
    number: number;
    head: { sha: string; ref: string; repo: { full_name: string } | null };
    base: { sha: string; ref: string; repo: { full_name: string } };
  }>;
  getPermission(username: string): Promise<string>;
  getFile(path: string, ref: string): Promise<string | null>;
  createFixPullRequest(args: {
    baseBranch: string;
    parentSha: string;
    newBranch: string;
    files: Map<string, string>;
    title: string;
    body: string;
    message: string;
  }): Promise<{ number: number; url: string }>;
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
    async createFixPullRequest({ baseBranch, parentSha, newBranch, files, title, body, message }) {
      const parent = await rest.git.getCommit({ owner, repo, commit_sha: parentSha });
      const tree = await rest.git.createTree({
        owner,
        repo,
        base_tree: parent.data.tree.sha,
        tree: [...files].map(([path, content]) => ({ path, mode: "100644", type: "blob", content })),
      });
      const commit = await rest.git.createCommit({ owner, repo, message, tree: tree.data.sha, parents: [parentSha] });
      await rest.git.createRef({ owner, repo, ref: `refs/heads/${newBranch}`, sha: commit.data.sha });
      const pr = await rest.pulls.create({ owner, repo, title, body, head: newBranch, base: baseBranch });
      return { number: pr.data.number, url: pr.data.html_url };
    },
  };
}
