'use strict';

// Automatically stamped per release by src/http.mjs so every release changes /sw.js byte-for-byte,
// triggering native Service Worker updates while dist/public/sw.js remains byte-identical to release checksums.
const APP_VERSION = '__APP_VERSION__';
const APP_BUILD = '__APP_BUILD__';
const IS_STAMPED = Boolean(APP_BUILD && APP_BUILD !== '__APP_BUILD__' && APP_BUILD !== 'dev');
const CACHE_PREFIX = 'smarttech-pm-shell-';
const CURRENT_CACHE = `${CACHE_PREFIX}${APP_VERSION}-${APP_BUILD}`;
const CRITICAL_SHELL_ASSETS = [
  '/file-preview.js',
  '/office-preview-worker.js',
  '/sheetjs.js',
  '/task-workspace.js',
  '/workspace-customizer.js',
  '/voice-input.js',
  '/proofreading.js',
  '/proof-worker.js',
  '/onboarding-tour.js',
  '/onboarding-admin.js',
  '/pdfjs.js',
  '/pdfjs-worker.js',
  '/app.css',
  '/i18n.js',
  '/countries-flags.js',
  '/qr.js',
  '/matrix.js',
  '/maintenance.js',
  '/integrations.js',
  '/info.js',
  '/support.js',
  '/employee-monitoring.js',
  '/system-admin.js',
  '/mcp-admin.js',
  '/work-time-admin.js',
  '/webmail-viewer.js',
  '/webmail-compose.js',
  '/webmail-ui.js',
  '/app.js',
  '/manifest.webmanifest',
  '/logo.svg',
];
const SHELL_ASSET_RE = /^\/(proofreading\.js|proof-(?:worker|hy|en|ru)\.js|voice-input\.js|support\.js|task-workspace\.js|workspace-customizer\.js|onboarding-tour\.js|onboarding-admin\.js|employee-monitoring\.js|system-admin\.js|mcp-admin\.js|work-time-admin\.js|webmail-viewer\.js|webmail-compose\.js|webmail-ui\.js|file-preview\.js|office-preview-worker\.js|sheetjs\.js|pdfjs\.js|pdfjs-worker\.js|index\.html|app\.js|integrations\.js|info\.js|countries-flags\.js|app\.css|i18n\.js|maintenance\.js|matrix\.js|qr\.js|manifest\.webmanifest|(?:mail-)?logo\.svg|avatar-male\.svg|avatar-female\.svg|avatar-neutral\.svg|bg-[a-z0-9-]+\.svg|(?:mail-)?icon-192\.png|(?:mail-)?icon-512\.png|(?:mail-)?icon-maskable-512\.png|(?:mail-)?apple-touch-icon\.png|screenshot-wide\.png|screenshot-narrow\.png)$/;

function isAppCacheName(name) {
  return /^(smarttech|smart-tech|workbox|pwa-shell)/i.test(String(name || ''));
}

// The two installed apps share an origin. Never wake, focus or update the other app.
async function appWindows() {
  const windows = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
  return windows.filter(client => {
    const url = new URL(client.url);
    const mail = url.pathname === '/mail' || url.pathname === '/mail/';
    return url.origin === self.location.origin && !mail;
  });
}

function buildVersionedUrl(pathname) {
  return IS_STAMPED ? `${pathname}?v=${encodeURIComponent(APP_BUILD)}` : pathname;
}

function isValidAssetResponse(pathname, response) {
  if (!response || !response.ok || response.status !== 200 || response.type === 'opaque') return false;
  const ct = String(response.headers.get('content-type') || '').toLowerCase();
  if (pathname.endsWith('.js')) return ct.includes('javascript');
  if (pathname.endsWith('.css')) return ct.includes('text/css');
  if (pathname.endsWith('.webmanifest')) return ct.includes('manifest') || ct.includes('json');
  if (pathname.endsWith('.svg')) return ct.includes('image/svg');
  if (pathname.endsWith('.png')) return ct.includes('image/png');
  if (pathname === '/' || pathname.endsWith('.html')) return ct.includes('text/html');
  return true;
}

async function verifyAndPrecacheRelease() {
  const readiness = await fetch('/api/v1/health', { cache: 'no-store', credentials: 'same-origin' });
  if (!readiness.ok || !(await readiness.json()).ok) throw new Error('Server is not ready');
  const healthRes = await fetch('/api/v1/client-version', { cache: 'no-store', credentials: 'same-origin' });
  if (!healthRes.ok) throw new Error('Health endpoint unavailable during SW install');
  const health = await healthRes.json();
  if (!health?.revision || !health.version) {
    throw new Error('Server release is not ready');
  }
  if (IS_STAMPED && health.revision && String(health.revision) !== APP_BUILD) {
    throw new Error('Release build mismatch during deployment');
  }

  const entryRes = await fetch('/', { cache: 'no-store', credentials: 'same-origin', redirect: 'follow' });
  if (!isValidAssetResponse('/index.html', entryRes)) {
    throw new Error('App entry shell invalid during SW install');
  }
  const entryHtml = await entryRes.text();
  if (!entryHtml || (IS_STAMPED && (!entryHtml.includes(APP_BUILD) || !entryHtml.includes(`content="${APP_VERSION}"`)))) {
    throw new Error('App entry shell version mismatch');
  }

  const cache = await caches.open(CURRENT_CACHE);
  await cache.put('/index.html', new Response(entryHtml, {
    status: 200,
    headers: { 'Content-Type': 'text/html; charset=utf-8' },
  }));
  await Promise.all(CRITICAL_SHELL_ASSETS.map(async asset => {
    const res = await fetch(buildVersionedUrl(asset), { cache: 'no-store', credentials: 'same-origin' });
    if (!isValidAssetResponse(asset, res)) {
      throw new Error(`Invalid shell asset: ${asset}`);
    }
    const bytes = await res.clone().arrayBuffer();
    if (!bytes.byteLength) {
      throw new Error(`Empty shell asset: ${asset}`);
    }
    await cache.put(asset, res);
  }));
}

