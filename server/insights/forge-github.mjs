// GitHub adapter for repo insights. Another forge (Forgejo/Gitea) plugs in
// by implementing the same methods; repos carry `forge` to pick the adapter.
export function githubForge(client) {
  const enc = encodeURIComponent;
  return {
    id: 'github',
    rate: () => client.rate,

    async tree(full, sha) {
      const { data } = await client.get(`/repos/${full}/git/trees/${sha}?recursive=1`);
      return {
        truncated: Boolean(data.truncated),
        entries: (data.tree || []).map((e) => ({ path: e.path, type: e.type, size: e.size, sha: e.sha })),
      };
    },

    async blobText(full, sha) {
      const { data } = await client.get(`/repos/${full}/git/blobs/${sha}`);
      return Buffer.from(data.content || '', data.encoding === 'base64' ? 'base64' : 'utf8').toString('utf8');
    },

    async releases(full) {
      const { data, status } = await client.get(`/repos/${full}/releases?per_page=15`, { allow: [404] });
      return status === 200 ? data : [];
    },

    async artifacts(full) {
      const { data, status } = await client.get(`/repos/${full}/actions/artifacts?per_page=60`, { allow: [404, 403] });
      return status === 200 ? data.artifacts || [] : [];
    },

    // Commits on `head` that `base` doesn't have, and vice versa.
    async compare(full, base, head) {
      const { data } = await client.get(`/repos/${full}/compare/${enc(base)}...${enc(head)}?per_page=1`);
      return { ahead: data.ahead_by, behind: data.behind_by, status: data.status, baseDate: data.base_commit?.commit?.committer?.date || null };
    },

    async commitDates(full, branch, since, maxPages = 5) {
      const out = [];
      let url = `/repos/${full}/commits?sha=${enc(branch)}&since=${enc(since)}&per_page=100`;
      for (let i = 0; url && i < maxPages; i++) {
        const { data, link, status } = await client.get(url, { allow: [409] });
        if (status !== 200 || !data) break;
        for (const c of data) out.push(c.commit?.committer?.date || c.commit?.author?.date);
        url = /<([^>]+)>;\s*rel="next"/.exec(link || '')?.[1] || null;
      }
      return out.filter(Boolean);
    },

    // One request: with per_page=1 the "last" link's page number is the count.
    async totalCommits(full, branch) {
      const { data, link, status } = await client.get(`/repos/${full}/commits?sha=${enc(branch)}&per_page=1`, { allow: [409] });
      if (status !== 200) return 0;
      const last = /[?&]page=(\d+)>;\s*rel="last"/.exec(link || '');
      return last ? Number(last[1]) : (data?.length || 0);
    },
  };
}
