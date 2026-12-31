// Knowledge: the Decisions Log, Docs & PDFs, the Live Wiki and search across
// all of them plus past agent chats. Kept in one module with its own HTTP
// handler so the rest of the app only needs two hooks.
import { createDecisions } from './decisions.mjs';
import { createDocs } from './docs.mjs';
import { createWiki } from './wiki.mjs';
import { createChats } from './chats.mjs';
import { createRacky } from './racky.mjs';

export function createKnowledge(config, store, { getRepos = () => [], client, rackyClient, local, exec, log } = {}) {
  const decisions = createDecisions(store);
  const racky = createRacky(config, store, { client: rackyClient, log });
  const docs = createDocs(config, store, { getRepos, client, racky, local, log });
  const wiki = createWiki(config, store, { docs, getRepos, exec, log });
  const chats = createChats(config, store, { log });

  function summary() {
    return {
      decisions: decisions.summary(),
      docs: docs.totals(),
      wiki: wiki.totals(),
      chats: { sessions: chats.count() },
    };
  }

  function search(q, scope = 'all', limit = 20) {
    const want = (s) => scope === 'all' || scope === s;
    const strip = (rows) => rows.map(({ item, ...r }) => (item ? { ...r, ...item, score: r.score, snippet: r.snippet } : r));
    return {
      q,
      decisions: want('decisions') ? strip(decisions.search(q, { limit })) : [],
      docs: want('docs') ? docs.search(q, limit) : [],
      wiki: want('wiki') ? wiki.search(q, limit) : [],
      chats: want('chats') ? chats.search(q, limit) : [],
    };
  }

  const json = (send, res, v) => (v ? send(res, 200, v) : send(res, 404, { error: 'not found' }));

  // Called from app.mjs for /api/decisions*, /api/docs*, /api/wiki*, /api/search*.
  // Returns false when the path isn't ours.
  async function handle(req, res, url, { send, readJson }) {
    const p = url.pathname;
    const q = (k) => url.searchParams.get(k) || '';
    const get = req.method === 'GET' || req.method === 'HEAD';

    if (p === '/api/decisions') {
      if (get) {
        return send(res, 200, { ...decisions.list({ q: q('q'), project: q('project'), agent: q('agent'), limit: Number(q('limit')) || 100, offset: Number(q('offset')) || 0 }), summary: decisions.summary() });
      }
      if (req.method === 'POST') return send(res, 200, await decisions.add(await readJson(req, 32 * 1024)));
    }
    let m = p.match(/^\/api\/decisions\/([\w-]{1,80})$/);
    if (m && req.method === 'DELETE') return send(res, 200, await decisions.remove(m[1]));

    if (p === '/api/search' && get) {
      const text = q('q').trim();
      if (!text) return send(res, 400, { error: 'q required' });
      const scope = ['all', 'decisions', 'docs', 'wiki', 'chats'].includes(q('scope')) ? q('scope') : 'all';
      return send(res, 200, search(text, scope, Math.min(50, Number(q('limit')) || 15)));
    }
    if (p === '/api/search/chat' && get) return json(send, res, chats.get(q('key')));

    if (p === '/api/docs' && get) return send(res, 200, docs.overview());
    if (p === '/api/docs/files' && get) return json(send, res, docs.files(q('repo')));
    if (p === '/api/docs/file' && get) return json(send, res, await docs.markdown(q('repo'), q('path')));
    if (p === '/api/docs/raw' && get) {
      const r = q('wiki') ? await wiki.raw(q('repo'), q('path')) : await docs.raw(q('repo'), q('path'));
      if (!r) return send(res, 404, { error: 'not found' });
      const isPdf = r.type === 'application/pdf';
      res.writeHead(200, {
        'Content-Type': r.type,
        'Content-Length': r.body.length,
        'Cache-Control': 'private, max-age=3600',
        'Content-Disposition': `inline; filename="${r.name.replace(/[^\w.-]+/g, '_')}"`,
        // PDFs are shown in an <iframe> on our own page; everything else
        // (SVG especially) is locked down so it can never run script.
        'X-Frame-Options': isPdf ? 'SAMEORIGIN' : 'DENY',
        'Content-Security-Policy': isPdf ? "frame-ancestors 'self'" : "default-src 'none'; style-src 'unsafe-inline'; sandbox; frame-ancestors 'none'",
      });
      return res.end(req.method === 'HEAD' ? undefined : r.body);
    }

    if (p === '/api/wiki' && get) return send(res, 200, wiki.overview());
    if (p === '/api/wiki/repo' && get) return json(send, res, wiki.repo(q('repo')));
    if (p === '/api/wiki/page' && get) return json(send, res, await wiki.page(q('repo'), q('id')));

    return false;
  }

  return {
    ready: Promise.all([decisions.ready, docs.ready, wiki.ready, chats.ready, racky.ready]),
    decisions,
    docs,
    wiki,
    chats,
    racky,
    collectors: [docs.collector, wiki.collector, chats.collector, ...(racky.enabled ? [racky.collector] : [])],
    summary,
    search,
    handle,
  };
}
