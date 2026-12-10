// Web Push with node:crypto only (no web-push dependency).
//   VAPID (RFC 8292): an ES256 JWT that proves the push came from this server.
//   Payload encryption (RFC 8291, aes128gcm): only the subscribed browser can
//   read the notification; the push service just relays bytes.
import crypto from 'node:crypto';

const b64u = (buf) => Buffer.from(buf).toString('base64url');
const fromB64u = (s) => Buffer.from(String(s), 'base64url');

// Keys use the same format as the web-push npm package, so keys generated
// there can be pasted into VAPID_PUBLIC_KEY / VAPID_PRIVATE_KEY.
export function generateVapidKeys() {
  const ecdh = crypto.createECDH('prime256v1');
  ecdh.generateKeys();
  return { publicKey: b64u(ecdh.getPublicKey()), privateKey: b64u(ecdh.getPrivateKey()) };
}

export function vapidKeyObject({ publicKey, privateKey }) {
  const pub = fromB64u(publicKey);
  if (pub.length !== 65 || pub[0] !== 4) throw new Error('VAPID public key must be 65 bytes, uncompressed P-256');
  const d = fromB64u(privateKey);
  if (d.length !== 32) throw new Error('VAPID private key must be 32 bytes');
  return crypto.createPrivateKey({
    key: { kty: 'EC', crv: 'P-256', x: b64u(pub.subarray(1, 33)), y: b64u(pub.subarray(33, 65)), d: b64u(d) },
    format: 'jwk',
  });
}

export function vapidHeader(endpoint, keys, subject, { now = Date.now(), key = vapidKeyObject(keys) } = {}) {
  const aud = new URL(endpoint).origin;
  const header = b64u(JSON.stringify({ typ: 'JWT', alg: 'ES256' }));
  const claims = b64u(JSON.stringify({ aud, exp: Math.floor(now / 1000) + 12 * 3600, sub: subject }));
  const sig = crypto.sign('sha256', Buffer.from(`${header}.${claims}`), { key, dsaEncoding: 'ieee-p1363' });
  return `vapid t=${header}.${claims}.${b64u(sig)}, k=${keys.publicKey}`;
}

/**
 * Encrypts one payload for one subscription (single aes128gcm record).
 * @param {Buffer|string} payload
 * @param {{p256dh: string, auth: string}} keys from PushSubscription.toJSON()
 */
export function encryptPayload(payload, keys, { salt = crypto.randomBytes(16), ecdh } = {}) {
  const uaPublic = fromB64u(keys.p256dh);
  const authSecret = fromB64u(keys.auth);
  if (uaPublic.length !== 65) throw new Error('bad p256dh key');
  if (authSecret.length < 16) throw new Error('bad auth secret');
  const local = ecdh || crypto.createECDH('prime256v1');
  if (!ecdh) local.generateKeys();
  const asPublic = local.getPublicKey();
  const shared = local.computeSecret(uaPublic);

  const keyInfo = Buffer.concat([Buffer.from('WebPush: info\0'), uaPublic, asPublic]);
  const ikm = Buffer.from(crypto.hkdfSync('sha256', shared, authSecret, keyInfo, 32));
  const cek = Buffer.from(crypto.hkdfSync('sha256', ikm, salt, Buffer.from('Content-Encoding: aes128gcm\0'), 16));
  const nonce = Buffer.from(crypto.hkdfSync('sha256', ikm, salt, Buffer.from('Content-Encoding: nonce\0'), 12));

  const plain = Buffer.concat([Buffer.from(payload), Buffer.from([2])]); // 0x02 = last record, no padding
  const cipher = crypto.createCipheriv('aes-128-gcm', cek, nonce);
  const body = Buffer.concat([cipher.update(plain), cipher.final(), cipher.getAuthTag()]);

  const head = Buffer.alloc(21);
  salt.copy(head, 0);
  head.writeUInt32BE(4096, 16);
  head[20] = asPublic.length;
  return Buffer.concat([head, asPublic, body]);
}

/**
 * Sends one push. Resolves to { ok, status, gone } where gone means the
 * subscription is dead (404/410) and should be forgotten.
 */
export async function sendPush(subscription, payload, { vapid, subject, ttl = 3600, urgency = 'normal', topic, fetchImpl = globalThis.fetch, timeoutMs = 15_000 }) {
  const body = encryptPayload(typeof payload === 'string' ? payload : JSON.stringify(payload), subscription.keys);
  const headers = {
    Authorization: vapidHeader(subscription.endpoint, vapid, subject),
    'Content-Encoding': 'aes128gcm',
    'Content-Type': 'application/octet-stream',
    TTL: String(ttl),
    Urgency: urgency,
  };
  // A Topic replaces an undelivered push with the same topic (phone offline).
  if (topic) headers.Topic = String(topic).replace(/[^A-Za-z0-9_-]/g, '').slice(0, 32);
  const res = await fetchImpl(subscription.endpoint, { method: 'POST', headers, body, signal: AbortSignal.timeout(timeoutMs) });
  const text = res.ok ? '' : await res.text().catch(() => '');
  return { ok: res.ok, status: res.status, gone: res.status === 404 || res.status === 410, error: res.ok ? null : text.slice(0, 200) };
}
