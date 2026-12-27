// Declare service worker: keeps the app's files on the phone so it opens instantly.
// Pages always check for the newest version first; everything else loads from the phone
// and refreshes quietly in the background. Live game traffic (/api) is never cached.
const CACHE = "declare-v16";
const CORE = [
  "/", "/online", "/style.css?v=20", "/app.js?v=25", "/online.css?v=9", "/online.js?v=15",
  "/online-rules.js", "/faces.js", "/sfx.js?v=8", "/voice.js?v=1", "/fx.js?v=4", "/vendor/qrcode.js",
  "/manifest.json", "/icon-192.png", "/apple-touch-icon.png?v=2",
  "/sounds/right-declare.mp3", "/sounds/game-winner.mp3?v=2", "/sounds/wrong-declare.mp3",
];
self.addEventListener("install", (e) => {
  self.skipWaiting();
  e.waitUntil(caches.open(CACHE).then((c) => Promise.allSettled(CORE.map((u) => c.add(u)))));
});
self.addEventListener("activate", (e) => {
  e.waitUntil((async () => {
    for (const k of await caches.keys()) if (k !== CACHE) await caches.delete(k);
    await self.clients.claim();
  })());
});
self.addEventListener("fetch", (e) => {
  const req = e.request;
  const url = new URL(req.url);
  if (req.method !== "GET" || url.origin !== location.origin) return;
  if (url.pathname.startsWith("/api/") || url.pathname === "/stats") return;
  if (url.pathname.endsWith("party-music.mp3")) return; // streamed, too big to keep
  // pages: network first, fall back to the saved copy when offline or slow
  if (req.mode === "navigate") {
    e.respondWith((async () => {
      try {
        const res = await fetch(req);
        const c = await caches.open(CACHE);
        c.put(req, res.clone());
        return res;
      } catch {
        return (await caches.match(req, { ignoreSearch: true })) || (await caches.match("/"));
      }
    })());
    return;
  }
  // files: answer from the phone straight away, refresh in the background
  e.respondWith((async () => {
    const c = await caches.open(CACHE);
    const hit = await c.match(req);
    const net = fetch(req).then((res) => { if (res.ok) c.put(req, res.clone()); return res; }).catch(() => null);
    if (hit) { e.waitUntil(net); return hit; }
    return (await net) || Response.error();
  })());
});