async function purgeObsoleteCaches() {
  // Remove only outdated application caches; preserves cookies, storage, sessions, MFA & push subscriptions.
  const names = await caches.keys();
  await Promise.all(
    names
      .filter(name => name !== CURRENT_CACHE && isAppCacheName(name))
      .map(name => caches.delete(name))
  );
}

self.addEventListener('install', event => {
  event.waitUntil((async () => {
    try {
      await verifyAndPrecacheRelease();
    } catch (err) {
      await caches.delete(CURRENT_CACHE).catch(() => {});
      throw err;
    }
    if (!self.registration.active) {
      await self.skipWaiting();
      return;
    }
    const clients = await appWindows();
    const hasVisibleClient = clients.some(c => c.visibilityState === 'visible');
    if (!hasVisibleClient) {
      await self.skipWaiting();
      return;
    }
    for (const client of clients) {
      client.postMessage({ type: 'smarttech:sw-waiting', version: APP_VERSION, build: APP_BUILD });
    }
  })());
});

self.addEventListener('activate', event => {
  event.waitUntil((async () => {
    await purgeObsoleteCaches();
    await self.clients.claim();
    const clients = await appWindows();
    for (const client of clients) {
      client.postMessage({ type: 'smarttech:sw-activated', version: APP_VERSION, build: APP_BUILD });
    }
  })());
});

self.addEventListener('message', event => {
  const data = event.data;
  if (!data || typeof data !== 'object') return;
  if (data.type === 'SKIP_WAITING') {
    event.waitUntil(self.skipWaiting());
    return;
  }
  if (data.type === 'PURGE_OLD_CACHES') {
    event.waitUntil(purgeObsoleteCaches());
    return;
  }
  if (data.type === 'GET_VERSION') {
    const reply = { type: 'smarttech:sw-version', version: APP_VERSION, build: APP_BUILD };
    if (event.ports?.[0]) event.ports[0].postMessage(reply);
    else if (event.source?.postMessage) event.source.postMessage(reply);
  }
});

// Online-first app shell: always fetch fresh version-matched assets from the server without mutating navigate mode.
self.addEventListener('fetch', event => {
  if (event.request.method !== 'GET') return;
  const url = new URL(event.request.url);
  if (url.origin !== self.location.origin) return;
  if (url.pathname.startsWith('/api/')) return;
  const isNav = event.request.mode === 'navigate';
  const isShellAsset = SHELL_ASSET_RE.test(url.pathname);
  if (!isNav && !isShellAsset) return;

  event.respondWith((async () => {
    if (isNav) {
      try {
        const response = await fetch(event.request.url, {
          cache: 'no-store',
          credentials: 'same-origin',
        });
        if (response.redirected && response.url.startsWith(self.location.origin)) {
          return Response.redirect(response.url, 302);
        }
        return response;
      } catch (err) {
        try {
          const cur = await caches.open(CURRENT_CACHE);
          const fallback = await cur.match('/index.html');
          if (fallback && isValidAssetResponse('/index.html', fallback)) return fallback;
        } catch { /* ignore */ }
        throw err;
      }
    }

    const readCached = async () => {
      try {
        const cur = await caches.open(CURRENT_CACHE);
        const hit = await cur.match(url.pathname);
        if (hit && isValidAssetResponse(url.pathname, hit)) return hit;
      } catch { /* ignore */ }
      return null;
    };

    try {
      const response = await fetch(buildVersionedUrl(url.pathname), {
        cache: 'no-store',
        credentials: 'same-origin',
      });
      if (isValidAssetResponse(url.pathname, response)) {
        if (url.pathname !== '/index.html') {
          const clone = response.clone();
          clone.arrayBuffer().then(bytes => {
            if (!bytes.byteLength) return null;
            return caches.open(CURRENT_CACHE).then(cache => cache.put(url.pathname, new Response(bytes, {
              status: 200,
              headers: { 'Content-Type': response.headers.get('content-type') || 'application/octet-stream' },
            })));
          }).catch(() => {});
        }
        return response;
      }
      if (url.pathname !== '/index.html') {
        const cached = await readCached();
        if (cached) return cached;
      }
      return response;
    } catch (err) {
      if (url.pathname !== '/index.html') {
        const cached = await readCached();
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

    const clients = await appWindows();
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
      const clients = await appWindows();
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
    const clientList = await appWindows();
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

// Background Sync: notify open clients to refresh state and check for updates after connectivity returns.
self.addEventListener('sync', event => {
  if (event.tag !== 'smarttech-reconnect-sync') return;
  event.waitUntil((async () => {
    try { await self.registration.update(); } catch { /* ignore offline */ }
    const clients = await appWindows();
    for (const client of clients) {
      client.postMessage({ type: 'smarttech:bg-sync', version: APP_VERSION, build: APP_BUILD });
    }
  })());
});

// Periodic Background Sync: keep installed PWA shell up to date without caching private API responses.
self.addEventListener('periodicsync', event => {
  if (event.tag !== 'smarttech-version-sync') return;
  event.waitUntil((async () => {
    try { await self.registration.update(); } catch { /* ignore transient offline */ }
    const clients = await appWindows();
    for (const client of clients) {
      client.postMessage({ type: 'smarttech:periodic-sync', version: APP_VERSION, build: APP_BUILD });
    }
  })());
});
