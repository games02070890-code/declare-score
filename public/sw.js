// Minimal service worker: lets phones install Declare to the home screen.
// It does not cache anything, so players always get the latest version.
self.addEventListener("install", () => self.skipWaiting());
self.addEventListener("activate", (e) => e.waitUntil(self.clients.claim()));
self.addEventListener("fetch", () => {});
