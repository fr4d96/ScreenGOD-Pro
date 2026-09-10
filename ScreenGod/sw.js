// Service worker for the installable console.
//
// It deliberately caches NOTHING. Its only job is to satisfy the last
// requirement for installability - a browser will not offer "Install" without
// a registered worker that handles fetch - while staying out of the way.
//
// Caching would be actively harmful here. The console is useless without the
// server: every clue, the clock and the camera wall arrive over the WebSocket,
// so an offline shell would be a screen that looks alive and controls nothing.
// And a cached copy of clues.js or webShim.js would keep serving yesterday's
// code after a deploy, on the one machine nobody thinks to hard-refresh.
//
// If offline behaviour is ever wanted, the thing to cache is an explicit
// "server unreachable" page - not the app.

self.addEventListener("install", () => self.skipWaiting());

self.addEventListener("activate", (event) => {
  // Drop anything a previous version of this worker may have cached, so
  // turning caching on and off again cannot strand old assets.
  event.waitUntil(
    caches
      .keys()
      .then((keys) => Promise.all(keys.map((key) => caches.delete(key))))
      .then(() => self.clients.claim())
  );
});

// Pass-through. Present because installability requires a fetch handler.
self.addEventListener("fetch", () => {});
