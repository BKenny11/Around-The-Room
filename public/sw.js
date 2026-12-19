// Bump VERSION whenever the cached file list changes.
var APP_PREFIX = 'atr_';
var VERSION = 'version_05';
var CACHE_NAME = APP_PREFIX + VERSION;

// Relative paths resolve against this file, so it works at any base path.
var URLS = [
  './',
  './index.html',
  './game.css',
  './cards.js',
  './Hero.png',
  './manifest.json',
  './favicon.ico',
];

self.addEventListener('install', function (e) {
  self.skipWaiting();
  e.waitUntil(caches.open(CACHE_NAME).then(function (cache) { return cache.addAll(URLS); }));
});

// Delete caches from older versions.
self.addEventListener('activate', function (e) {
  e.waitUntil(
    caches.keys().then(function (keys) {
      return Promise.all(keys.map(function (key) {
        if (key.indexOf(APP_PREFIX) === 0 && key !== CACHE_NAME) return caches.delete(key);
      }));
    }).then(function () { return self.clients.claim(); })
  );
});

// Network first so a new deploy is picked up immediately; the cache is only an
// offline fallback (single-device mode still works without a connection).
// The multiplayer API is never touched here.
self.addEventListener('fetch', function (e) {
  var req = e.request;
  var url = new URL(req.url);
  if (req.method !== 'GET' || url.origin !== self.location.origin || url.pathname.indexOf('/api/') === 0) return;

  e.respondWith(
    fetch(req).then(function (res) {
      if (res.ok) {
        var copy = res.clone();
        caches.open(CACHE_NAME).then(function (cache) { cache.put(req, copy); });
      }
      return res;
    }).catch(function () {
      return caches.match(req, { ignoreSearch: true });
    })
  );
});
