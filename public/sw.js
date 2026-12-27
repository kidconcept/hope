// Keep only the public interface here. Private content lives in IndexedDB.
const cacheName = 'hope-shell-10';
const assets = ['/index.html','/app.js','/app.css','/script.js','/script.css'];
self.addEventListener('install', event => {
  event.waitUntil(caches.open(cacheName).then(cache => cache.addAll(assets)).then(() => self.skipWaiting()));
});
self.addEventListener('activate', event => {
  event.waitUntil((async () => {
    for (const name of await caches.keys()) {
      if (name.startsWith('hope-shell-') && name !== cacheName) await caches.delete(name);
    }
    await self.clients.claim();
  })());
});
self.addEventListener('fetch', event => {
  const {request} = event;
  const url = new URL(request.url);
  if (request.method !== 'GET' || url.origin !== self.location.origin) return;
  const path = request.mode === 'navigate' && /^\/(?:scripts?|interviews|gallery)?(?:\/.*)?$/.test(url.pathname)
    ? '/index.html' : url.pathname;
  if (!assets.includes(path)) return;
  event.respondWith((async () => {
    if (navigator.onLine) {
      try {
        const response = await fetch(request);
        if (response.ok) return response;
      } catch { /* offline */ }
    }
    return (await caches.match(path, {cacheName})) || Response.error();
  })());
});
