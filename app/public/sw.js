const SCOPE_PATH = new URL(self.registration.scope).pathname;
const CACHE_NAME = "taste-media-v1";
const MAX_ENTRIES = 600;
const TRIM_BATCH = 60;

self.addEventListener("install", () => {
  self.skipWaiting();
});

self.addEventListener("activate", (event) => {
  event.waitUntil((async () => {
    if (SCOPE_PATH !== "/") await caches.delete(CACHE_NAME);
    await self.clients.claim();
  })());
});

self.addEventListener("message", (event) => {
  if (event.data && event.data.type === "CLEAR_MEDIA_CACHE") {
    event.waitUntil(caches.delete(CACHE_NAME));
  }
});

function isCacheableMediaRequest(request) {
  // The shared private origin requires a fresh authorization check for every asset.
  if (SCOPE_PATH !== "/" || request.method !== "GET") return false;
  const url = new URL(request.url);
  if (url.origin !== self.location.origin) return false;
  if (!url.searchParams.has("v")) return false;
  return /^\/media\/[^/]+\/(thumb|preview)$/.test(url.pathname);
}

async function trimCache(cache) {
  const keys = await cache.keys();
  if (keys.length <= MAX_ENTRIES) return;
  const excess = keys.slice(0, Math.max(TRIM_BATCH, keys.length - MAX_ENTRIES));
  await Promise.all(excess.map((key) => cache.delete(key)));
}

self.addEventListener("fetch", (event) => {
  if (!isCacheableMediaRequest(event.request)) return;
  event.respondWith((async () => {
    const cache = await caches.open(CACHE_NAME);
    const cached = await cache.match(event.request);
    if (cached) return cached;
    const response = await fetch(event.request);
    if (response.status === 401) {
      await caches.delete(CACHE_NAME);
      return response;
    }
    const cacheControl = response.headers.get("cache-control") || "";
    if (response.ok && cacheControl.includes("immutable")) {
      event.waitUntil(cache.put(event.request, response.clone()).then(() => trimCache(cache)));
    }
    return response;
  })());
});
