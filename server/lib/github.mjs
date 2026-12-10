// Minimal read-only GitHub REST client with ETag caching. Conditional
// requests that come back 304 do not count against the rate limit, so
// polling every few minutes stays cheap even with many repos.
export class GitHubClient {
  constructor({ token, apiUrl, fetchImpl = globalThis.fetch }) {
    this.token = token;
    this.apiUrl = apiUrl;
    this.fetch = fetchImpl;
    this.etags = new Map(); // url -> {etag, data}
    this.rate = { limit: null, remaining: null, reset: null };
  }

  async get(pathOrUrl, { allow = [] } = {}) {
    const url = pathOrUrl.startsWith('http') ? pathOrUrl : `${this.apiUrl}${pathOrUrl}`;
    const headers = {
      Accept: 'application/vnd.github+json',
      'X-GitHub-Api-Version': '2022-11-28',
      'User-Agent': 'ops-console',
    };
    if (this.token) headers.Authorization = `Bearer ${this.token}`;
    const cached = this.etags.get(url);
    if (cached) headers['If-None-Match'] = cached.etag;

    const res = await this.fetch(url, { headers });
    this.#trackRate(res.headers);

    if (res.status === 304 && cached) return { status: 200, data: cached.data, link: cached.link, cached: true };
    if (allow.includes(res.status)) return { status: res.status, data: null };
    if (!res.ok) {
      const body = await res.text().catch(() => '');
      const err = new Error(`GitHub ${res.status} for ${url}: ${body.slice(0, 200)}`);
      err.status = res.status;
      throw err;
    }
    const data = await res.json();
    const link = res.headers.get('link') || '';
    const etag = res.headers.get('etag');
    if (etag) this.etags.set(url, { etag, data, link });
    return { status: res.status, data, link };
  }

  // Follows Link: rel="next" for list endpoints.
  async getAll(path, maxPages = 10) {
    const out = [];
    let next = path;
    for (let page = 0; next && page < maxPages; page += 1) {
      const { data, link } = await this.get(next);
      out.push(...data);
      next = /<([^>]+)>;\s*rel="next"/.exec(link || '')?.[1] || null;
    }
    return out;
  }

  // Raw bytes of a blob or file (Accept: raw). No ETag caching: callers
  // cache by blob sha, which never changes for the same content.
  async raw(pathOrUrl, { maxBytes = 50 * 1024 * 1024 } = {}) {
    const url = pathOrUrl.startsWith('http') ? pathOrUrl : `${this.apiUrl}${pathOrUrl}`;
    const headers = {
      Accept: 'application/vnd.github.raw+json',
      'X-GitHub-Api-Version': '2022-11-28',
      'User-Agent': 'ops-console',
    };
    if (this.token) headers.Authorization = `Bearer ${this.token}`;
    const res = await this.fetch(url, { headers });
    this.#trackRate(res.headers);
    if (!res.ok) {
      const err = new Error(`GitHub ${res.status} for ${url}`);
      err.status = res.status;
      throw err;
    }
    const len = Number(res.headers.get('content-length'));
    if (len > maxBytes) throw Object.assign(new Error(`file too large (${len} bytes)`), { status: 413 });
    const buf = Buffer.from(await res.arrayBuffer());
    if (buf.length > maxBytes) throw Object.assign(new Error(`file too large (${buf.length} bytes)`), { status: 413 });
    return buf;
  }

  #trackRate(h) {
    const limit = h.get('x-ratelimit-limit');
    if (limit == null) return;
    this.rate = {
      limit: Number(limit),
      remaining: Number(h.get('x-ratelimit-remaining')),
      reset: Number(h.get('x-ratelimit-reset')) * 1000,
    };
  }
}

export async function mapLimit(items, limit, fn) {
  const results = new Array(items.length);
  let i = 0;
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (i < items.length) {
      const idx = i++;
      results[idx] = await fn(items[idx], idx);
    }
  });
  await Promise.all(workers);
  return results;
}
