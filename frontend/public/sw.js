// Bump on any change to this file so old caches are dropped
const CACHE_NAME = 'vanilla-monitor-cache-v2';
const ASSETS_TO_CACHE = [
  '/',
  '/manifest.json'
];

// Self-destruct if running in development mode to prevent chunk caching issues
if (
  self.location.hostname === 'localhost' ||
  self.location.hostname === '127.0.0.1' ||
  self.location.hostname.startsWith('192.168.')
) {
  self.addEventListener('install', () => {
    self.skipWaiting();
  });
  self.addEventListener('activate', (event) => {
    event.waitUntil(
      self.registration.unregister()
        .then(() => self.clients.matchAll())
        .then((clients) => {
          clients.forEach((client) => {
            if (client.url) client.navigate(client.url);
          });
        })
    );
  });
}

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches.open(CACHE_NAME).then((cache) => {
      return cache.addAll(ASSETS_TO_CACHE);
    })
  );
  self.skipWaiting();
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys().then((keys) => {
      return Promise.all(
        keys.map((key) => {
          if (key !== CACHE_NAME) {
            return caches.delete(key);
          }
        })
      );
    })
  );
  self.clients.claim();
});

self.addEventListener('fetch', (event) => {
  // Bypass service worker fetch interception entirely in development
  if (
    self.location.hostname === 'localhost' ||
    self.location.hostname === '127.0.0.1' ||
    self.location.hostname.startsWith('192.168.')
  ) {
    return;
  }

  // Only cache GET requests
  if (event.request.method !== 'GET') return;

  // Skip browser extensions and chrome:// URLs
  if (!event.request.url.startsWith(self.location.origin)) return;

  const url = new URL(event.request.url);

  // Build assets have hashed names, so a cached copy is never stale
  if (url.pathname.startsWith('/_next/static/')) {
    event.respondWith(
      caches.match(event.request).then((cached) => cached || fetchAndCache(event.request))
    );
    return;
  }

  // Pages and data: network first so a new deploy reaches phones; cache when offline or slow
  event.respondWith(networkFirst(event.request));
});

function fetchAndCache(request) {
  return fetch(request).then((response) => {
    if (response && response.status === 200 && response.type === 'basic') {
      const copy = response.clone();
      caches.open(CACHE_NAME).then((cache) => cache.put(request, copy));
    }
    return response;
  });
}

// Waits up to 4s for the network, then uses the cached copy if there is one
function networkFirst(request) {
  const network = fetchAndCache(request);
  const timeout = new Promise((resolve) => setTimeout(() => resolve('timeout'), 4000));
  return Promise.race([network.catch(() => null), timeout]).then(async (res) => {
    if (res && res !== 'timeout') return res;
    const cached =
      (await caches.match(request)) ||
      (request.mode === 'navigate' ? await caches.match('/') : undefined);
    if (cached) return cached;
    return network.catch(() => Response.error());
  });
}
