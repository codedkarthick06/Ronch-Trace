// Ronch Traceability · offline shell (network first, cache as fallback).
// The app must keep working at the bench when the network drops, so the page
// itself is cached. The shared records are kept by cloud.js, not here.
const CACHE = "ronch-trace-v29";
const SHELL = ["./", "index.html", "dual.html", "app-config.js", "cloud.js", "manifest.json",
               "icons/icon-192.png", "icons/icon-512.png"];

self.addEventListener("install", e => {
  e.waitUntil(caches.open(CACHE).then(c => c.addAll(SHELL)).then(() => self.skipWaiting()));
});
self.addEventListener("activate", e => {
  e.waitUntil(caches.keys()
    .then(ks => Promise.all(ks.filter(k => k !== CACHE).map(k => caches.delete(k))))
    .then(() => self.clients.claim()));
});
self.addEventListener("fetch", e => {
  const u = new URL(e.request.url);
  if (e.request.method !== "GET") return;
  if (u.origin === location.origin && u.pathname.startsWith("/api/")) return;
  e.respondWith(fetch(e.request).then(r => {
    if (r.ok && (u.origin === location.origin || /gstatic\.com|cdnjs\.cloudflare\.com/.test(u.hostname))) {
      const copy = r.clone();
      caches.open(CACHE).then(c => c.put(e.request, copy));
    }
    // The host answered with an error page (site paused or down): use the saved copy.
    if (!r.ok && u.origin === location.origin) return caches.match(e.request, {ignoreSearch: true}).then(m => m || r);
    return r;
  }).catch(() => caches.match(e.request, {ignoreSearch: true}).then(m => m || caches.match("index.html"))));
});
