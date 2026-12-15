// Phone navigation: a bottom bar with the four views used most (Home, Calls,
// Feed, Docket) and a "More" sheet with the rest. The desktop tab strip stays
// the source of truth: the sheet is built from it and the bar's badges mirror
// its badges, so modules keep setting the badges they already set.
const $ = (sel) => document.querySelector(sel);

const sheet = $('#more-sheet');
const bottomViews = () => [...document.querySelectorAll('.bottombar [data-view]')].map((a) => a.dataset.view);

function buildSheet() {
  const keep = new Set(bottomViews());
  $('#more-links').innerHTML = '';
  for (const tab of document.querySelectorAll('.tabs .tab')) {
    if (keep.has(tab.dataset.view)) continue;
    const a = tab.cloneNode(true);
    a.className = `sheet-link${tab.classList.contains('on') ? ' on' : ''}`;
    a.querySelectorAll('[id]').forEach((n) => n.removeAttribute('id'));
    $('#more-links').append(a);
  }
}

function mirrorBadges() {
  for (const m of document.querySelectorAll('.bottombar [data-mirror]')) {
    const src = document.getElementById(m.dataset.mirror);
    if (!src) continue;
    m.hidden = src.hidden;
    m.textContent = src.textContent;
  }
  // "More" gets a dot when any view hidden behind it has a badge.
  const keep = new Set(bottomViews());
  const hidden = [...document.querySelectorAll('.tabs .tab')]
    .filter((t) => !keep.has(t.dataset.view))
    .some((t) => { const b = t.querySelector('.badge'); return b && !b.hidden && b.textContent.trim() && b.textContent.trim() !== '0'; });
  $('#more-badge').hidden = !hidden;
}

new MutationObserver(mirrorBadges).observe(document.querySelector('.tabs'), { subtree: true, childList: true, characterData: true, attributes: true, attributeFilter: ['hidden'] });
mirrorBadges();

$('#more-btn').addEventListener('click', () => { buildSheet(); sheet.showModal(); });
// Picking a view closes the sheet; tapping the backdrop closes it too.
sheet.addEventListener('click', (e) => {
  if (e.target.closest('a.sheet-link') || e.target === sheet) sheet.close();
});
window.addEventListener('hashchange', () => { if (sheet.open) sheet.close(); });
window.addEventListener('ops:state', (e) => { $('#more-logout').hidden = !e.detail.authEnabled; });
