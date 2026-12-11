'use strict';

// Automatically stamped per release by src/http.mjs and scripts/build.mjs so every release
// changes /sw.js byte-for-byte, triggering native browser Service Worker updates.
const APP_VERSION = '__APP_VERSION__';
const APP_BUILD = '__APP_BUILD__';
const CACHE_PREFIX = 'smarttech-pm-shell-';
const CURRENT_CACHE = `${CACHE_PREFIX}${APP_VERSION}-${APP_BUILD}`;
const SHELL_ASSET_RE = /^\/(index\.html|app\.js|integrations\.js|info\.js|countries-flags\.js|app\.css|i18n\.js|maintenance\.js|matrix\.js|qr\.js|manifest\.webmanifest|logo\.svg|avatar-male\.svg|avatar-female\.svg|avatar-neutral\.svg|icon-192\.png|icon-512\.png|icon-maskable-512\.png|apple-touch-icon\.png)$/;

function isAppCacheName(name) {
  return /^(smarttech|smart-tech|workbox|pwa-shell)/i.test(String(name || ''));
}

self.addEventListener('install', event => {
  event.waitUntil(self.skipWaiting());
});

self.addEventListener('activate', event => {
  event.waitUntil((async () => {
    // Remove only outdated application caches; preserves cookies, storage, sessions & push subscriptions.
    const names = await caches.keys();
    await Promise.all(
      names
        .filter(name => name !== CURRENT_CACHE && isAppCacheName(name))
        .map(name => caches.delete(name))
    );
    await self.clients.claim();
    const clients = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
    for (const client of clients) {
      client.postMessage({ type: 'smarttech:sw-activated', version: APP_VERSION, build: APP_BUILD });
    }
  })());
});

self.addEventListener('message', event => {
  const data = event.data;
  if (!data || typeof data !== 'object') return;
  if (data.type === 'SKIP_WAITING') {
    self.skipWaiting();
    return;
  }
  if (data.type === 'GET_VERSION') {
    const reply = { type: 'smarttech:sw-version', version: APP_VERSION, build: APP_BUILD, cache: CURRENT_CACHE };
    if (event.ports?.[0]) event.ports[0].postMessage(reply);
    else if (event.source?.postMessage) event.source.postMessage(reply);
  }
});

// Online-first app shell: always fetch fresh assets from the server without mutating navigate Request mode.
self.addEventListener('fetch', event => {
  if (event.request.method !== 'GET') return;
  const url = new URL(event.request.url);
  if (url.origin !== self.location.origin) return;
  if (url.pathname.startsWith('/api/')) return;
  const isNav = event.request.mode === 'navigate';
  const isShellAsset = SHELL_ASSET_RE.test(url.pathname);
  if (!isNav && !isShellAsset) return;

  event.respondWith((async () => {
    try {
      const response = await fetch(event.request.url, {
        cache: 'no-store',
        credentials: 'same-origin',
      });
      if (response.ok && isShellAsset && url.pathname !== '/index.html') {
        const clone = response.clone();
        caches.open(CURRENT_CACHE).then(cache => cache.put(url.pathname, clone)).catch(() => {});
      }
      return response;
    } catch (err) {
      if (isShellAsset) {
        const cached = await caches.match(url.pathname);
        if (cached) return cached;
      }
      throw err;
    }
  })());
});

function resolveNotificationUrl(data) {
  if (data && typeof data.url === 'string' && /^\/#[a-z0-9/_-]+$/i.test(data.url)) {
    return data.url;
  }
  if (data?.taskId) return `/#task/${Number(data.taskId)}`;
  if (data?.projectId && data?.discussionId) {
    return `/#project/${Number(data.projectId)}/discussions/${Number(data.discussionId)}`;
  }
  if (data?.projectId) return `/#project/${Number(data.projectId)}`;
  return '/#board';
}

self.addEventListener('push', event => {
  event.waitUntil((async () => {
    let payload = {};
    if (event.data) {
      try {
        payload = event.data.json();
      } catch {
        const text = event.data.text();
        payload = { title: 'Smart Tech PM', body: text || '' };
      }
    }
    const title = String(payload.title || 'Smart Tech PM');
    const body = String(payload.body || '');
    const url = resolveNotificationUrl(payload);
    const notificationId = payload.notificationId ?? null;
    const tag = String(payload.tag || (notificationId ? `smarttech-notif-${notificationId}` : 'smarttech-push'));

    const notifData = {
      url,
      notificationId,
      type: payload.type || 'task_updated',
      taskId: payload.taskId ?? null,
      projectId: payload.projectId ?? null,
      discussionId: payload.discussionId ?? null,
    };

    await self.registration.showNotification(title, {
      body,
      icon: '/icon-192.png',
      badge: '/icon-192.png',
      tag,
      renotify: false,
      timestamp: Number(payload.timestamp) || Date.now(),
      data: notifData,
    });

    const clients = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
    for (const client of clients) {
      client.postMessage({ type: 'smarttech:push-received', ...notifData, title, body, tag });
    }
  })());
});

self.addEventListener('pushsubscriptionchange', event => {
  event.waitUntil((async () => {
    try {
      const appKey = event.oldSubscription?.options?.applicationServerKey;
      if (!appKey) return;
      const newSub = await self.registration.pushManager.subscribe({
        userVisibleOnly: true,
        applicationServerKey: appKey,
      });
      const json = newSub.toJSON();
      const clients = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
      for (const client of clients) {
        client.postMessage({ type: 'smarttech:push-resubscribed', subscription: json });
      }
    } catch { /* will re-sync on next app foreground */ }
  })());
});

self.addEventListener('notificationclick', event => {
  event.notification.close();
  const data = event.notification?.data || {};
  const targetUrl = resolveNotificationUrl(data);
  event.waitUntil((async () => {
    const clientList = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
    for (const client of clientList) {
      if (new URL(client.url).origin !== self.location.origin) continue;
      if ('focus' in client) await client.focus();
      client.postMessage({ type: 'smarttech:open-notification', ...data, url: targetUrl });
      return;
    }
    if (self.clients.openWindow) {
      await self.clients.openWindow(targetUrl);
    }
  })());
});
