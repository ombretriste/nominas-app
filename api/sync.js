// Función serverless de Vercel: guarda y devuelve los datos CIFRADOS de cada cuenta.
// El cifrado y el descifrado ocurren en el dispositivo; aquí solo llega un bloque ilegible.
//
//   POST /api/sync { action: 'register', user, auth, invite }  -> crea la cuenta (requiere la clave de registro)
//   POST /api/sync { action: 'pull', user, auth }              -> { rev, blob, at }
//   POST /api/sync { action: 'push', user, auth, blob, baseRev } -> { rev } | 409 { rev }
//   POST /api/sync { action: 'backup', user, auth, blob, reason? } -> { saved, at } (semanal; con
//        reason se guarda siempre, p. ej. la copia automática de antes de recuperar otra)
//   POST /api/sync { action: 'backups', user, auth }           -> { backups: [{ id, at, size, reason }] }
//   POST /api/sync { action: 'backup-get', user, auth, id }    -> { blob, at }
//   POST /api/sync { action: 'peer-pull', user, auth, peer: { user, auth } } -> datos cifrados de UnderCTRL
//   POST /api/sync { action: 'file-put', user, auth, id, blob } -> { ok }   (PDF de una nómina, cifrado)
//   POST /api/sync { action: 'file-get', user, auth, id }       -> { blob }
//   POST /api/sync { action: 'file-list', user, auth }          -> { ids }
//
// Bandeja de documentos: el programa del Mac InboxCTRL deja aquí, cifradas, las nóminas nuevas de su carpeta;
// la app las recoge al abrirse, las lee y las guarda. `id` = HMAC del PDF con la clave de cifrado.
//   { action: 'inbox-put', id, blob, name, quiet? } -> { ok, dup, sent }   (avisa a los móviles si es nueva)
//   { action: 'inbox-take', device }                -> { items: [{ id, name }] } | { busy } (turno de 2 min)
//   { action: 'inbox-get', id }                     -> { blob }
//   { action: 'inbox-done', id }                    -> { ok }   (se borra y no vuelve a entrar)
//   { action: 'inbox-free', device }                -> { ok }   (suelta el turno)
//   { action: 'inbox-info' }                        -> { pending, lastAt, seenAt }  (seenAt: último contacto del Mac)
//   { action: 'inbox-hello' }                       -> { ok }   (el Mac dice que sigue vigilando)
// Avisos push: { action: 'push-key' } · 'push-sub' { device, sub } · 'push-del' { device } · 'push-test' { device }
//
// `user` = SHA-256 del nombre de usuario y `auth` = clave derivada de la contraseña (PBKDF2),
// ambos calculados en el dispositivo. El servidor solo guarda el SHA-256 de `auth`.
// Almacenamiento: Upstash Redis (integración de Vercel), vía su API REST.
// Todas las claves empiezan por «nom:», así que puede compartir base de datos con UnderCTRL («nom:»)
// sin mezclarse. La clave de registro es la misma que la de UnderCTRL.

const MAX_BLOB = 2 * 1024 * 1024;
const MAX_FILE = 3 * 1024 * 1024; // cada PDF cifrado (en base64)
const INBOX_ID = /^[a-f0-9]{40}$/;
const DEVICE = /^[a-f0-9]{32}$/;
const MAX_INBOX = 150;         // documentos en espera por cuenta
const MAX_DEVICES = 20;        // dispositivos con avisos por cuenta
const TAKE_S = 120;            // turno para recoger: evita que dos dispositivos guarden el mismo documento
const FILE_ID = /^[a-z0-9]{6,40}$/;
// Clave de registro para crear cuentas nuevas. Se guarda solo su SHA-256; se puede cambiar
// sin tocar el código con la variable de entorno SIGNUP_CODE (texto) en Vercel.
const SIGNUP_CODE_SHA256 = 'ac1d2e03863dfb13990eb55aff6af1041c1b837f64c9f9fd5926bc7347c5c3db';
const MAX_SIGNUP_FAILS = 10; // intentos de clave de registro incorrecta por IP…
const FAIL_WINDOW_S = 15 * 60; // …cada 15 minutos
// Copias de seguridad (cifradas como los datos): una por semana, se guardan las últimas MAX_BACKUPS.
const MAX_BACKUPS = 12;
const BACKUP_EVERY_MS = 6.5 * 24 * 3600e3; // margen para que «semanal» no dependa de la hora exacta

