// Forgejo (or Gitea) as a second repo source. Read calls list repos and
// branch heads; the write calls (mirror sync, migrate, rename) are only
// used by the Sync view when a sync direction is chosen, and need a token
// with write:repository. Everything here talks to /api/v1 with `token` auth.
//
// GitHub is the source of truth: Forgejo copies are pull mirrors of it.
//
// A source exposes the same small shape so the Sync module can pair any two:
//   listRepos()            -> [{ fullName, name, owner, defaultBranch, url, private, archived, mirror, originalUrl, ... }]
//   branches(fullName)     -> { [branch]: sha }
//   hasCommit(fullName, sha), compare(fullName, base, head) -> { ahead }

export class ForgejoClient {
  constructor({ url, token, fetchImpl = globalThis.fetch, timeoutMs = 20_000 }) {
    this.base = `${String(url || '').replace(/\/+$/, '')}/api/v1`;
    this.token = token;
    this.fetch = fetchImpl;
    this.timeoutMs = timeoutMs;
    this.etags = new Map();
  }

  async request(method, path, { body, allow = [] } = {}) {
    const url = path.startsWith('http') ? path : `${this.base}${path}`;
    const headers = { Accept: 'application/json', 'User-Agent': 'ops-console' };
    if (this.token) headers.Authorization = `token ${this.token}`;
    if (body !== undefined) headers['Content-Type'] = 'application/json';
    const cached = method === 'GET' ? this.etags.get(url) : null;
    if (cached) headers['If-None-Match'] = cached.etag;
    const res = await this.fetch(url, {
      method,
      headers,
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(this.timeoutMs),
    });
    if (res.status === 304 && cached) return { status: 200, data: cached.data, headers: res.headers };
    if (allow.includes(res.status)) return { status: res.status, data: null, headers: res.headers };
    if (!res.ok) {
      const text = await res.text().catch(() => '');
      let msg = text.slice(0, 200);
      try { msg = JSON.parse(text).message || msg; } catch { /* plain text */ }
      const err = new Error(`Forgejo ${res.status}: ${msg || res.statusText}`);
      err.status = res.status;
      throw err;
    }
    const raw = await res.text();
    const data = raw ? JSON.parse(raw) : null;
    const etag = res.headers.get('etag');
    if (method === 'GET' && etag) this.etags.set(url, { etag, data });
    return { status: res.status, data, headers: res.headers };
  }

  get(path, opts) { return this.request('GET', path, opts); }
  post(path, body = {}, opts) { return this.request('POST', path, { ...opts, body }); }
  patch(path, body = {}, opts) { return this.request('PATCH', path, { ...opts, body }); }

  // Forgejo pages with ?page=&limit= (max 50 by default).
  async getAll(path, maxPages = 20) {
    const out = [];
    const sep = path.includes('?') ? '&' : '?';
    for (let page = 1; page <= maxPages; page += 1) {
      const { data } = await this.get(`${path}${sep}limit=50&page=${page}`);
      if (!Array.isArray(data) || data.length === 0) break;
      out.push(...data);
      if (data.length < 50) break;
    }
    return out;
  }
}

const enc = (fullName) => fullName.split('/').map(encodeURIComponent).join('/');

export function normalizeForgejoRepo(r) {
  return {
    id: r.id,
    fullName: r.full_name,
    name: r.name,
    owner: r.owner?.login || r.owner?.username,
    url: r.html_url,
    defaultBranch: r.default_branch,
    private: r.private,
    archived: r.archived,
    empty: r.empty,
    fork: r.fork,
    mirror: Boolean(r.mirror),
    originalUrl: r.original_url || '',
    mirrorInterval: r.mirror_interval || '',
    mirrorUpdated: r.mirror_updated || null,
    updatedAt: r.updated_at,
  };
}

export function createForgejoSource(cfg, { fetchImpl } = {}) {
  const client = new ForgejoClient({ url: cfg.url, token: cfg.token, fetchImpl });
  const configured = Boolean(cfg.url && cfg.token);

  return {
    id: 'forgejo',
    label: 'Forgejo',
    configured,
    url: cfg.url,
    client,

    async whoami() {
      const { data } = await client.get('/user');
      return data?.login || data?.username || null;
    },

    async listRepos() {
      const repos = await client.getAll('/user/repos');
      return repos.map(normalizeForgejoRepo);
    },

    async branches(fullName) {
      const list = await client.getAll(`/repos/${enc(fullName)}/branches`, 4);
      return Object.fromEntries(list.map((b) => [b.name, b.commit?.id || b.commit?.sha]));
    },

    async hasCommit(fullName, sha) {
      const { status } = await client.get(`/repos/${enc(fullName)}/git/commits/${sha}?stat=false&verification=false&files=false`, { allow: [404, 422, 500] });
      return status === 200;
    },

    // Commits reachable from head but not base. null when Forgejo can't
    // compare (base unknown here).
    async compare(fullName, base, head) {
      const { status, data } = await client.get(`/repos/${enc(fullName)}/compare/${base}...${head}`, { allow: [404, 422, 500] });
      if (status !== 200) return null;
      return { ahead: data?.total_commits ?? data?.commits?.length ?? 0 };
    },

    // ---- writes (Sync view only) -----------------------------------------
    async mirrorSync(fullName) {
      await client.post(`/repos/${enc(fullName)}/mirror-sync`);
    },
    async pushMirrors(fullName) {
      const { data, status } = await client.get(`/repos/${enc(fullName)}/push_mirrors`, { allow: [403, 404] });
      return status === 200 ? data || [] : [];
    },
    // Create a pull mirror of a GitHub repo. Forgejo can't turn an existing
    // repo into a pull mirror, so this only works for a name that is free.
    async createPullMirror({ cloneUrl, owner, name, private: isPrivate, authToken, interval, description }) {
      const { data } = await client.post('/repos/migrate', {
        clone_addr: cloneUrl,
        repo_owner: owner,
        repo_name: name,
        mirror: true,
        mirror_interval: interval,
        private: Boolean(isPrivate),
        service: 'github',
        auth_token: authToken || undefined,
        description: description || '',
        wiki: false,
        issues: false,
        pull_requests: false,
        releases: false,
        labels: false,
        milestones: false,
        lfs: false,
      });
      return normalizeForgejoRepo(data);
    },
    // Moves a plain copy out of the way (renamed and archived, not deleted).
    async renameAndArchive(fullName, newName) {
      await client.patch(`/repos/${enc(fullName)}`, { name: newName });
      const owner = fullName.split('/')[0];
      await client.patch(`/repos/${enc(`${owner}/${newName}`)}`, { archived: true });
    },
  };
}
