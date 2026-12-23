// Optional built-in password layer. When OPS_PASSWORD is unset, auth is off
// and the app relies on Cloudflare Access (or your LAN) in front of it.
import crypto from 'node:crypto';

const COOKIE = 'ops_session';

export function createAuth({ password, secret, sessionDays }) {
  const enabled = Boolean(password);
  const key = secret || crypto.randomBytes(32).toString('hex');
  const attempts = new Map(); // ip -> {count, until}

  const sign = (payload) => crypto.createHmac('sha256', key).update(payload).digest('base64url');

  function issue() {
    const exp = Date.now() + sessionDays * 86400_000;
    const payload = `v1.${exp}`;
    return `${payload}.${sign(payload)}`;
  }

  function verify(token) {
    if (!token) return false;
    const i = token.lastIndexOf('.');
    if (i < 0) return false;
    const payload = token.slice(0, i);
    const mac = token.slice(i + 1);
    const expected = sign(payload);
    if (mac.length !== expected.length) return false;
    if (!crypto.timingSafeEqual(Buffer.from(mac), Buffer.from(expected))) return false;
    const exp = Number(payload.split('.')[1]);
    return Number.isFinite(exp) && exp > Date.now();
  }

  function checkPassword(candidate) {
    const a = crypto.createHash('sha256').update(String(candidate ?? '')).digest();
    const b = crypto.createHash('sha256').update(password).digest();
    return crypto.timingSafeEqual(a, b);
  }

  // Lockout: 5 bad tries locks an address out for 5 minutes. `ip` can come
  // from a proxy header, which anyone on the LAN can fake, so the connection's
  // own address (`peer`) has a limit too. It's higher because everyone behind
  // the same proxy shares it.
  const LOCK_MS = 5 * 60_000;
  const keys = (ip, peer) => [[`ip:${ip}`, 5], ...(peer && peer !== ip ? [[`peer:${peer}`, 25]] : [])];
  function throttled(ip, peer) {
    return keys(ip, peer).some(([k]) => (attempts.get(k)?.until || 0) > Date.now());
  }
  function recordFailure(ip, peer) {
    const now = Date.now();
    if (attempts.size > 5000) for (const [k, r] of attempts) if (now - r.at > LOCK_MS && r.until < now) attempts.delete(k);
    for (const [k, limit] of keys(ip, peer)) {
      const old = attempts.get(k);
      const rec = old && now - old.at < 60 * 60_000 ? old : { count: 0, until: 0 };
      rec.at = now;
      rec.count += 1;
      if (rec.count >= limit) {
        rec.until = now + LOCK_MS;
        rec.count = 0;
      }
      attempts.set(k, rec);
    }
  }
  function recordSuccess(ip, peer) {
    for (const [k] of keys(ip, peer)) attempts.delete(k);
  }

  function cookieHeader(token, secure) {
    const maxAge = token ? sessionDays * 86400 : 0;
    return `${COOKIE}=${token}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${maxAge}${secure ? '; Secure' : ''}`;
  }

  function isAuthed(req) {
    if (!enabled) return true;
    return verify(parseCookies(req.headers.cookie)[COOKIE]);
  }

  return { enabled, issue, verify, checkPassword, throttled, recordFailure, recordSuccess, cookieHeader, isAuthed };
}

export function parseCookies(header = '') {
  const out = {};
  for (const part of header.split(';')) {
    const i = part.indexOf('=');
    if (i < 0) continue;
    const v = part.slice(i + 1).trim();
    // Another app on the same domain can set a cookie that isn't valid
    // percent-encoding; keep it as it is instead of failing every request.
    try { out[part.slice(0, i).trim()] = decodeURIComponent(v); } catch { out[part.slice(0, i).trim()] = v; }
  }
  return out;
}
