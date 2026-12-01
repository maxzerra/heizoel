/* Heizöl-Preis – Service Worker: Offline-Start und Push-Benachrichtigungen */
const CACHE = 'heizoel-v1';
const SHELL = [
  './', 'index.html', 'app.css', 'app.js', 'app-config.js', 'manifest.webmanifest',
  'icons/icon-192.png', 'icons/apple-touch-icon.png', 'icons/badge-96.png',
];

self.addEventListener('install', (event) => {
  event.waitUntil(caches.open(CACHE).then((c) => c.addAll(SHELL)).then(() => self.skipWaiting()));
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys()
      .then((keys) => Promise.all(keys.filter((k) => k !== CACHE).map((k) => caches.delete(k))))
      .then(() => self.clients.claim())
  );
});

// Immer zuerst aus dem Netz laden (damit Updates sofort ankommen), offline aus dem Zwischenspeicher.
self.addEventListener('fetch', (event) => {
  const req = event.request;
  if (req.method !== 'GET') return;
  const url = new URL(req.url);
  if (url.origin !== self.location.origin) return;
  event.respondWith((async () => {
    try {
      const res = await fetch(req, { cache: 'no-cache' });
      if (res.ok && !url.pathname.includes('/data/')) {
        const copy = res.clone();
        caches.open(CACHE).then((c) => c.put(req, copy)).catch(() => {});
      }
      return res;
    } catch (err) {
      const hit = await caches.match(req, { ignoreSearch: url.pathname.includes('/data/') });
      if (hit) return hit;
      if (req.mode === 'navigate') {
        const start = await caches.match('./');
        if (start) return start;
      }
      throw err;
    }
  })());
});

self.addEventListener('push', (event) => {
  let data = {};
  try { data = event.data ? event.data.json() : {}; } catch (e) { data = { body: event.data ? event.data.text() : '' }; }
  const title = data.title || 'Heizöl-Preis';
  const options = {
    body: data.body || 'Der aktuelle Heizölpreis ist da.',
    icon: 'icons/icon-192.png',
    badge: 'icons/badge-96.png',
    lang: 'de',
    data: { url: data.url || './' },
  };
  event.waitUntil(self.registration.showNotification(title, options));
});

self.addEventListener('notificationclick', (event) => {
  event.notification.close();
  const ziel = new URL((event.notification.data && event.notification.data.url) || './', self.registration.scope).href;
  event.waitUntil((async () => {
    const fenster = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
    for (const f of fenster) {
      if (f.url.startsWith(self.registration.scope) && 'focus' in f) return f.focus();
    }
    return self.clients.openWindow(ziel);
  })());
});
