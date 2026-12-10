// Usage panel: Claude 5-hour and weekly windows, plus Gemini CLI and
// Antigravity activity. Renders from /api/state (the 'ops:state' event).
const $ = (sel) => document.querySelector(sel);
const esc = (v) =>
  String(v ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
function ago(iso) {
  if (!iso) return 'never';
  const s = Math.max(0, (Date.now() - Date.parse(iso)) / 1000);
  if (s < 60) return `${Math.round(s)}s ago`;
  if (s < 3600) return `${Math.round(s / 60)}m ago`;
  if (s < 86400) return `${Math.round(s / 3600)}h ago`;
  return `${Math.round(s / 86400)}d ago`;
}
function until(ms) {
  if (!ms) return '';
  const m = Math.max(0, Math.round((ms - Date.now()) / 60000));
  if (m < 60) return `${m}m`;
  if (m < 48 * 60) return `${Math.floor(m / 60)}h ${m % 60}m`;
  return `${Math.floor(m / 1440)}d ${Math.floor((m % 1440) / 60)}h`;
}
const at = (ms) => new Date(ms).toLocaleString([], { weekday: 'short', hour: 'numeric', minute: '2-digit' });
function count(n) {
  if (n == null) return '–';
  if (n >= 1e9) return `${(n / 1e9).toFixed(1)}B`;
  if (n >= 1e6) return `${(n / 1e6).toFixed(1)}M`;
  if (n >= 1e3) return `${(n / 1e3).toFixed(n >= 1e4 ? 0 : 1)}k`;
  return String(n);
}

const SOURCE = {
  exact: ['ok', 'exact', 'Reported by Claude Code (same as /usage)'],
  calibrated: ['info', 'estimate', 'Estimated from transcript tokens, calibrated against the last exact report'],
  budget: ['info', 'estimate', 'Estimated from transcript tokens against your CLAUDE_*_BUDGET setting'],
  idle: ['', 'idle', 'No message in the last 5 hours, so no window is open'],
};

function windowCard(title, w, warn) {
  const p = w.percent;
  const value = p?.value;
  const [cls, label, tip] = SOURCE[p?.source] || ['', 'tokens only', 'No exact report or budget yet: install the status line (README) to get a %'];
  const level = value >= 95 ? 'bad' : value >= warn ? 'warn' : '';
  const reset = w.end && (w.anchored || title.startsWith('5'))
    ? `${w.anchored ? 'resets' : '≈ resets'} in ${until(w.end)} · ${at(w.end)}`
    : 'rolling 7 days (reset day unknown until the status line reports)';
  const t = w.tokens || {};
  return `
    <div class="card ${level === 'bad' ? 'attention' : ''}">
      <div class="card-head"><h3>Claude · ${esc(title)}</h3><span class="pill ${cls}" title="${esc(tip)}">${esc(label)}</span></div>
      <div class="meter"><b class="${level}">${value != null ? `${p.source === 'exact' ? '' : '≈ '}${Math.round(value)}%` : count(w.weighted)}</b>
        <span class="muted">${value != null ? 'of limit used' : 'weighted tokens'}</span></div>
      ${value != null ? `<div class="bar ${level}"><span data-w="${Math.min(100, value).toFixed(1)}"></span></div>` : ''}
      <div class="row"><span class="k">Window</span><span>${w.start || w.end ? esc(reset) : 'not started'}</span></div>
      <div class="row"><span class="k">Messages</span><span>${w.messages}</span></div>
      <div class="row"><span class="k">Tokens in / out</span><span>${count(t.input)} / ${count(t.output)}</span></div>
      <div class="row"><span class="k">Cache write / read</span><span>${count(t.cacheWrite)} / ${count(t.cacheRead)}</span></div>
      ${w.models?.length ? `<div class="chips">${w.models.slice(0, 4).map((m) => `<span class="chip">${esc(m.model.replace(/^claude-/, ''))} ${count(m.weighted)}</span>`).join('')}</div>` : ''}
      ${p?.at && p.source !== 'exact' ? `<div class="muted">Calibrated ${ago(p.at)}</div>` : ''}
    </div>`;
}

function otherCard(d) {
  const g = d.gemini;
  const a = d.antigravity;
  if (!g && !a) return '';
  const rows = [];
  if (a) {
    rows.push(`<div class="row"><span class="k">Antigravity 5h / 24h</span><span>${a.fiveHour.conversations} / ${a.day.conversations} conversations</span></div>`);
    rows.push(`<div class="row"><span class="k">Antigravity 7 days</span><span>${a.week.conversations} conversations · ${a.week.steps} steps</span></div>`);
  }
  if (g) {
    const tok = (w) => (w.hasTokens ? ` · ${count(w.tokens)} tokens` : '');
    rows.push(`<div class="row"><span class="k">Gemini CLI 5h</span><span>${g.fiveHour.messages} replies${tok(g.fiveHour)}</span></div>`);
    rows.push(`<div class="row"><span class="k">Gemini CLI 24h</span><span>${g.day.messages} replies${tok(g.day)}</span></div>`);
  }
  return `
    <div class="card">
      <div class="card-head"><h3>Gemini &amp; Antigravity</h3><span class="pill" title="Google keeps no quota data on disk">activity only</span></div>
      ${rows.join('')}
      <div class="muted">Google doesn't store quota or limits locally, so this is activity, not a % of your plan.</div>
    </div>`;
}

function render(state) {
  const u = state.collectors.usage;
  const el = $('#usage');
  if (!u?.data) { el.innerHTML = `<div class="empty">${u?.error ? esc(u.error) : 'Collecting…'}</div>`; return; }
  const d = u.data;
  const c = d.claude;
  $('#usage-meta').textContent = `${c.exact ? `exact report ${ago(c.exact.at)}` : 'no exact report yet'} · ${ago(u.updatedAt)}`;
  if (!c.configured) {
    el.innerHTML = `<div class="empty">Mount your ~/.claude folder at /agents/claude to see Claude usage.</div>${otherCard(d)}`;
    return;
  }
  el.innerHTML = windowCard('5-hour', c.fiveHour, d.warnPercent) + windowCard('weekly', c.weekly, d.warnPercent) + otherCard(d)
    + (c.error ? `<div class="error">${esc(c.error)}</div>` : '');
  el.querySelectorAll('[data-w]').forEach((b) => { b.style.width = `${b.dataset.w}%`; });
}

window.addEventListener('ops:state', (e) => render(e.detail));
