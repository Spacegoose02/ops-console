// Stage 1 collector: discovers every repo the token can see and builds a
// health summary per repo (latest commits, CI, PRs, issues, branch drift).
import { GitHubClient, mapLimit } from '../lib/github.mjs';

export function matchesExclude(fullName, patterns) {
  const name = fullName.toLowerCase();
  return patterns.some((p) => {
    const pat = p.toLowerCase();
    return pat.endsWith('*') ? name.startsWith(pat.slice(0, -1)) : name === pat;
  });
}

const FAILED = new Set(['failure', 'timed_out', 'startup_failure']);
const STALE_WORKFLOW_MS = 14 * 86400_000;

/**
 * One state for the branch from its recent runs, newest first. Each workflow
 * counts through its newest run, so a passing deploy can't hide failing tests.
 * A workflow that hasn't run for two weeks while others did is ignored (it was
 * probably removed or renamed).
 */
export function ciState(runs) {
  if (!runs || runs.length === 0) return { state: 'none' };
  const newestAt = Date.parse(runs[0].updated_at) || 0;
  const latest = new Map();
  for (const r of runs) {
    const id = r.workflow_id ?? r.name ?? '';
    if (latest.has(id)) continue;
    if (newestAt && newestAt - (Date.parse(r.updated_at) || newestAt) > STALE_WORKFLOW_MS) continue;
    latest.set(id, r);
  }
  const list = [...latest.values()];
  const failing = list.filter((r) => r.status === 'completed' && FAILED.has(r.conclusion));
  const running = list.find((r) => r.status !== 'completed');
  const passing = list.find((r) => r.status === 'completed' && r.conclusion === 'success');
  const shown = failing[0] || running || passing || list[0];
  const state = failing.length ? 'failing' : running ? 'running' : passing ? 'passing' : shown.conclusion || 'unknown';
  return {
    state,
    name: failing.length > 1 ? failing.map((r) => r.name).join(', ') : shown.name,
    event: shown.event,
    url: shown.html_url,
    updatedAt: shown.updated_at,
    lastConclusion: runs.find((r) => r.status === 'completed')?.conclusion ?? null,
  };
}

