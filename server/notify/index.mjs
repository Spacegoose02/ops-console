// Stage 4: phone alerts over Web Push.
//
// notify(type, payload) is the whole API (see ./bus.mjs for the import other
// modules use). It checks the type's toggle, dedupes on payload.key, holds
// alerts during quiet hours (they arrive as one bundle when quiet hours end)
// and pushes to every subscribed device.
//
// Files in /data:
//   vapid.json            this server's VAPID key pair (made on first start)
//   push-subs.json        subscribed devices
//   notify-settings.json  toggles, quiet hours, digest time
//   notify-state.json     dedupe marks, held alerts, recent alert log
import { generateVapidKeys, vapidKeyObject, sendPush } from './webpush.mjs';
import crypto from 'node:crypto';

export const TYPES = {
  'needs-you': { label: 'Agent needs you', hint: 'A question, plan or permission prompt (Feed or Calls)', repeatMinutes: 10, urgency: 'high' },
  'agent-done': { label: 'Agent finished work', hint: 'A session went quiet after working', repeatMinutes: 360 },
  'task-stuck': { label: 'Inbox task stuck', hint: 'The session working on a task went silent without reporting back', repeatMinutes: 1440 },
  'ci-failing': { label: 'CI failing', hint: 'Default branch CI turned red', repeatMinutes: 720 },
  'repo-drift': { label: 'Forgejo out of sync', hint: 'A Forgejo copy stayed out of sync with GitHub', repeatMinutes: 1440 },
  'watcher-down': { label: 'Watcher or agent down', hint: 'A collector keeps failing, or an agent went offline', repeatMinutes: 360, urgency: 'high' },
  'container-down': { label: 'Container down', hint: 'A Docker container stopped or is unhealthy', repeatMinutes: 360, urgency: 'high' },
  'backup-failed': { label: 'Backup problems', hint: 'A backup failed or is overdue', repeatMinutes: 720 },
  usage: { label: 'Usage limits', hint: 'An agent plan is close to its usage limit', repeatMinutes: 360 },
  disk: { label: 'Disk space', hint: 'A disk crossed the warning or critical level', repeatMinutes: 720 },
  digest: { label: 'Morning digest', hint: 'One push a day with the summary', repeatMinutes: 0 },
  system: { label: 'Other alerts', hint: 'Anything else the console reports', repeatMinutes: 360 },
};

const HHMM = /^([01]\d|2[0-3]):([0-5]\d)$/;
const str = (v, n) => (typeof v === 'string' ? v.slice(0, n) : '');
const clip = (t = '', n) => (t.length > n ? `${t.slice(0, n - 1)}…` : t);

export function defaultSettings(config = {}) {
  return {
    types: Object.fromEntries(Object.keys(TYPES).map((t) => [t, true])),
    quiet: { enabled: false, start: '22:00', end: '07:00', urgent: true },
    digest: { enabled: true, time: config.digestTime || '08:00' },
    timezone: config.timezone || 'America/New_York',
    hideDetails: false,
    muted: [],
  };
}

/** Same rule as the focus view: last path segment, lowercased. */
export const repoKey = (name) => (String(name ?? '').trim().split(/[\\/]+/).filter(Boolean).at(-1) || '').replace(/\.git$/i, '').toLowerCase();

export function validTimezone(tz) {
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: tz });
    return true;
  } catch {
    return false;
  }
}

