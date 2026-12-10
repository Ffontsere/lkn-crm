// Service Worker de Pipeline CRM LKN
// - HTML i fitxers propis: primer xarxa, si no hi ha connexió, la còpia en cache.
// - Llibreries de cdnjs (Chart.js, SheetJS, ExcelJS): primer cache.
// - Mai es guarda a cache la API del Worker (/crm-pipeline).
const CACHE = "lkn-crm-v10";
// Tipografies (abans incrustades en base64 a index.html): es desen en instal·lar perquè funcionin sense connexió.
const FONTS = [
  "archivo-narrow-600", "archivo-narrow-700",
  "dm-mono-500-latin", "dm-mono-500-latin-ext",
  "dm-sans-latin", "dm-sans-latin-ext",
  "open-sans-400", "open-sans-600", "open-sans-700"
].map(f => `./fonts/${f}.woff2`);

self.addEventListener("install", e => {
  self.skipWaiting();
  e.waitUntil(caches.open(CACHE).then(c => c.addAll(FONTS)).catch(err => console.warn("SW: no s'han pogut desar les tipografies:", err)));
});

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
