// Launch checklist from a Markdown file in the repo: "- [x] done" items,
// grouped by heading. An open item counts as a blocker when it says so
// ("blocker", "[blocker]", "🚫", "P0") or sits under a heading that does.
const BLOCKER = /\bblock(ers?|ing)\b|🚫|⛔|\bP0\b/i;

export function parseChecklist(text) {
  const sections = [];
  let cur = { title: null, done: 0, total: 0, blockers: 0, blockerHeading: false };
  const open = [];
  const push = () => { if (cur.total) sections.push(cur); };
  for (const raw of text.replace(/^﻿/, '').split(/\r?\n/)) {
    const h = /^(#{1,6})\s+(.*?)\s*#*$/.exec(raw);
    if (h) {
      push();
      cur = { title: h[2].replace(/[*_`]/g, '').trim(), done: 0, total: 0, blockers: 0, blockerHeading: BLOCKER.test(h[2]) };
      continue;
    }
    const m = /^\s*(?:[-*+]|\d+[.)])\s+\[([ xX✓✔~-])\]\s+(.*)$/.exec(raw);
    if (!m) continue;
    const done = m[1] !== ' ';
    cur.total += 1;
    if (done) cur.done += 1;
    else {
      const blocker = cur.blockerHeading || BLOCKER.test(m[2]);
      if (blocker) cur.blockers += 1;
      open.push({ text: m[2].replace(/[*_`]/g, '').trim().slice(0, 160), section: cur.title, blocker });
    }
  }
  push();
  const done = sections.reduce((a, s) => a + s.done, 0);
  const total = sections.reduce((a, s) => a + s.total, 0);
  return {
    done,
    total,
    percent: total ? Math.round((done / total) * 100) : null,
    blockers: sections.reduce((a, s) => a + s.blockers, 0),
    sections: sections.map(({ blockerHeading, ...s }) => s),
    // Blockers first, then the rest in file order.
    next: [...open.filter((o) => o.blocker), ...open.filter((o) => !o.blocker)].slice(0, 8),
  };
}
