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

  // Simple lockout: 5 bad tries locks that IP out for 5 minutes.
  function throttled(ip) {
    const rec = attempts.get(ip);
    return Boolean(rec && rec.until > Date.now());
  }
  function recordFailure(ip) {
    const rec = attempts.get(ip) || { count: 0, until: 0 };
    rec.count += 1;
    if (rec.count >= 5) {
      rec.until = Date.now() + 5 * 60_000;
      rec.count = 0;
    }
    attempts.set(ip, rec);
  }
  function recordSuccess(ip) {
    attempts.delete(ip);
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
    out[part.slice(0, i).trim()] = decodeURIComponent(part.slice(i + 1).trim());
  }
  return out;
}
