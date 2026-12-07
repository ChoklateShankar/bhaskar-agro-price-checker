const SHELL_CACHE = "bhaskar-agro-shell-v3";
const DATA_CACHE = "bhaskar-agro-data-v3";

const SHELL_ASSETS = [
  "/",
  "/index.html",
  "/manifest.json",
  "/icon-192.png",
  "/icon-512.png",
  "/icon.svg",
  "/xlsx.full.min.js",
  "/baseline-catalog.json"
];

self.addEventListener("install", (event) => {
  event.waitUntil(
    caches.open(SHELL_CACHE).then((cache) => cache.addAll(SHELL_ASSETS))
  );
  self.skipWaiting();
});

self.addEventListener("activate", (event) => {
  const keep = new Set([SHELL_CACHE, DATA_CACHE]);
  event.waitUntil(
    caches.keys().then((keys) =>
      Promise.all(
        keys.filter((key) => !keep.has(key)).map((key) => caches.delete(key))
      )
    )
  );
  self.clients.claim();
});

self.addEventListener("fetch", (event) => {
  const req = event.request;
  if (req.method !== "GET") return;

  const url = new URL(req.url);
  if (url.origin !== self.location.origin) return;

  // Network-first for live catalog API, falling back to last synced cached catalog when offline
  if (url.pathname === "/api/catalog") {
    event.respondWith(
      fetch(req)
        .then((response) => {
          if (response && response.ok) {
            const clone = response.clone();
            caches.open(DATA_CACHE).then((cache) => cache.put("/api/catalog", clone));
          }
          return response;
        })
        .catch(async () => {
          const cached = await caches.match("/api/catalog");
          if (cached) {
            const headers = new Headers(cached.headers);
            headers.set("X-Offline-Cache", "true");
            return new Response(cached.body, {
              status: cached.status,
              statusText: cached.statusText,
              headers
            });
          }
          const baseline = await caches.match("/baseline-catalog.json");
          if (baseline) {
            const baselineJson = await baseline.json();
            return new Response(
              JSON.stringify({ ok: true, source: "offline-baseline", catalog: baselineJson }),
              {
                status: 200,
                headers: {
                  "Content-Type": "application/json; charset=utf-8",
                  "X-Offline-Cache": "true"
                }
              }
            );
          }
          return new Response(JSON.stringify({ ok: false, error: "Offline" }), {
            status: 503,
            headers: { "Content-Type": "application/json; charset=utf-8" }
          });
        })
    );
    return;
  }

  // Never cache other /api/ endpoints
  if (url.pathname.startsWith("/api/")) return;

  // Cache-first for app shell static assets
  event.respondWith(
    caches.match(req).then((cached) => {
      if (cached) return cached;
      return fetch(req)
        .then((response) => {
          if (response && response.status === 200 && response.type === "basic") {
            const clone = response.clone();
            caches.open(SHELL_CACHE).then((cache) => cache.put(req, clone));
          }
          return response;
        })
        .catch(() => caches.match("/index.html"));
    })
  );
});
