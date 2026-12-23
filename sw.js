// Cache simple para que la app abra sin conexión.
const CACHE = 'nominas-v49';
const ASSETS = ['./', 'index.html', 'boot.js', 'styles.css', 'app.js', 'manifest.json', 'icons/icon.svg', 'icons/icon-180.png', 'icons/icon-192.png', 'icons/icon-512.png'];

self.addEventListener('install', (e) => {
  e.waitUntil(caches.open(CACHE).then((c) => c.addAll(ASSETS)).then(() => self.skipWaiting()));
});

self.addEventListener('activate', (e) => {
  e.waitUntil(
    caches.keys()
      .then((keys) => Promise.all(keys.filter((k) => k !== CACHE).map((k) => caches.delete(k))))
      .then(() => self.clients.claim())
  );
});

// Red primero (para recibir actualizaciones de Vercel), cache si no hay conexión.
self.addEventListener('fetch', (e) => {
  const url = new URL(e.request.url);
  // Las llamadas a /api/ siempre van a la red, sin caché.
  if (e.request.method !== 'GET' || url.origin !== location.origin || url.pathname.startsWith('/api/') || url.pathname.startsWith('/_vercel/')) return;
  e.respondWith(
    fetch(e.request)
      .then((res) => {
        const copy = res.clone();
        caches.open(CACHE).then((c) => c.put(e.request, copy));
        return res;
      })
      .catch(() => caches.match(e.request))
  );
});

// ---------- Avisos ----------
// El push llega vacío (el servidor no conoce la nómina): el texto se pone aquí.
self.addEventListener('push', (e) => {
  e.waitUntil(self.registration.showNotification('Nueva nómina o documento', {
    body: 'Ábrelo en PayCTRL: se lee y se guarda solo.',
    icon: 'icons/icon-192.png', badge: 'icons/icon-192.png', tag: 'nominas-inbox', renotify: true,
  }));
});
self.addEventListener('notificationclick', (e) => {
  e.notification.close();
  e.waitUntil((async () => {
    const [win] = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
    if (!win) return self.clients.openWindow('./');
    win.postMessage({ type: 'inbox' });
    return win.focus();
  })());
});
