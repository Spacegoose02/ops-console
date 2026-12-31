// App-shell cache so the PWA opens instantly and shows the last data offline.
// API calls always go to the network first.
const CACHE = 'ops-shell-v17';
const SHELL = ['/', '/app.js', '/feed.js', '/focus.js', '/repo-ui.js', '/local-ui.js', '/calls.js', '/queue.js', '/nav.js', '/palette.js', '/docket.js', '/digest.js', '/sync.js', '/projects.js', '/tiles.js', '/watchers.js', '/inbox.js', '/handoffs.js', '/usage.js', '/health.js', '/decisions.js', '/docs.js', '/wiki.js', '/markdown.js', '/knowledge-common.js', '/knowledge-tiles.js', '/styles.css', '/manifest.webmanifest', '/favicon.svg', '/icons/icon-192.png'];

self.addEventListener('install', (e) => {
  e.waitUntil(caches.open(CACHE).then((c) => c.addAll(SHELL)).then(() => self.skipWaiting()));
});

self.addEventListener('activate', (e) => {
  e.waitUntil(
    caches.keys()
      .then((keys) => Promise.all(keys.filter((k) => k !== CACHE).map((k) => caches.delete(k))))
      .then(() => self.clients.claim()),
  );
});

self.addEventListener('fetch', (e) => {
  const url = new URL(e.request.url);
  if (e.request.method !== 'GET' || url.origin !== location.origin) return;
  if (url.pathname.startsWith('/api/') || url.pathname === '/login' || url.pathname === '/logout') return;
  // Network first, falling back to cache, so updates show up right away.
  e.respondWith(
    fetch(e.request)
      .then((res) => {
        if (res.ok && !res.redirected) {
          const copy = res.clone();
          caches.open(CACHE).then((c) => c.put(e.request, copy));
        }
        return res;
      })
      .catch(() => caches.match(e.request)),
  );
});

// Stage 4: Web Push. The server encrypts each alert for this device; the
// browser decrypts it and hands us { title, body, url, tag, type }.
self.addEventListener('push', (e) => {
  let d = {};
  try {
    d = e.data ? e.data.json() : {};
  } catch {
    d = { title: 'Ops', body: e.data ? e.data.text() : '' };
  }
  e.waitUntil(self.registration.showNotification(d.title || 'Ops', {
    body: d.body || '',
    tag: d.tag || undefined,
    renotify: Boolean(d.tag),
    icon: '/icons/icon-192.png',
    badge: '/icons/icon-192.png',
    timestamp: d.ts ? Date.parse(d.ts) : Date.now(),
    data: { url: d.url || '/', call: d.call || null },
    // Live calls with one or two choices get answer buttons (Android, desktop;
    // iOS doesn't show notification buttons).
    actions: Array.isArray(d.actions) ? d.actions.slice(0, 2) : [],
  }));
});

// Tapping an alert focuses the open app (or opens it) on the right view.
self.addEventListener('notificationclick', (e) => {
  e.notification.close();
  const call = e.notification.data?.call;
  if (call && e.action?.startsWith('opt:')) {
    e.waitUntil(answerFromNotification(call, e.action.slice(4), e.notification));
    return;
  }
  const target = new URL(e.notification.data?.url || '/', self.location.origin).href;
  e.waitUntil((async () => {
    const wins = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
    for (const w of wins) {
      if (new URL(w.url).origin === self.location.origin) {
        await w.focus();
        if ('navigate' in w) return w.navigate(target).catch(() => w.postMessage({ type: 'open', url: target }));
        return w.postMessage({ type: 'open', url: target });
      }
    }
    return self.clients.openWindow(target);
  })());
});

// An answer button on a call alert: send it without opening the app. If that
// fails (signed out, already answered), say so and offer the app instead.
async function answerFromNotification(call, option, n) {
  let ok = false;
  let why = '';
  try {
    const res = await fetch(`/api/calls/${encodeURIComponent(call)}`, {
      method: 'POST',
      credentials: 'same-origin',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ action: 'answer', option }),
    });
    ok = res.ok;
    if (!ok) why = (await res.json().catch(() => ({}))).error || `HTTP ${res.status}`;
  } catch (err) {
    why = err.message;
  }
  const label = (n.actions || []).find((a) => a.action === `opt:${option}`)?.title || option;
  await self.registration.showNotification(ok ? `Sent: ${label}` : 'Answer not sent', {
    body: ok ? n.title : `${why}. Tap to answer in the console.`,
    tag: `answered:${call}`,
    icon: '/icons/icon-192.png',
    badge: '/icons/icon-192.png',
    data: { url: '/#calls' },
  });
}

// The browser rotated this device's subscription: register the new one.
self.addEventListener('pushsubscriptionchange', (e) => {
  e.waitUntil((async () => {
    const old = e.oldSubscription;
    const key = old?.options?.applicationServerKey;
    const sub = e.newSubscription || (key && await self.registration.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: key }));
    if (!sub) return;
    await fetch('/api/notify/subscribe', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      credentials: 'include',
      body: JSON.stringify({ subscription: sub.toJSON() }),
    });
    if (old) {
      await fetch('/api/notify/unsubscribe', {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, credentials: 'include', body: JSON.stringify({ endpoint: old.endpoint }),
      });
    }
  })().catch(() => {}));
});
