"use strict";
// Driver page with no signal: the page itself still opens. Published as sw.js next to the page.
// Network first, always: an update is never held back. The copy kept from the last good load is used only when the
// network cannot be reached. Only this page's own files are kept; never anything from the database or file storage.
const CACHE = "bt-driver-v1";
self.addEventListener("install", () => self.skipWaiting());
self.addEventListener("activate", e => e.waitUntil(self.clients.claim()));
self.addEventListener("fetch", e => {
  const u = new URL(e.request.url);
  if (e.request.method !== "GET" || u.origin !== self.location.origin) return;
  e.respondWith(fetch(e.request).then(r => {
    if (r.ok) { const copy = r.clone(); caches.open(CACHE).then(c => c.put(e.request, copy)).catch(() => {}); }
    return r;
  }).catch(() => caches.match(e.request, { ignoreSearch: true }).then(r => r || Response.error())));
});
