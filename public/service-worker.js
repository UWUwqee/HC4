const CACHE_NAME = 'dshc-offline-scanner-v1';

self.addEventListener('install', (event) => {
  event.waitUntil((async () => {
    const cache = await caches.open(CACHE_NAME);
    const shellResponse = await fetch('/', { cache: 'reload' });
    if (!shellResponse.ok) throw new Error('The offline scanner app shell could not be cached.');
    await cache.put('/', shellResponse.clone());
    const manifestResponse = await fetch('/asset-manifest.json', { cache: 'reload' });
    if (!manifestResponse.ok) throw new Error('The offline scanner asset list could not be loaded.');
    const buildManifest = await manifestResponse.json();
    const assetPaths = new Set(['/manifest.webmanifest', '/offline-scanner-icon.svg']);
    const visited = new Set();
    const collectEntryAssets = (entryName) => {
      if (visited.has(entryName)) return;
      visited.add(entryName);
      const entry = buildManifest[entryName];
      if (!entry) return;
      if (entry.file.endsWith('.js') || entry.file.endsWith('.css')) assetPaths.add(`/${entry.file}`);
      for (const style of entry.css ?? []) assetPaths.add(`/${style}`);
      for (const importedEntry of [...(entry.imports ?? []), ...(entry.dynamicImports ?? [])]) collectEntryAssets(importedEntry);
    };
    for (const [entryName, entry] of Object.entries(buildManifest)) {
      if (entry.isEntry) collectEntryAssets(entryName);
    }
    await Promise.all([...assetPaths].map(async (path) => {
      const response = await fetch(path, { cache: 'reload' });
      if (!response.ok) throw new Error(`Offline scanner asset could not be cached: ${path}`);
      await cache.put(path, response);
    }));
    await self.skipWaiting();
  })());
});

self.addEventListener('activate', (event) => {
  event.waitUntil((async () => {
    const cacheNames = await caches.keys();
    await Promise.all(cacheNames
      .filter((cacheName) => cacheName.startsWith('dshc-offline-scanner-') && cacheName !== CACHE_NAME)
      .map((cacheName) => caches.delete(cacheName)));
    await self.clients.claim();
  })());
});

self.addEventListener('fetch', (event) => {
  const request = event.request;
  const requestUrl = new URL(request.url);
  if (request.method !== 'GET' || requestUrl.origin !== self.location.origin || requestUrl.pathname.startsWith('/api/')) return;
  if (request.mode === 'navigate') {
    event.respondWith((async () => {
      try {
        const response = await fetch(request);
        if (response.ok) {
          const cache = await caches.open(CACHE_NAME);
          await cache.put('/', response.clone());
        }
        return response;
      } catch {
        const cachedShell = await caches.match('/');
        if (cachedShell) return cachedShell;
        return new Response('Open the offline scanner once while connected to the internet to cache it.', {
          status: 503,
          headers: { 'Content-Type': 'text/plain; charset=utf-8' },
        });
      }
    })());
    return;
  }
  event.respondWith((async () => {
    const cachedResponse = await caches.match(request);
    if (cachedResponse) return cachedResponse;
    const response = await fetch(request);
    if (response.ok) {
      const cache = await caches.open(CACHE_NAME);
      await cache.put(request, response);
    }
    return response;
  })());
});
