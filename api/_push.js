// Avisos push de PayCTRL (lo usa api/sync.js; el «_» hace que Vercel no lo publique como función).
//
// El push va VACÍO: el servidor no sabe nada de la nómina y es el service worker del móvil quien
// escribe el aviso. Solo hace falta la firma VAPID (RFC 8292, ES256), hecha con WebCrypto. Las claves
// VAPID se crean solas la primera vez y se guardan en «nom:vapid».
const crypto = globalThis.crypto || require('crypto').webcrypto;
const PUSH_TTL_S = 7 * 24 * 3600; // con el móvil apagado, el aviso aún llega durante una semana
// Solo se llama a los servicios push de los navegadores (la dirección la manda el dispositivo)
const PUSH_HOSTS = ['fcm.googleapis.com'];
const PUSH_DOMAINS = ['.push.apple.com', '.push.services.mozilla.com', '.notify.windows.com'];
const PUSH_TIMEOUT_MS = 5000;

const b64u = (bytes) => Buffer.from(bytes).toString('base64url');
const utf8 = (s) => new TextEncoder().encode(s);

function validSub(sub) {
  if (typeof sub?.endpoint !== 'string' || sub.endpoint.length >= 2000) return false;
  let u;
  try { u = new URL(sub.endpoint); } catch { return false; }
  if (u.protocol !== 'https:' || u.port || u.username || u.password) return false;
  return PUSH_HOSTS.includes(u.hostname) || PUSH_DOMAINS.some((d) => u.hostname.endsWith(d));
}

let cache;
async function vapidKeys(redis) {
  if (cache) return cache;
  let raw = await redis('GET', 'nom:vapid');
  if (!raw) {
    const pair = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify']);
    const { kty, crv, x, y, d } = await crypto.subtle.exportKey('jwk', pair.privateKey);
    await redis('SET', 'nom:vapid', JSON.stringify({ kty, crv, x, y, d }), 'NX');
    raw = await redis('GET', 'nom:vapid'); // por si otra llamada la creó a la vez
  }
  const jwk = JSON.parse(raw);
  const key = await crypto.subtle.importKey('jwk', { ...jwk, ext: true }, { name: 'ECDSA', namedCurve: 'P-256' }, false, ['sign']);
  const publicKey = b64u(Buffer.concat([Buffer.from([4]), Buffer.from(jwk.x, 'base64url'), Buffer.from(jwk.y, 'base64url')]));
  cache = { key, publicKey };
  return cache;
}

async function send(redis, sub, subject) {
  if (!validSub(sub)) return 410; // guardada antes y ya no admitida: como si hubiera caducado
  const { key, publicKey } = await vapidKeys(redis);
  const head = b64u(utf8(JSON.stringify({ typ: 'JWT', alg: 'ES256' })));
  const body = b64u(utf8(JSON.stringify({ aud: new URL(sub.endpoint).origin, exp: Math.floor(Date.now() / 1000) + 12 * 3600, sub: subject })));
  const sig = await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, key, utf8(`${head}.${body}`));
  const res = await fetch(sub.endpoint, {
    method: 'POST',
    headers: { Authorization: `vapid t=${head}.${body}.${b64u(sig)}, k=${publicKey}`, TTL: String(PUSH_TTL_S), Urgency: 'high', 'Content-Length': '0' },
    redirect: 'manual',
    signal: AbortSignal.timeout(PUSH_TIMEOUT_MS),
  });
  return res.status;
}

// Avisa a los dispositivos de una cuenta (o a uno). Los que ya no existen se olvidan.
async function notify(redis, hashKey, subject, only = null) {
  const flat = (await redis('HGETALL', hashKey)) || [];
  let sent = 0;
  for (let i = 0; i < flat.length; i += 2) {
    if (only && flat[i] !== only) continue;
    try {
      const status = await send(redis, JSON.parse(flat[i + 1]), subject);
      if (status === 404 || status === 410) await redis('HDEL', hashKey, flat[i]);
      else if (status < 300) sent++;
    } catch (err) { console.error('push', err.message); }
  }
  return sent;
}

module.exports = { validSub, vapidKeys, notify };
