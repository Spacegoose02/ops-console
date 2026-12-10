// Thin bridge to the push-alert bus (server/notify/bus.mjs, stage 4). The
// bus exports notify(type, payload) and notify.clear(type, key). Until it is
// installed, alerts are logged once per key so the hook points stay visible
// and nothing breaks.
let bus;
const logged = new Set();

async function load() {
  if (bus !== undefined) return bus;
  try {
    const mod = await import('../notify/bus.mjs');
    bus = typeof mod.notify === 'function' ? mod.notify : null;
  } catch {
    bus = null;
  }
  return bus;
}

// payload: { title, body, url, key }. The bus dedupes by type+key.
export async function alert(type, payload) {
  try {
    const n = await load();
    if (n) return await n(type, payload);
  } catch (err) {
    console.warn(`[notify] ${type}: ${err.message}`);
    return;
  }
  const id = `${type}:${payload.key}`;
  if (!logged.has(id)) {
    logged.add(id);
    console.log(`[alert] ${type}: ${payload.title}${payload.body ? ` (${payload.body})` : ''}`);
  }
}

// Call when the problem is gone so the next failure alerts again.
export async function recover(type, key) {
  logged.delete(`${type}:${key}`);
  try {
    const n = await load();
    if (n?.clear) await n.clear(type, key);
  } catch (err) {
    console.warn(`[notify] clear ${type}: ${err.message}`);
  }
}

// For tests.
export function _setBus(fn) {
  bus = fn;
  logged.clear();
}
