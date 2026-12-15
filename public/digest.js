// Digest view: the morning digest, plus the phone alert settings.
// Push needs a service worker and, on iPhone/iPad, the app installed to the
// Home Screen (Safari only allows Web Push for installed web apps).
const $ = (sel) => document.querySelector(sel);

const esc = (v) =>
  String(v ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
function ago(iso) {
  if (!iso) return 'never';
  const s = Math.max(0, (Date.now() - Date.parse(iso)) / 1000);
  if (s < 60) return 'just now';
  if (s < 3600) return `${Math.round(s / 60)}m ago`;
  if (s < 86400) return `${Math.round(s / 3600)}h ago`;
  return `${Math.round(s / 86400)}d ago`;
}
const safeUrl = (u) => (typeof u === 'string' && (/^https:\/\//.test(u) || u.startsWith('/')) ? u : '');

async function api(method, path, body) {
  const res = await fetch(path, {
    method,
    headers: body ? { 'Content-Type': 'application/json' } : {},
    body: body ? JSON.stringify(body) : undefined,
    cache: 'no-store',
  });
  if (res.status === 401) { location.href = '/login'; return null; }
  const out = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(out.error || `HTTP ${res.status}`);
  return out;
}

// ---- digest ---------------------------------------------------------------
let digests = [];
let picked = 0;

async function loadDigest() {
  try {
    const out = await api('GET', '/api/digest');
    if (!out) return;
    digests = out.items || [];
    picked = Math.min(picked, Math.max(0, digests.length - 1));
    renderDigest();
  } catch (err) {
    $('#digest-sections').innerHTML = `<div class="error">${esc(err.message)}</div>`;
  }
}

const dayLabel = (d, i) => {
  if (i === 0) return 'Latest';
  return new Date(`${d.date}T12:00:00`).toLocaleDateString(undefined, { weekday: 'short', month: 'short', day: 'numeric' });
};

function renderDigest() {
  $('#digest-days').innerHTML = digests.slice(0, 7).map((d, i) =>
    `<button class="chip-btn ${i === picked ? 'on' : ''}" data-i="${i}">${esc(dayLabel(d, i))}</button>`).join('');
  const d = digests[picked];
  if (!d) {
    $('#digest-headline').textContent = '';
    $('#digest-meta').textContent = '';
    $('#digest-sections').innerHTML = '<div class="empty">No digest yet. One is built every morning, or tap “Make one now”.</div>';
    return;
  }
  $('#digest-meta').textContent = `${d.scheduled ? 'scheduled' : 'on demand'} · ${new Date(d.at).toLocaleString(undefined, { weekday: 'short', hour: 'numeric', minute: '2-digit' })}`;
  $('#digest-headline').textContent = d.headline;
  $('#digest-sections').innerHTML = d.sections.map((s) => `
    <div class="card digest-${esc(s.id)}">
      <div class="card-head"><h3>${esc(s.title)}</h3><span class="pill ${s.id === 'failing' && s.items.length ? 'bad' : s.id === 'merged' && s.items.length ? 'ok' : ''}">${s.items.length}</span></div>
      ${s.note ? `<p class="muted">${esc(s.note)}</p>` : ''}
      ${s.items.length ? `<ul class="digest-list">${s.items.map((i) => {
        const url = safeUrl(i.url);
        const text = url ? `<a href="${esc(url)}"${url.startsWith('http') ? ' target="_blank" rel="noopener"' : ''}>${esc(i.text)}</a>` : esc(i.text);
        return `<li class="${esc(i.level || '')}"><span class="pii">${text}</span>${i.sub ? `<div class="muted pii">${esc(i.sub)}</div>` : ''}</li>`;
      }).join('')}</ul>` : `<p class="muted">${s.id === 'failing' ? 'All green.' : 'Nothing.'}</p>`}
    </div>`).join('');
}

$('#digest-days').addEventListener('click', (e) => {
  const b = e.target.closest('button[data-i]');
  if (!b) return;
  picked = Number(b.dataset.i);
  renderDigest();
});
$('#digest-run').addEventListener('click', async (e) => {
  const btn = e.currentTarget;
  btn.disabled = true;
  btn.textContent = 'Building…';
  try {
    await api('POST', '/api/digest/run', { push: false });
    picked = 0;
    await loadDigest();
  } catch (err) {
    alertsNote(err.message);
  } finally {
    btn.disabled = false;
    btn.textContent = 'Make one now';
  }
});

// ---- phone alerts -----------------------------------------------------------
let info = null;
let currentSub = null;

const isIos = () => /iPad|iPhone|iPod/.test(navigator.userAgent) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
const isStandalone = () => window.matchMedia('(display-mode: standalone)').matches || navigator.standalone === true;
const pushSupported = () => 'serviceWorker' in navigator && 'PushManager' in window && 'Notification' in window;

function keyBytes(b64) {
  const s = (b64 + '='.repeat((4 - (b64.length % 4)) % 4)).replace(/-/g, '+').replace(/_/g, '/');
  return Uint8Array.from(atob(s), (c) => c.charCodeAt(0));
}

function deviceLabel() {
  const ua = navigator.userAgent;
  const os = /iPhone/.test(ua) ? 'iPhone' : /iPad/.test(ua) || isIos() ? 'iPad' : /Android/.test(ua) ? 'Android' : /Mac/.test(ua) ? 'Mac' : /Windows/.test(ua) ? 'Windows' : /Linux/.test(ua) ? 'Linux' : 'Device';
  const br = /Edg\//.test(ua) ? 'Edge' : /Firefox\//.test(ua) ? 'Firefox' : /Chrome\//.test(ua) ? 'Chrome' : /Safari\//.test(ua) ? 'Safari' : '';
  return `${os}${br ? ` · ${br}` : ''}${isStandalone() ? ' (app)' : ''}`;
}

function alertsNote(text) {
  $('#alerts-saved').textContent = text;
  clearTimeout(alertsNote.t);
  alertsNote.t = setTimeout(() => { $('#alerts-saved').textContent = ''; }, 3000);
}

async function swReg() {
  return navigator.serviceWorker.ready;
}

async function loadAlerts() {
  try {
    if (pushSupported()) currentSub = await (await swReg()).pushManager.getSubscription();
    const out = await api('GET', `/api/notify${currentSub ? `?endpoint=${encodeURIComponent(currentSub.endpoint)}` : ''}`);
    if (!out) return;
    info = out;
    // The browser has a subscription the server lost (or the server's keys
    // changed): re-register it quietly.
    if (currentSub && !out.devices.some((d) => d.current)) {
      await api('POST', '/api/notify/subscribe', { subscription: currentSub.toJSON(), label: deviceLabel() });
      info = await api('GET', `/api/notify?endpoint=${encodeURIComponent(currentSub.endpoint)}`);
    }
    renderAlerts();
  } catch (err) {
    $('#push-hint').textContent = err.message;
  }
}

function setPushState(text, cls) {
  const el = $('#push-state');
  el.className = `pill ${cls || ''}`;
  el.innerHTML = `<span class="dot"></span>${esc(text)}`;
}

function renderDevice() {
  const on = $('#push-on');
  const off = $('#push-off');
  const testBtn = $('#push-test');
  on.hidden = true; off.hidden = true; testBtn.hidden = true;
  if (!pushSupported()) {
    if (isIos() && !isStandalone()) {
      setPushState('install first', 'warn');
      $('#push-hint').innerHTML = 'On iPhone and iPad, alerts only work from the installed app. In Safari tap Share → <b>Add to Home Screen</b>, open Ops from the Home Screen, then come back here. Needs iOS 16.4 or newer.';
    } else {
      setPushState('not supported', 'bad');
      $('#push-hint').textContent = 'This browser can’t receive Web Push. Try Chrome, Edge, Firefox or Safari 16.4+.';
    }
    return;
  }
  if (Notification.permission === 'denied') {
    setPushState('blocked', 'bad');
    $('#push-hint').textContent = 'Notifications are blocked for this site. Allow them in the browser or system settings (iOS: Settings → Notifications → Ops), then reload.';
    return;
  }
  if (currentSub) {
    setPushState('on', 'ok');
    $('#push-hint').textContent = info?.quietNow ? `Quiet hours now: alerts are held${info.held ? ` (${info.held} waiting)` : ''}.` : 'This device gets the alerts picked on the right.';
    off.hidden = false;
    testBtn.hidden = false;
  } else {
    setPushState('off', '');
    $('#push-hint').textContent = isIos() ? 'Tap to allow notifications for the installed app.' : 'Turn on to get alerts on this device, even when the app is closed.';
    on.hidden = false;
  }
}

function renderAlerts() {
  if (!info) return;
  renderDevice();
  const s = info.settings;
  $('#alerts-meta').textContent = `${info.devices.length} device${info.devices.length === 1 ? '' : 's'}${info.quietNow ? ' · quiet hours' : ''}`;
  $('#push-devices').innerHTML = info.devices.map((d) => `
    <div class="item">
      <div class="item-main">
        <div class="one-line">${esc(d.label)}${d.current ? ' <span class="chip">this one</span>' : ''}</div>
        <div class="muted">${d.lastError ? `<span class="error">last push failed: ${esc(d.lastError)}</span>` : `last alert ${esc(ago(d.lastOkAt))}`} · added ${esc(ago(d.createdAt))}</div>
      </div>
      <button class="btn ghost" data-remove="${esc(d.id)}" title="Stop alerts on this device">Remove</button>
    </div>`).join('') || '<div class="muted">No devices yet.</div>';

  $('#alert-types').innerHTML = info.types.map((t) => `
    <label class="check toggle"><input type="checkbox" name="types.${esc(t.id)}" ${s.types[t.id] ? 'checked' : ''}>
      <span><b>${esc(t.label)}</b><br><span class="muted">${esc(t.hint)}</span></span></label>`).join('');
  const f = $('#alerts-form');
  // Don't clobber a field the user is editing.
  const set = (name, v) => {
    const el = f.elements[name];
    if (!el || el === document.activeElement) return;
    if (el.type === 'checkbox') el.checked = Boolean(v);
    else el.value = v;
  };
  set('quiet.enabled', s.quiet.enabled);
  set('quiet.start', s.quiet.start);
  set('quiet.end', s.quiet.end);
  set('quiet.urgent', s.quiet.urgent);
  set('digest.enabled', s.digest.enabled);
  set('digest.time', s.digest.time);
  set('timezone', s.timezone);
  set('hideDetails', s.hideDetails);
  $('#muted-repos').innerHTML = (s.muted || []).map((k) => `<span class="chip muted-chip"><a href="#repo/${encodeURIComponent(k)}" class="pii">${esc(k)}</a><button type="button" class="icon-btn" data-unmute="${esc(k)}" title="Unmute" aria-label="Unmute ${esc(k)}">×</button></span>`).join('') || '<span class="muted">None</span>';
  $('#digest-title').textContent = s.digest.enabled ? `Morning digest · ${s.digest.time}` : 'Digest';

  $('#alerts-log-meta').textContent = info.log.length ? `last ${info.log.length}` : '';
  const STATUS = { sent: 'ok', held: 'warn', 'no devices': '', failed: 'bad' };
  $('#alerts-log').innerHTML = info.log.map((l) => `
    <div class="item">
      <div class="item-main">
        <div class="one-line pii">${esc(l.title)}</div>
        ${l.body ? `<div class="muted one-line pii">${esc(l.body)}</div>` : ''}
      </div>
      <span class="pill ${STATUS[l.status] ?? ''}">${esc(l.status)}</span>
      <span class="muted">${esc(ago(l.at))}</span>
    </div>`).join('') || '<div class="muted">Nothing sent yet.</div>';
}

$('#push-on').addEventListener('click', async (e) => {
  const btn = e.currentTarget;
  btn.disabled = true;
  try {
    // Must run straight from the tap: Safari only asks inside a user gesture.
    const perm = await Notification.requestPermission();
    if (perm !== 'granted') { renderDevice(); return; }
    const reg = await swReg();
    let sub = await reg.pushManager.getSubscription();
    if (!sub) sub = await reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: keyBytes(info.publicKey) });
    await api('POST', '/api/notify/subscribe', { subscription: sub.toJSON(), label: deviceLabel() });
    currentSub = sub;
    await loadAlerts();
    alertsNote('Alerts on');
  } catch (err) {
    $('#push-hint').textContent = `Couldn’t turn on alerts: ${err.message}`;
  } finally {
    btn.disabled = false;
  }
});

$('#push-off').addEventListener('click', async () => {
  if (!currentSub) return;
  const endpoint = currentSub.endpoint;
  await currentSub.unsubscribe().catch(() => {});
  await api('POST', '/api/notify/unsubscribe', { endpoint }).catch(() => {});
  currentSub = null;
  await loadAlerts();
});

$('#push-test').addEventListener('click', async (e) => {
  const btn = e.currentTarget;
  btn.disabled = true;
  try {
    const r = await api('POST', '/api/notify/test', { endpoint: currentSub?.endpoint || '' });
    alertsNote(r.sent ? 'Test sent' : `Not sent${r.reason ? `: ${r.reason}` : ''}`);
    await loadAlerts();
  } catch (err) {
    alertsNote(err.message);
  } finally {
    setTimeout(() => { btn.disabled = false; }, 2000);
  }
});

$('#push-devices').addEventListener('click', async (e) => {
  const b = e.target.closest('button[data-remove]');
  if (!b) return;
  const mine = info.devices.find((d) => d.id === b.dataset.remove)?.current;
  if (mine && currentSub) { await currentSub.unsubscribe().catch(() => {}); currentSub = null; }
  await api('POST', '/api/notify/unsubscribe', { id: b.dataset.remove });
  await loadAlerts();
});

// Every change saves straight away.
$('#alerts-form').addEventListener('change', async (e) => {
  const el = e.target;
  if (!el.name) return;
  if (!el.checkValidity()) { alertsNote('Check that field'); return; }
  const v = el.type === 'checkbox' ? el.checked : el.value;
  const [a, b] = el.name.split('.');
  const body = b ? { [a]: { [b]: v } } : { [a]: v };
  try {
    const out = await api('POST', '/api/notify/settings', body);
    info.settings = out.settings;
    alertsNote('Saved');
    renderAlerts();
  } catch (err) {
    alertsNote(err.message);
    loadAlerts();
  }
});
$('#alerts-form').addEventListener('submit', (e) => e.preventDefault());
$('#muted-repos').addEventListener('click', async (e) => {
  const b = e.target.closest('[data-unmute]');
  if (!b) return;
  try {
    const out = await api('POST', '/api/notify/settings', { muted: (info.settings.muted || []).filter((k) => k !== b.dataset.unmute) });
    info.settings = out.settings;
    alertsNote('Saved');
    renderAlerts();
  } catch (err) { alertsNote(err.message); }
});

try {
  $('#tz-list').innerHTML = Intl.supportedValuesOf('timeZone').map((z) => `<option value="${esc(z)}">`).join('');
} catch { /* older browsers: free text */ }

// Polls only while the view is open.
let timer = null;
function onRoute() {
  const active = location.hash === '#digest';
  clearInterval(timer);
  timer = null;
  if (!active) return;
  loadDigest();
  loadAlerts();
  timer = setInterval(() => { if (!document.hidden) { loadDigest(); loadAlerts(); } }, 60_000);
}
window.addEventListener('hashchange', onRoute);
onRoute();