// Escritura condicionada a la revisión: evita pisar cambios de otro dispositivo.
const PUSH_SCRIPT = `
local rev = tonumber(redis.call('HGET', KEYS[1], 'rev') or '0')
if rev ~= tonumber(ARGV[1]) then return {0, rev} end
redis.call('HSET', KEYS[1], 'blob', ARGV[2], 'rev', rev + 1, 'at', ARGV[3])
return {1, rev + 1}`;

const { configured, redis, sha256hex, checkAccount, isHex64 } = require('./_guard.js');
const push = require('./_push.js');

// Comparación en tiempo constante.
function sameHex(a, b) {
  if (typeof a !== 'string' || a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

module.exports = async (req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  // Comprobación (abrir /api/sync en el navegador): dice si hay base de datos.
  if (req.method === 'GET') return res.status(200).json({ configured });
  if (req.method !== 'POST') return res.status(405).json({ error: 'method' });
  if (!configured) return res.status(503).json({ error: 'not-configured' });

  let body = req.body || {};
  if (typeof body === 'string') {
    try { body = JSON.parse(body); } catch { body = {}; }
  }
  const { action, user, auth } = body;
  if (!isHex64(user) || !isHex64(auth)) return res.status(400).json({ error: 'bad-request' });

  const key = `nom:acct:${user}`;

  try {
    if (action === 'register') {
      // Límite por IP para que la clave de registro no se pueda adivinar probando.
      const ip = String(req.headers?.['x-forwarded-for'] || req.headers?.['x-real-ip'] || 'desconocida').split(',')[0].trim();
      const ipKey = `nom:signupfail:${await sha256hex(ip)}`;
      if ((Number(await redis('GET', ipKey)) || 0) >= MAX_SIGNUP_FAILS) return res.status(429).json({ error: 'too-many' });
      const expected = process.env.SIGNUP_CODE ? await sha256hex(process.env.SIGNUP_CODE) : SIGNUP_CODE_SHA256;
      const given = await sha256hex(String(body.invite ?? '').trim());
      if (!sameHex(given, expected)) {
        await redis('INCR', ipKey);
        await redis('EXPIRE', ipKey, FAIL_WINDOW_S);
        return res.status(403).json({ error: 'invite' });
      }
      const created = await redis('HSETNX', key, 'verifier', await sha256hex(auth));
      if (!created) return res.status(409).json({ error: 'exists' });
      await redis('HSET', key, 'rev', 0, 'created', Date.now());
      return res.status(200).json({ rev: 0 });
    }

    // Contraseña, con límite de intentos para frenar ataques de fuerza bruta (ver _guard.js).
    const denied = await checkAccount(req, 'nom', user, auth);
    if (denied) return res.status(denied).json({ error: denied === 429 ? 'too-many' : 'auth' }); // mismo error si no existe: no revela usuarios

    if (action === 'pull') {
      const [rev, blob, at] = await redis('HMGET', key, 'rev', 'blob', 'at');
      return res.status(200).json({ rev: Number(rev) || 0, blob: blob || null, at: Number(at) || null });
    }

    if (action === 'push') {
      const { blob, baseRev } = body;
      if (typeof blob !== 'string' || !blob || blob.length > MAX_BLOB || !Number.isInteger(baseRev)) {
        return res.status(400).json({ error: 'bad-request' });
      }
      const [ok, rev] = await redis('EVAL', PUSH_SCRIPT, 1, key, baseRev, blob, Date.now());
      if (!ok) return res.status(409).json({ error: 'conflict', rev });
      return res.status(200).json({ rev });
    }

    // ----- Vínculo con UnderCTRL: leer sus datos (cifrados) desde esta app -----
    // Requiere estar identificado en esta app y además las credenciales de la cuenta de UnderCTRL
    // (derivadas en el dispositivo con el mismo usuario y su contraseña). Las dos apps deben usar la
    // misma base de datos Upstash; sus claves no se mezclan («fin:» / «nom:»).
    if (action === 'peer-pull') {
      const peer = body.peer || {};
      if (!isHex64(peer.user) || !isHex64(peer.auth)) return res.status(400).json({ error: 'bad-request' });
      const pKey = `fin:acct:${peer.user}`;
      if (!await redis('HEXISTS', pKey, 'verifier')) return res.status(404).json({ error: 'peer-missing' });
      const denied = await checkAccount(req, 'fin', peer.user, peer.auth);
      if (denied) return res.status(denied).json({ error: denied === 429 ? 'too-many' : 'peer-auth' });
      const [rev, blob, at] = await redis('HMGET', pKey, 'rev', 'blob', 'at');
      return res.status(200).json({ rev: Number(rev) || 0, blob: blob || null, at: Number(at) || null });
    }

    // ----- Copias de seguridad: lista Redis con lo más nuevo delante -----
    const bkKey = `nom:bk:${user}`;
    const parseBk = (raw) => { try { return JSON.parse(raw); } catch { return null; } };

    if (action === 'backup') {
      const { blob } = body;
      const reason = typeof body.reason === 'string' ? body.reason.slice(0, 40) : '';
      if (typeof blob !== 'string' || !blob || blob.length > MAX_BLOB) return res.status(400).json({ error: 'bad-request' });
      const last = parseBk(await redis('LINDEX', bkKey, 0));
      if (!reason && last && Date.now() - last.at < BACKUP_EVERY_MS) return res.status(200).json({ saved: false, at: last.at });
      const at = Date.now();
      await redis('LPUSH', bkKey, JSON.stringify({ id: `${at.toString(36)}${Math.random().toString(36).slice(2, 6)}`, at, reason, blob }));
      await redis('LTRIM', bkKey, 0, MAX_BACKUPS - 1);
      return res.status(200).json({ saved: true, at });
    }

    if (action === 'backups') {
      const list = (await redis('LRANGE', bkKey, 0, MAX_BACKUPS - 1)).map(parseBk).filter(Boolean)
        .map((b) => ({ id: b.id, at: b.at, size: b.blob.length, reason: b.reason || '' }));
      return res.status(200).json({ backups: list });
    }

    if (action === 'backup-get') {
      const list = (await redis('LRANGE', bkKey, 0, MAX_BACKUPS - 1)).map(parseBk).filter(Boolean);
      const b = list.find((x) => x.id === body.id);
      if (!b) return res.status(404).json({ error: 'not-found' });
      return res.status(200).json({ blob: b.blob, at: b.at });
    }

    // ----- Documentos (PDF de nóminas y certificados), cifrados en el dispositivo -----
    const filesKey = `nom:files:${user}`;
    if (action === 'file-put') {
      const { id, blob } = body;
      if (!FILE_ID.test(id || '') || typeof blob !== 'string' || !blob || blob.length > MAX_FILE) return res.status(400).json({ error: 'bad-request' });
      await redis('SET', `nom:file:${user}:${id}`, blob);
      await redis('SADD', filesKey, id);
      return res.status(200).json({ ok: true });
    }
    if (action === 'file-get') {
      if (!FILE_ID.test(body.id || '')) return res.status(400).json({ error: 'bad-request' });
      const blob = await redis('GET', `nom:file:${user}:${body.id}`);
      if (!blob) return res.status(404).json({ error: 'not-found' });
      return res.status(200).json({ blob });
    }
    if (action === 'file-list') {
      return res.status(200).json({ ids: (await redis('SMEMBERS', filesKey)) || [] });
    }

    // ----- Bandeja de documentos (las deja el Mac, cifradas) -----
    const inKey = `nom:inbox:${user}`;           // hash id -> { name, at }
    const seenKey = `nom:inboxseen:${user}`;     // ids ya recogidos: no vuelven a entrar
    const infoKey = `nom:inboxinfo:${user}`;
    const lockKey = `nom:inboxlock:${user}`;
    const pushKey = `nom:push:${user}`;          // hash dispositivo -> suscripción
    const subject = `https://${req.headers?.host || 'nominas-app-rho.vercel.app'}`;
    const { id, device } = body;
    const needId = ['inbox-put', 'inbox-get', 'inbox-done'].includes(action);
    const needDevice = ['inbox-take', 'inbox-free', 'push-sub', 'push-del', 'push-test'].includes(action);
    if ((needId && !INBOX_ID.test(id || '')) || (needDevice && !DEVICE.test(device || ''))) return res.status(400).json({ error: 'bad-request' });

    if (action === 'inbox-put') {
      const { blob, name } = body;
      if (typeof blob !== 'string' || !blob || blob.length > MAX_FILE || typeof name !== 'string' || !name || name.length > 1000) return res.status(400).json({ error: 'bad-request' });
      await redis('HSET', infoKey, 'seenAt', Date.now());
      if (await redis('SISMEMBER', seenKey, id) || await redis('HEXISTS', inKey, id)) return res.status(200).json({ ok: true, dup: true, sent: 0 });
      if (Number(await redis('HLEN', inKey)) >= MAX_INBOX) return res.status(409).json({ error: 'inbox-full' });
      await redis('SET', `${inKey}:${id}`, blob);
      await redis('HSET', inKey, id, JSON.stringify({ name, at: Date.now() }));
      await redis('HSET', infoKey, 'lastAt', Date.now());
      const sent = body.quiet ? 0 : await push.notify(redis, pushKey, subject);
      return res.status(200).json({ ok: true, dup: false, sent });
    }
    if (action === 'inbox-hello') {
      await redis('HSET', infoKey, 'seenAt', Date.now());
      return res.status(200).json({ ok: true });
    }
    if (action === 'inbox-info') {
      const [lastAt, seenAt] = await redis('HMGET', infoKey, 'lastAt', 'seenAt');
      return res.status(200).json({ pending: Number(await redis('HLEN', inKey)) || 0, lastAt: Number(lastAt) || null, seenAt: Number(seenAt) || null });
    }
    if (action === 'inbox-take') {
      if (!Number(await redis('HLEN', inKey))) return res.status(200).json({ items: [] });
      const got = await redis('SET', lockKey, device, 'NX', 'EX', TAKE_S);
      if (!got) {
        if (await redis('GET', lockKey) !== device) return res.status(200).json({ busy: true, items: [] });
        await redis('EXPIRE', lockKey, TAKE_S);
      }
      const flat = (await redis('HGETALL', inKey)) || [];
      const items = [];
      for (let i = 0; i < flat.length; i += 2) items.push({ id: flat[i], ...JSON.parse(flat[i + 1]) });
      return res.status(200).json({ items: items.sort((a, b) => a.at - b.at) });
    }
    if (action === 'inbox-get') {
      const blob = await redis('GET', `${inKey}:${id}`);
      if (!blob) return res.status(404).json({ error: 'not-found' });
      return res.status(200).json({ blob });
    }
    if (action === 'inbox-done') {
      await redis('SADD', seenKey, id);
      await redis('HDEL', inKey, id);
      await redis('DEL', `${inKey}:${id}`);
      return res.status(200).json({ ok: true });
    }
    if (action === 'inbox-free') {
      if (await redis('GET', lockKey) === device) await redis('DEL', lockKey);
      return res.status(200).json({ ok: true });
    }

    // ----- Avisos push -----
    if (action === 'push-key') return res.status(200).json({ publicKey: (await push.vapidKeys(redis)).publicKey });
    if (action === 'push-sub') {
      if (!push.validSub(body.sub)) return res.status(400).json({ error: 'bad-sub' });
      if (!(await redis('HEXISTS', pushKey, device)) && Number(await redis('HLEN', pushKey)) >= MAX_DEVICES) return res.status(409).json({ error: 'too-many-devices' });
      await redis('HSET', pushKey, device, JSON.stringify({ endpoint: body.sub.endpoint }));
      return res.status(200).json({ ok: true });
    }
    if (action === 'push-del') {
      await redis('HDEL', pushKey, device);
      return res.status(200).json({ ok: true });
    }
    if (action === 'push-test') return res.status(200).json({ sent: await push.notify(redis, pushKey, subject, device) });

    return res.status(400).json({ error: 'bad-action' });
  } catch (err) {
    console.error(err);
    return res.status(502).json({ error: 'storage' });
  }
};
