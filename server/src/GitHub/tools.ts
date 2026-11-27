import { Octokit } from "@octokit/rest";

export function makeGithubTools(token: string, policy: Policy) {
  const octo = new Octokit({ auth: token });

  const guard = (repo: string, path?: string, branch?: string) => {
    if (!policy.repos.includes(repo)) throw new Error(`repo not allowed: ${repo}`);
    if (path && policy.denyPaths.some((g) => minimatch(path, g)))
      throw new Error(`path denied: ${path}`);
    if (branch && branch === policy.defaultBranch)
      throw new Error("direct writes to the default branch are disabled");
  };

  return {
    async read_file({ repo, path, ref }) {
      guard(repo, path);
      const [owner, name] = repo.split("/");
      const { data } = await octo.repos.getContent({ owner, repo: name, path, ref });
      if (Array.isArray(data) || data.type !== "file") throw new Error("not a file");
      return { content: Buffer.from(data.content, "base64").toString("utf8"), sha: data.sha };
    },

    async write_file({ repo, path, content, message, branch }) {
      guard(repo, path, branch);
      const [owner, name] = repo.split("/");
      let sha: string | undefined;
      try {
        const cur = await octo.repos.getContent({ owner, repo: name, path, ref: branch });
        if (!Array.isArray(cur.data)) sha = cur.data.sha;
      } catch { /* new file */ }
      const res = await octo.repos.createOrUpdateFileContents({
        owner, repo: name, path, branch, message, sha,
        content: Buffer.from(content, "utf8").toString("base64"),
      });
      return { commit: res.data.commit.sha };
    },
    // create_branch, open_pr, list_files, search_code follow the same pattern
  };
}
