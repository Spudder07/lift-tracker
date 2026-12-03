// Offline shell. Network first so a push to GitHub shows up on the next open; cache when offline.
const CACHE = "lift-tracker-v12";
const SHELL = ["./", "index.html", "styles.css", "app.js", "dropbox.js", "config.js",
  "manifest.webmanifest", "data/program.default.json", "icons/icon-180.png", "icons/icon-192.png", "icons/icon-512.png"];

self.addEventListener("install", (e) => {
  // cache: "reload" skips the browser's HTTP cache, so a new version never installs stale files.
  e.waitUntil(caches.open(CACHE).then((c) => c.addAll(SHELL.map((u) => new Request(u, { cache: "reload" })))).then(() => self.skipWaiting()));
});
self.addEventListener("activate", (e) => {
  e.waitUntil(caches.keys().then((keys) => Promise.all(keys.filter((k) => k !== CACHE).map((k) => caches.delete(k))))
    .then(() => self.clients.claim()));
});
self.addEventListener("fetch", (e) => {
  const url = new URL(e.request.url);
  if (e.request.method !== "GET" || url.origin !== location.origin) return; // Dropbox calls pass straight through
  e.respondWith(
    // no-cache: always ask GitHub whether the file changed (GitHub Pages lets browsers reuse files for 10 minutes).
    fetch(e.request.url, { cache: "no-cache", credentials: "same-origin" }).then((res) => {
      const copy = res.clone();
      caches.open(CACHE).then((c) => c.put(e.request, copy));
      return res;
    }).catch(() => caches.match(e.request, { ignoreSearch: true }).then((r) => r || caches.match("index.html")))
  );
});