export function createGitHubCollector(config, { fetchImpl, log = console, client: shared } = {}) {
  const cfg = config.github;
  const client = shared || new GitHubClient({ token: cfg.token, apiUrl: cfg.apiUrl, fetchImpl });
  // Compare results keyed by "baseSha...headSha" so unchanged branches never
  // cost another API call.
  const compareCache = new Map();

  async function discover() {
    const repos = await client.getAll(
      `/user/repos?affiliation=${encodeURIComponent(cfg.affiliation)}&per_page=100&sort=pushed`,
    );
    return repos.filter((r) => {
      if (!cfg.includeForks && r.fork) return false;
      if (!cfg.includeArchived && r.archived) return false;
      if (matchesExclude(r.full_name, cfg.exclude)) return false;
      return true;
    });
  }

  async function branchDrift(repo, baseSha) {
    const base = repo.default_branch;
    const { data: branches, status } = await client.get(
      `/repos/${repo.full_name}/branches?per_page=100`,
      { allow: [404, 409] },
    );
    if (status !== 200 || !branches) return { total: 0, items: [] };
    const others = branches.filter((b) => b.name !== base);
    const items = [];
    for (const b of others.slice(0, cfg.branchCompareLimit)) {
      const key = `${repo.full_name}:${baseSha}...${b.commit.sha}`;
      let entry = compareCache.get(key);
      if (!entry) {
        try {
          const { data } = await client.get(
            `/repos/${repo.full_name}/compare/${encodeURIComponent(base)}...${encodeURIComponent(b.name)}?per_page=1`,
          );
          entry = { ahead: data.ahead_by, behind: data.behind_by, status: data.status };
          compareCache.set(key, entry);
        } catch (err) {
          entry = { error: err.status || 'error' };
        }
      }
      items.push({ name: b.name, sha: b.commit.sha.slice(0, 7), ...entry });
    }
    return { total: others.length, compared: items.length, items };
  }

  async function repoHealth(repo) {
    const full = repo.full_name;
    const out = {
      id: repo.id,
      name: repo.name,
      fullName: full,
      owner: repo.owner?.login,
      url: repo.html_url,
      description: repo.description,
      private: repo.private,
      fork: repo.fork,
      archived: repo.archived,
      language: repo.language,
      defaultBranch: repo.default_branch,
      pushedAt: repo.pushed_at,
      stars: repo.stargazers_count,
      size: repo.size, // KB, includes history
      hasWiki: Boolean(repo.has_wiki),
      forge: 'github',
      errors: [],
    };
    try {
      const { data: commits, status } = await client.get(
        `/repos/${full}/commits?sha=${encodeURIComponent(repo.default_branch)}&per_page=5`,
        { allow: [409] }, // 409 = empty repository
      );
      out.empty = status === 409;
      out.commits = (commits || []).map((c) => ({
        sha: c.sha.slice(0, 7),
        message: (c.commit.message || '').split('\n')[0].slice(0, 140),
        author: c.author?.login || c.commit.author?.name,
        date: c.commit.author?.date || c.commit.committer?.date,
        url: c.html_url,
      }));
      out.headSha = commits?.[0]?.sha || null;
    } catch (err) {
      out.errors.push(`commits: ${err.message}`);
      out.commits = [];
    }

    try {
      const pulls = await client.getAll(`/repos/${full}/pulls?state=open&per_page=100`, 3);
      out.pulls = pulls.map((p) => ({
        number: p.number,
        title: p.title,
        draft: p.draft,
        author: p.user?.login,
        branch: p.head?.ref,
        updatedAt: p.updated_at,
        url: p.html_url,
      }));
    } catch (err) {
      out.errors.push(`pulls: ${err.message}`);
      out.pulls = [];
    }
    // open_issues_count includes PRs on GitHub's side.
    out.openIssues = Math.max(0, (repo.open_issues_count || 0) - out.pulls.length);

    try {
      const { data, status } = await client.get(
        `/repos/${full}/actions/runs?branch=${encodeURIComponent(repo.default_branch)}&per_page=30`,
        { allow: [404, 403] },
      );
      out.ci = status === 200 ? ciState(data?.workflow_runs) : { state: 'none' };
    } catch (err) {
      out.errors.push(`ci: ${err.message}`);
      out.ci = { state: 'unknown' };
    }

    if (out.headSha) {
      try {
        out.branches = await branchDrift(repo, out.headSha);
      } catch (err) {
        out.errors.push(`branches: ${err.message}`);
      }
    }
    return out;
  }

  return {
    id: 'github',
    client,
    intervalSeconds: cfg.refreshSeconds,
    async run() {
      if (!cfg.token) {
        return { configured: false, message: 'Set GITHUB_TOKEN to discover your repos.', repos: [] };
      }
      const started = Date.now();
      const repos = await discover();
      const health = await mapLimit(repos, cfg.concurrency, (r) =>
        repoHealth(r).catch((err) => {
          log.warn?.(`[github] ${r.full_name}: ${err.message}`);
          return { fullName: r.full_name, name: r.name, url: r.html_url, errors: [err.message] };
        }),
      );
      health.sort((a, b) => String(b.pushedAt).localeCompare(String(a.pushedAt)));
      return {
        configured: true,
        repos: health,
        totals: summarize(health),
        rateLimit: client.rate,
        tookMs: Date.now() - started,
      };
    },
  };
}

export function summarize(repos) {
  const t = { repos: repos.length, openPulls: 0, openIssues: 0, failing: 0, running: 0, staleBranches: 0, commits24h: 0 };
  const dayAgo = Date.now() - 86400_000;
  for (const r of repos) {
    t.openPulls += r.pulls?.length || 0;
    t.openIssues += r.openIssues || 0;
    if (r.ci?.state === 'failing') t.failing += 1;
    if (r.ci?.state === 'running') t.running += 1;
    t.commits24h += (r.commits || []).filter((c) => Date.parse(c.date) > dayAgo).length;
    t.staleBranches += (r.branches?.items || []).filter((b) => b.behind > 50).length;
  }
  return t;
}
