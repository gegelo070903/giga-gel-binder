// Giga Gel Binder service worker (John, 2026-12-15): permanent
// cache + PWA offline. Zero-cost static hosting (GitHub Pages
// subpath): every URL here is resolved against the worker's own
// scope, never assumed to live at the domain root.
//
// Strategy by request class:
//   navigations / index.html : network-first (a new deploy is
//     picked up immediately; the cached shell is only the
//     offline fallback, so users can never be trapped on a
//     stale app)
//   same-origin static + catalog.json : stale-while-revalidate
//   card faces/thumbnails (exchange CDN + TCGdex) : cache-first,
//     size-capped with LRU-ish trim (see IMAGE_CAP note)
//   Google Fonts : stale-while-revalidate
//   everything else (Firebase/Auth/Firestore): untouched
//
// IMAGE_CAP note: cdn.pokemon-tcg.exchange sends no CORS headers,
// so its responses are opaque in Cache Storage. Chrome pads each
// opaque entry by ~7MB of quota accounting, so caching all 4,577
// thumbs would invite quota eviction of the whole origin. The
// cap keeps a generous working set (900 images = 50 screenfuls)
// while staying quota-safe; the browser HTTP cache (the CDN
// sends max-age=31536000, immutable) still holds the rest.
// Self-hosting the images same-origin or behind CORS removes
// the padding and lets this cap rise to the full catalog.

const VERSION = "v1";
const SHELL_CACHE = `ggb-shell-${VERSION}`;
const RUNTIME_CACHE = `ggb-runtime-${VERSION}`;
const IMAGE_CACHE = `ggb-images-${VERSION}`;
const IMAGE_CAP = 900;
const KEEP = new Set([SHELL_CACHE, RUNTIME_CACHE, IMAGE_CACHE]);

const IMAGE_HOSTS = new Set(["cdn.pokemon-tcg.exchange", "assets.tcgdex.net"]);
const FONT_HOSTS = new Set(["fonts.googleapis.com", "fonts.gstatic.com"]);

self.addEventListener("install", (event) => {
  // Precache the shell document + catalog so even the first
  // visit can reload offline, then activate immediately;
  // navigations are network-first, so no client is stuck on
  // an old shell.
  event.waitUntil(
    (async () => {
      const cache = await caches.open(SHELL_CACHE);
      const scope = self.registration.scope;
      await Promise.allSettled([
        cache.add(new URL("./", scope).href),
        cache.add(new URL("catalog.json", scope).href),
        cache.add(new URL("manifest.webmanifest", scope).href),
      ]);
      await self.skipWaiting();
    })(),
  );
});

self.addEventListener("activate", (event) => {
  event.waitUntil(
    (async () => {
      const names = await caches.keys();
      await Promise.all(names.filter((n) => n.startsWith("ggb-") && !KEEP.has(n)).map((n) => caches.delete(n)));
      await self.clients.claim();
    })(),
  );
});

// Serialize image-cache mutations (put / LRU touch / trim) so
// concurrent image loads cannot race the trim.
let imageQueue = Promise.resolve();
function queueImageOp(op) {
  imageQueue = imageQueue.then(op, op);
  return imageQueue;
}

async function trimImageCache(cache) {
  const keys = await cache.keys();
  const excess = keys.length - IMAGE_CAP;
  if (excess <= 0) return;
  // Cache.keys() is insertion-ordered; touches re-insert at the
  // end, so the front is least-recently-used.
  await Promise.all(keys.slice(0, excess).map((k) => cache.delete(k)));
}

async function putImage(cache, request, response) {
  try {
    await cache.put(request, response);
  } catch {
    // Quota pressure (opaque padding): shed the oldest half and
    // retry once; if it still fails, the image simply is not
    // cached this time — display is never blocked on caching.
    const keys = await cache.keys();
    await Promise.all(keys.slice(0, Math.floor(keys.length / 2)).map((k) => cache.delete(k)));
    try { await cache.put(request, response); } catch { /* give up caching this one */ }
    return;
  }
  await trimImageCache(cache);
}

async function imageCacheFirst(event, request) {
  const cache = await caches.open(IMAGE_CACHE);
  const hit = await cache.match(request, { ignoreVary: true });
  if (hit) {
    // LRU touch: move the entry to the newest end.
    event.waitUntil(queueImageOp(async () => {
      const fresh = await cache.match(request, { ignoreVary: true });
      if (fresh) {
        await cache.delete(request);
        try { await cache.put(request, fresh); } catch { /* quota: entry drops, refetched next time */ }
      }
    }));
    return hit;
  }
  const response = await fetch(request);
  if (response.ok || response.type === "opaque") {
    const copy = response.clone();
    event.waitUntil(queueImageOp(() => putImage(cache, request, copy)));
  }
  return response;
}

async function staleWhileRevalidate(event, request, cacheName) {
  const cache = await caches.open(cacheName);
  const hit = await cache.match(request, { ignoreVary: true });
  const network = fetch(request)
    .then(async (response) => {
      if (response.ok || response.type === "opaque") {
        try { await cache.put(request, response.clone()); } catch { /* quota: skip */ }
      }
      return response;
    })
    .catch(() => null);
  if (hit) {
    event.waitUntil(network);
    return hit;
  }
  const response = await network;
  if (response) return response;
  throw new Error("offline and not cached");
}

async function navigationNetworkFirst(event, request) {
  const cache = await caches.open(SHELL_CACHE);
  const shellUrl = new URL("./", self.registration.scope).href;
  try {
    const response = await fetch(request);
    if (response.ok) {
      const copy = response.clone();
      event.waitUntil(cache.put(shellUrl, copy).catch(() => {}));
    }
    return response;
  } catch {
    const hit = await cache.match(shellUrl, { ignoreVary: true });
    if (hit) return hit;
    throw new Error("offline and shell not cached");
  }
}

self.addEventListener("fetch", (event) => {
  const { request } = event;
  if (request.method !== "GET") return;
  let url;
  try { url = new URL(request.url); } catch { return; }

  if (request.mode === "navigate") {
    event.respondWith(navigationNetworkFirst(event, request));
    return;
  }
  if (IMAGE_HOSTS.has(url.hostname)) {
    event.respondWith(imageCacheFirst(event, request));
    return;
  }
  if (FONT_HOSTS.has(url.hostname)) {
    event.respondWith(staleWhileRevalidate(event, request, RUNTIME_CACHE));
    return;
  }
  if (url.origin === self.location.origin) {
    // index.html requested directly (not a navigation) is also
    // network-first via the navigation handler's shell copy;
    // here it is just another static file, but never serve a
    // stale shell document from SWR.
    if (url.pathname.endsWith("/index.html") || url.pathname.endsWith("/sw.js")) return;
    event.respondWith(staleWhileRevalidate(event, request, RUNTIME_CACHE));
  }
  // Cross-origin non-image (Firebase, Auth): leave untouched.
});
