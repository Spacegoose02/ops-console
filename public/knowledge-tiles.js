// Tiles for the tile home (public/tiles.js registry). Uses the event hook so
// this file works whether or not the registry has loaded yet.
const plural = (n, one, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;
const day = (iso) => (iso ? new Date(iso).toLocaleDateString([], { month: 'short', day: 'numeric' }) : '');

window.dispatchEvent(new CustomEvent('ops:tiles', {
  detail: [
    {
      id: 'decisions',
      title: 'Decisions Log',
      icon: '🗂️',
      href: '#decisions',
      order: 65,
      render(state) {
        const d = state.knowledge?.decisions;
        if (!d) return null;
        return {
          count: d.total,
          line: d.total ? `${d.last7d} this week` : 'Nothing settled yet',
          tone: d.last7d ? 'ok' : 'info',
          sub: d.latestAt ? `Latest ${day(d.latestAt)} · search decisions, docs & chats` : 'Search decisions, docs & past chats',
        };
      },
    },
    {
      id: 'docs',
      title: 'Docs & PDFs',
      icon: '📄',
      href: '#docs',
      order: 75,
      render(state) {
        const d = state.knowledge?.docs;
        if (!d) return null;
        const n = d.markdown + d.pdfs;
        return {
          count: n,
          line: d.updatedAt ? `${d.markdown} Markdown · ${plural(d.pdfs, 'PDF')}` : 'Indexing…',
          tone: d.updatedAt ? 'ok' : 'info',
          sub: `Across ${plural(d.repos, 'repo')} · styled Markdown & inline PDFs`,
        };
      },
    },
    {
      id: 'wiki',
      title: 'Live Wiki',
      icon: '📚',
      href: '#wiki',
      order: 76,
      render(state) {
        const w = state.knowledge?.wiki;
        if (!w) return null;
        return {
          count: w.pages,
          line: `${plural(w.repos, 'repo')} · ${plural(w.wikis, 'GitHub wiki')}`,
          tone: w.pages ? 'ok' : 'info',
          sub: 'READMEs, docs/ folders and GitHub wikis',
        };
      },
    },
  ],
}));
