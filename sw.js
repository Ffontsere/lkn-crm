// Service Worker de Pipeline CRM LKN
// - HTML i fitxers propis: primer xarxa, si no hi ha connexió, la còpia en cache.
// - Llibreries de cdnjs (Chart.js, SheetJS, ExcelJS): primer cache.
// - Mai es guarda a cache la API del Worker (/crm-pipeline).
const CACHE = "lkn-crm-v7";

self.addEventListener("install", () => self.skipWaiting());

self.addEventListener("activate", e => {
  e.waitUntil(
    caches.keys()
      .then(keys => Promise.all(keys.filter(k => k !== CACHE).map(k => caches.delete(k))))
      .then(() => self.clients.claim())
  );
});

self.addEventListener("fetch", e => {
  const req = e.request;
  if (req.method !== "GET") return;
  const url = new URL(req.url);
  if (url.pathname.includes("/crm-pipeline")) return;

  const sameOrigin = url.origin === self.location.origin;
  const cdn = url.hostname === "cdnjs.cloudflare.com";
  if (!sameOrigin && !cdn) return;

  if (cdn) {
    e.respondWith(
      caches.open(CACHE).then(cache =>
        cache.match(req).then(hit => hit || fetch(req).then(resp => {
          if (resp.ok || resp.type === "opaque") cache.put(req, resp.clone());
          return resp;
        }))
      )
    );
    return;
  }

  e.respondWith(
    caches.open(CACHE).then(cache =>
      fetch(req).then(resp => {
        if (resp.ok) cache.put(req, resp.clone());
        return resp;
      }).catch(() => cache.match(req, { ignoreSearch: true }))
    )
  );
});
