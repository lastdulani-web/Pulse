// Pulse service worker: cache the app shell so the app opens fully offline.
// Bump VERSION whenever you change any file, so phones pick up the update.
//
// Pulse shares its web address (and so its cache storage) with your other apps on
// GitHub Pages, so it only ever reads, writes and deletes caches whose names start
// with "pulse-", and only handles files inside its own folder.
const VERSION = 'pulse-v24';
const ASSETS = [
  './', 'index.html', 'manifest.webmanifest',
  'css/styles.css',
  'fonts/Outfit-Light.ttf', 'fonts/Outfit-Regular.ttf', 'fonts/Outfit-Medium.ttf', 'fonts/Outfit-SemiBold.ttf', 'fonts/Outfit-Bold.ttf', 'fonts/Outfit-ExtraBold.ttf',
  'js/app.js', 'js/db.js', 'js/meta.js', 'js/player.js', 'js/analyse.js', 'js/viz.js', 'js/sync.js',
  'assets/pulse-splash-v6.png', 'assets/pulse-logo-v6.png', 'assets/art-tile-v6.png',
  'icons/icon-192-v7.png', 'icons/icon-512-v7.png', 'icons/icon-maskable-512-v7.png', 'icons/apple-touch-icon-v7.png'
];
const APP_PATH = new URL('./', self.registration.scope).pathname;   // e.g. /pulse/

self.addEventListener('install', (e) => {
  e.waitUntil(caches.open(VERSION).then((c) => c.addAll(ASSETS.map((u) => new Request(u, { cache: 'reload' })))).then(() => self.skipWaiting()));
});

self.addEventListener('activate', (e) => {
  e.waitUntil(
    caches.keys()
      // Only Pulse's own old versions: other apps' caches are left alone
      .then((keys) => Promise.all(keys.filter((k) => k.startsWith('pulse-') && k !== VERSION).map((k) => caches.delete(k))))
      .then(() => self.clients.claim())
  );
});

self.addEventListener('fetch', (e) => {
  const req = e.request;
  if (req.method !== 'GET') return;
  const url = new URL(req.url);
  if (url.origin !== location.origin) return;
  if (!url.pathname.startsWith(APP_PATH)) return;       // not a Pulse file: let it through untouched
  e.respondWith(
    caches.open(VERSION).then((cache) =>
      cache.match(req, { ignoreSearch: true }).then((hit) =>
        hit || fetch(req).then((res) => {
          if (res.ok) cache.put(req, res.clone());
          return res;
        }).catch(() => (req.mode === 'navigate' ? cache.match('index.html') : Response.error()))
      )
    )
  );
});
