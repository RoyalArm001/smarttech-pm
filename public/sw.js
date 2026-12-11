'use strict';

self.addEventListener('install', event => {
  event.waitUntil(self.skipWaiting());
});

self.addEventListener('activate', event => {
  event.waitUntil((async () => {
    // Only remove caches belonging to this app; preserve other apps on the origin.
    const names = await caches.keys();
    await Promise.all(names.filter(name => /^(smarttech|smart-tech)[-:]/i.test(name)).map(name => caches.delete(name)));
    await self.clients.claim();
  })());
});

// The application works online. Never serve an outdated shell after a deployment.
self.addEventListener('fetch', event => {
  const url = new URL(event.request.url);
  if (event.request.method === 'GET' && url.origin === self.location.origin
      && (event.request.mode === 'navigate' || /^\/(app\.js|integrations\.js|info\.js|app\.css|i18n\.js|maintenance\.js|index\.html|manifest\.webmanifest)$/.test(url.pathname))) {
    event.respondWith(fetch(new Request(event.request, { cache: 'no-store' })));
  }
});

self.addEventListener('notificationclick', event => {
  event.notification.close();
  const targetUrl = event.notification?.data?.url || '/#board';
  event.waitUntil(
    self.clients.matchAll({ type: 'window', includeUncontrolled: true }).then(clientList => {
      for (const client of clientList) {
        if ('focus' in client) {
          client.focus();
          if (targetUrl && 'navigate' in client) client.navigate(targetUrl).catch(() => {});
          return;
        }
      }
      if (self.clients.openWindow) return self.clients.openWindow(targetUrl);
      return undefined;
    })
  );
});
