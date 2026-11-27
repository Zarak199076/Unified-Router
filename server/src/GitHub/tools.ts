export interface Policy {
  repos: string[];        // allowlist, e.g. ["you/sandbox-repo"]
  denyPaths: string[];    // e.g. [".github/workflows/**", ".env*"]
  defaultBranch: string;  // direct writes to this branch are blocked
  maxFileBytes: number;   // e.g. 200_000
}

function globToRegExp(glob: string): RegExp {
  const re = glob
    .replace(/[.+^${}()|[\]\\]/g, "\\$&")
    .replace(/\*\*/g, "\u0000")
    .replace(/\*/g, "[^/]*")
    .replace(/\u0000/g, ".*");
  return new RegExp(`^${re}$`);
}

const enc = (p: string) => p.split("/").map(encodeURIComponent).join("/");

export function makeGithubTools(token: string, policy: Policy) {
  const denyRes = policy.denyPaths.map(globToRegExp);

  async function gh(method: string, url: string, body?: unknown) {
    const res = await fetch(`https://api.github.com${url}`, {
      method,
      headers: {
        Authorization: `Bearer ${token}`,
        Accept: "application/vnd.github+json",
        "X-GitHub-Api-Version": "2022-11-28",
        "Content-Type": "application/json",
      },
      body: body ? JSON.stringify(body) : undefined,
    });
    if (!res.ok) throw new Error(`GitHub ${res.status}: ${(await res.text()).slice(0, 300)}`);
    return res.json() as Promise<any>;
  }

  function guard(repo: string, opts: { path?: string; branch?: string; write?: boolean } = {}) {
    if (!policy.repos.includes(repo)) throw new Error(`repo not allowed: ${repo}`);
    if (opts.path !== undefined) {
      if (opts.path.startsWith("/") || opts.path.split("/").includes(".."))
        throw new Error(`invalid path: ${opts.path}`);
      if (denyRes.some((r) => r.test(opts.path!))) throw new Error(`path denied: ${opts.path}`);
    }
    if (opts.write) {
      if (!opts.branch) throw new Error("branch is required for writes");
      if (opts.branch === policy.defaultBranch)
        throw new Error("direct writes to the default branch are disabled");
    }
  }

  const getFile = async (repo: string, path: string, ref?: string) => {
    const q = ref ? `?ref=${encodeURIComponent(ref)}` : "";
    const data = await gh("GET", `/repos/${repo}/contents/${enc(path)}${q}`);
    if (Array.isArray(data) || data.type !== "file") throw new Error("not a file");
    return { text: Buffer.from(data.content, "base64").toString("utf8"), sha: data.sha as string };
  };

  const putFile = (repo: string, path: string, branch: string, message: string, text: string, sha?: string) => {
    if (Buffer.byteLength(text) > policy.maxFileBytes) throw new Error("file too large");
    return gh("PUT", `/repos/${repo}/contents/${enc(path)}`, {
      message, branch, sha,
      content: Buffer.from(text, "utf8").toString("base64"),
    });
  };

  return {
    async list_files({ repo, path = "", ref }: any) {
      guard(repo, { path });
      const q = ref ? `?ref=${encodeURIComponent(ref)}` : "";
      const data = await gh("GET", `/repos/${repo}/contents/${enc(path)}${q}`);
      return (Array.isArray(data) ? data : [data]).map((f: any) => ({ path: f.path, type: f.type }));
    },

    async read_file({ repo, path, ref }: any) {
      guard(repo, { path });
      const { text, sha } = await getFile(repo, path, ref);
      return { content: text, sha };
    },

    async create_branch({ repo, name, from }: any) {
      guard(repo, { branch: name, write: true });
      const base = await gh("GET", `/repos/${repo}/git/ref/heads/${encodeURIComponent(from ?? policy.defaultBranch)}`);
      await gh("POST", `/repos/${repo}/git/refs`, { ref: `refs/heads/${name}`, sha: base.object.sha });
      return { branch: name };
    },

    async write_file({ repo, path, content, message, branch }: any) {
      guard(repo, { path, branch, write: true });
      let sha: string | undefined;
      try { sha = (await getFile(repo, path, branch)).sha; } catch { /* new file */ }
      const res = await putFile(repo, path, branch, message, content, sha);
      return { commit: res.commit.sha };
    },

    async edit_file({ repo, path, branch, old_str, new_str, message }: any) {
      guard(repo, { path, branch, write: true });
      const { text, sha } = await getFile(repo, path, branch);
      const count = text.split(old_str).length - 1;
      if (count !== 1) throw new Error(`old_str must match exactly once (found ${count})`);
      const res = await putFile(repo, path, branch, message, text.replace(old_str, () => new_str), sha);
      return { commit: res.commit.sha };
    },

    async open_pr({ repo, head, base, title, body }: any) {
      guard(repo);
      const pr = await gh("POST", `/repos/${repo}/pulls`, {
        head, base: base ?? policy.defaultBranch, title, body,
      });
      return { url: pr.html_url, number: pr.number };
    },
  };
}