// Wall-clock parts in a time zone: { date: '2026-12-10', minutes: 480 }.
export function localClock(tz, now = Date.now()) {
  const parts = Object.fromEntries(
    new Intl.DateTimeFormat('en-CA', { timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' })
      .formatToParts(new Date(now))
      .map((p) => [p.type, p.value]),
  );
  return { date: `${parts.year}-${parts.month}-${parts.day}`, minutes: Number(parts.hour) * 60 + Number(parts.minute) };
}

const toMinutes = (hhmm) => {
  const m = HHMM.exec(hhmm || '');
  return m ? Number(m[1]) * 60 + Number(m[2]) : null;
};

export function inQuietHours(quiet, tz, now = Date.now()) {
  if (!quiet?.enabled) return false;
  const s = toMinutes(quiet.start);
  const e = toMinutes(quiet.end);
  if (s == null || e == null || s === e) return false;
  const { minutes } = localClock(tz, now);
  return s < e ? minutes >= s && minutes < e : minutes >= s || minutes < e;
}

export function sanitizeSettings(input = {}, current) {
  const out = structuredClone(current);
  if (input.types && typeof input.types === 'object') {
    for (const t of Object.keys(TYPES)) if (typeof input.types[t] === 'boolean') out.types[t] = input.types[t];
  }
  if (input.quiet && typeof input.quiet === 'object') {
    if (typeof input.quiet.enabled === 'boolean') out.quiet.enabled = input.quiet.enabled;
    if (typeof input.quiet.urgent === 'boolean') out.quiet.urgent = input.quiet.urgent;
    for (const k of ['start', 'end']) {
      if (input.quiet[k] != null) {
        if (!HHMM.test(input.quiet[k])) throw Object.assign(new Error(`quiet.${k} must be HH:MM`), { status: 400 });
        out.quiet[k] = input.quiet[k];
      }
    }
  }
  if (input.digest && typeof input.digest === 'object') {
    if (typeof input.digest.enabled === 'boolean') out.digest.enabled = input.digest.enabled;
    if (input.digest.time != null) {
      if (!HHMM.test(input.digest.time)) throw Object.assign(new Error('digest.time must be HH:MM'), { status: 400 });
      out.digest.time = input.digest.time;
    }
  }
  if (input.timezone != null) {
    if (typeof input.timezone !== 'string' || !validTimezone(input.timezone)) throw Object.assign(new Error('unknown time zone'), { status: 400 });
    out.timezone = input.timezone;
  }
  if (typeof input.hideDetails === 'boolean') out.hideDetails = input.hideDetails;
  if (Array.isArray(input.muted)) {
    out.muted = [...new Set(input.muted.filter((x) => typeof x === 'string').map(repoKey).filter((k) => k && k.length <= 100))].slice(0, 200);
  }
  if (!Array.isArray(out.muted)) out.muted = [];
  return out;
}

export async function loadVapid(store, config = {}) {
  if (config.vapidPublicKey && config.vapidPrivateKey) {
    const keys = { publicKey: config.vapidPublicKey, privateKey: config.vapidPrivateKey };
    vapidKeyObject(keys); // throws on a bad pair
    return keys;
  }
  const saved = await store.read('vapid');
  if (saved?.publicKey && saved?.privateKey) return saved;
  const keys = { ...generateVapidKeys(), createdAt: new Date().toISOString() };
  await store.write('vapid', keys);
  return keys;
}

export function createNotifier({ store, config = {}, fetchImpl, log = console, now = () => Date.now() }) {
  let vapid = null;
  let settings = defaultSettings(config);
  let subs = [];
  let state = { sent: {}, held: [], log: [] };
  const subject = config.vapidSubject || 'https://github.com/Spacegoose02/ops-console';
  const tickHooks = [];
  let timer = null;

  const ready = (async () => {
    vapid = await loadVapid(store, config);
    const saved = await store.read('notify-settings');
    if (saved) settings = sanitizeSettings(saved, defaultSettings(config));
    subs = (await store.read('push-subs', { subs: [] }))?.subs || [];
    const st = await store.read('notify-state');
    if (st) state = { sent: st.sent || {}, held: st.held || [], log: st.log || [] };
  })();

  let chain = Promise.resolve();
  const serial = (fn) => {
    const next = chain.then(fn);
    chain = next.catch(() => {});
    return next;
  };
  const saveState = () => store.write('notify-state', state);
  const saveSubs = () => store.write('push-subs', { subs });

  function record(entry) {
    state.log.unshift({ at: new Date(now()).toISOString(), ...entry });
    state.log = state.log.slice(0, 100);
  }

  function pruneSent() {
    const cutoff = now() - 7 * 86400_000;
    for (const [k, t] of Object.entries(state.sent)) if (Date.parse(t) < cutoff) delete state.sent[k];
  }

  function toPayload(type, p) {
    const label = TYPES[type]?.label || TYPES.system.label;
    const hide = settings.hideDetails && type !== 'digest';
    return {
      title: hide ? label : clip(str(p.title, 200) || label, 120),
      body: hide ? 'Open the console for details.' : clip(str(p.body, 2000), 400),
      url: str(p.url, 300).startsWith('/') ? str(p.url, 300) : '/',
      tag: clip(`${type}:${str(p.key, 200) || crypto.randomBytes(4).toString('hex')}`, 120),
      type,
      ts: new Date(now()).toISOString(),
      // Buttons on the notification itself (live calls: answer from the lock screen).
      ...(p.call && Array.isArray(p.actions) && p.actions.length ? {
        call: str(p.call, 300),
        actions: p.actions.slice(0, 2).map((a) => ({ action: str(a.action, 100), title: clip(str(a.title, 60), 30) })).filter((a) => a.action && a.title),
      } : {}),
    };
  }

  // Sends one payload to every device; forgets devices the push service
  // says are gone.
  async function deliver(type, payload, targets = subs) {
    await ready;
    if (!targets.length) return { sent: 0, failed: 0, reason: 'no devices' };
    const meta = TYPES[type] || TYPES.system;
    let sent = 0;
    let failed = 0;
    const gone = new Set();
    await Promise.all(targets.map(async (s) => {
      try {
        const r = await sendPush(s, payload, {
          vapid, subject, fetchImpl, urgency: meta.urgency || 'normal',
          ttl: type === 'digest' ? 6 * 3600 : 24 * 3600,
          topic: type === 'digest' ? 'digest' : undefined,
        });
        if (r.ok) {
          sent += 1;
          s.lastOkAt = payload.ts;
          s.lastError = null;
        } else {
          failed += 1;
          s.lastError = `${r.status} ${r.error || ''}`.trim();
          if (r.gone) gone.add(s.id);
        }
      } catch (err) {
        failed += 1;
        s.lastError = err.message;
      }
    }));
    if (gone.size) {
      subs = subs.filter((s) => !gone.has(s.id));
      log.warn?.(`[notify] removed ${gone.size} expired device(s)`);
    }
    await saveSubs();
    return { sent, failed, removed: gone.size };
  }

  async function notify(type, p = {}) {
    await ready;
    return serial(async () => {
      const toggle = TYPES[type] ? type : 'system';
      const payload = toPayload(TYPES[type] ? type : 'system', p);
      const entry = { type: toggle, title: payload.title, body: payload.body, url: payload.url };
      if (!settings.types[toggle]) {
        return { sent: 0, reason: 'off' };
      }
      if (p.repo && settings.muted?.includes(repoKey(p.repo))) {
        record({ ...entry, status: 'muted' });
        await saveState();
        return { sent: 0, reason: 'muted' };
      }
      const key = str(p.key, 300);
      const dedupe = key ? `${type}|${key}` : null;
      const windowMs = (TYPES[toggle].repeatMinutes ?? 360) * 60_000;
      if (dedupe && state.sent[dedupe] && now() - Date.parse(state.sent[dedupe]) < windowMs) {
        return { sent: 0, reason: 'duplicate' };
      }
      if (dedupe) state.sent[dedupe] = new Date(now()).toISOString();
      pruneSent();
      if (!p.bypassQuiet && inQuietHours(settings.quiet, settings.timezone, now()) && !(p.urgent && settings.quiet.urgent)) {
        state.held.push(payload);
        state.held = state.held.slice(-50);
        record({ ...entry, status: 'held' });
        await saveState();
        return { sent: 0, reason: 'quiet hours', held: true };
      }
      const r = await deliver(toggle, payload);
      record({ ...entry, status: r.sent ? 'sent' : r.reason || 'failed', sent: r.sent });
      await saveState();
      return r;
    });
  }

  async function clear(type, key) {
    await ready;
    return serial(async () => {
      const k = `${type}|${key}`;
      if (state.sent[k]) {
        delete state.sent[k];
        await saveState();
      }
    });
  }

  // Delivers alerts held during quiet hours as one bundle.
  async function releaseHeld() {
    if (!state.held.length || inQuietHours(settings.quiet, settings.timezone, now())) return null;
    return serial(async () => {
      const held = state.held;
      state.held = [];
      const payload = held.length === 1
        ? held[0]
        : toPayload('system', {
          title: `${held.length} alerts during quiet hours`,
          body: held.slice(0, 6).map((h) => `• ${h.title}`).join('\n') + (held.length > 6 ? `\n+${held.length - 6} more` : ''),
          url: '/#digest',
          key: `quiet-${held[0].ts}`,
        });
      const r = await deliver(payload.type, payload);
      record({ type: 'system', title: payload.title, body: payload.body, url: payload.url, status: r.sent ? 'sent' : r.reason || 'failed', sent: r.sent });
      await saveState();
      return r;
    });
  }

  async function tick() {
    await ready;
    try {
      await releaseHeld();
    } catch (err) {
      log.warn?.(`[notify] release: ${err.message}`);
    }
    for (const fn of tickHooks) {
      try {
        await fn(now());
      } catch (err) {
        log.warn?.(`[notify] tick: ${err.message}`);
      }
    }
  }

  // ---- devices ------------------------------------------------------------
  async function subscribe(body = {}) {
    await ready;
    const sub = body.subscription || body;
    const endpoint = str(sub.endpoint, 1000);
    let url;
    try { url = new URL(endpoint); } catch { /* handled below */ }
    if (!url || url.protocol !== 'https:') throw Object.assign(new Error('bad endpoint'), { status: 400 });
    const keys = { p256dh: str(sub.keys?.p256dh, 200), auth: str(sub.keys?.auth, 100) };
    if (Buffer.from(keys.p256dh, 'base64url').length !== 65 || Buffer.from(keys.auth, 'base64url').length < 16) {
      throw Object.assign(new Error('bad subscription keys'), { status: 400 });
    }
    return serial(async () => {
      let s = subs.find((x) => x.endpoint === endpoint);
      if (s) {
        s.keys = keys;
        s.label = str(body.label, 80) || s.label;
      } else {
        s = { id: `p_${crypto.randomBytes(6).toString('hex')}`, endpoint, keys, label: str(body.label, 80) || url.hostname, createdAt: new Date(now()).toISOString() };
        subs.push(s);
        subs = subs.slice(-20);
      }
      await saveSubs();
      return { id: s.id };
    });
  }

  async function unsubscribe({ endpoint, id } = {}) {
    await ready;
    return serial(async () => {
      const before = subs.length;
      subs = subs.filter((s) => s.endpoint !== endpoint && s.id !== id);
      if (subs.length !== before) await saveSubs();
      return { removed: before - subs.length };
    });
  }

  async function test(endpoint) {
    await ready;
    const payload = toPayload('system', { title: 'Test alert', body: 'Phone alerts are working.', url: '/#digest', key: `test-${now()}` });
    const targets = endpoint ? subs.filter((s) => s.endpoint === endpoint) : subs;
    if (!targets.length) return { sent: 0, failed: 0, reason: 'no devices' };
    const r = await deliver('system', payload, targets);
    record({ type: 'system', title: payload.title, body: payload.body, url: payload.url, status: r.sent ? 'sent' : 'failed', sent: r.sent });
    await saveState();
    return r;
  }

  async function updateSettings(input) {
    await ready;
    return serial(async () => {
      settings = sanitizeSettings(input, settings);
      await store.write('notify-settings', settings);
      return settings;
    });
  }

  async function view(endpoint) {
    await ready;
    return {
      publicKey: vapid.publicKey,
      settings,
      types: Object.entries(TYPES).map(([id, t]) => ({ id, label: t.label, hint: t.hint })),
      devices: subs.map((s) => ({ id: s.id, label: s.label, createdAt: s.createdAt, lastOkAt: s.lastOkAt || null, lastError: s.lastError || null, current: Boolean(endpoint && s.endpoint === endpoint) })),
      quietNow: inQuietHours(settings.quiet, settings.timezone, now()),
      held: state.held.length,
      log: state.log.slice(0, 40),
    };
  }

  return {
    ready,
    notify,
    clear,
    deliver,
    tick,
    subscribe,
    unsubscribe,
    test,
    updateSettings,
    view,
    get settings() { return settings; },
    get publicKey() { return vapid?.publicKey; },
    onTick(fn) { tickHooks.push(fn); },
    start() {
      if (timer) return;
      timer = setInterval(() => tick(), 60_000);
      timer.unref?.();
    },
    stop() {
      clearInterval(timer);
      timer = null;
    },
  };
}
