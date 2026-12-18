// Service worker: keeps MapTracer's own files so the app opens offline.
//
// Network first: online, every load gets the latest files (and refreshes the copies kept here);
// offline, or when the network takes more than a few seconds, the kept copies answer instead.
// So a new deploy needs no version bump. Each file is checked with the server even if the
// browser's HTTP cache holds it (a cheap 304 when unchanged), so a deploy's page and scripts
// always arrive together, whatever cache lifetime the host gives them. Map tiles, elevation, routing and search requests go to
// their servers untouched: the browser's HTTP cache handles tiles, as their usage policies ask.

const CACHE = 'maptracer-shell-v1';
const SHELL = [
  './',
  './index.html',
  './manifest.webmanifest',
  './favicon.svg',
  './css/style.css',
  './js/app.js',
  './js/codec.js',
  './js/elevation.js',
  './js/export.js',
  './js/geo.js',
  './js/gpx.js',
  './js/icons.js',
  './js/layers.js',
  './js/library.js',
  './js/naming.js',
  './js/pace.js',
  './js/profile.js',
  './js/qr.js',
  './js/routing.js',
  './js/share.js',
  './js/upstream.js',
  './vendor/basecoat/basecoat.cdn.min.css',
  './vendor/basecoat/basecoat.min.js',
  './vendor/basecoat/dropdown-menu.min.js',
  './vendor/basecoat/toast.min.js',
  './vendor/qrcode-generator/qrcode.mjs',
  './vendor/leaflet/leaflet.css',
  './vendor/leaflet/leaflet.js',
  './vendor/leaflet/images/layers.png',
  './vendor/leaflet/images/layers-2x.png',
  './icons/icon-192.png',
  './icons/icon-512.png',
  './icons/maskable-512.png',
  './icons/apple-touch-icon.png',
];
const SLOW_MS = 4000;

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches
      .open(CACHE)
      .then((cache) => cache.addAll(SHELL.map((url) => new Request(url, { cache: 'reload' }))))
      .then(() => self.skipWaiting()),
  );
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches
      .keys()
      .then((keys) => Promise.all(keys.filter((k) => k.startsWith('maptracer-shell-') && k !== CACHE).map((k) => caches.delete(k))))
      .then(() => self.clients.claim()),
  );
});

self.addEventListener('fetch', (event) => {
  const req = event.request;
  if (req.method !== 'GET' || new URL(req.url).origin !== self.location.origin) return;

  // A navigation can't be re-made with options; pages are served uncached anyway.
  const network = req.mode === 'navigate' ? fetch(req) : fetch(req, { cache: 'no-cache' });
  // Refresh the kept copy in the background (the clone is taken before the page reads the body).
  event.waitUntil(
    network
      .then(async (res) => {
        if (!res.ok || res.type !== 'basic') return;
        const copy = res.clone();
        await (await caches.open(CACHE)).put(req, copy);
      })
      .catch(() => {}),
  );
  event.respondWith(respond(req, network));
});

async function kept(req) {
  const cache = await caches.open(CACHE);
  return (await cache.match(req, { ignoreSearch: true })) || (req.mode === 'navigate' ? cache.match('./') : undefined);
}

async function respond(req, network) {
  const slow = new Promise((resolve) => setTimeout(resolve, SLOW_MS)).then(() => kept(req));
  try {
    // Whichever comes first: the network, or a kept copy once the network is slow.
    // With nothing kept, keep waiting for the network.
    return await Promise.race([network, slow.then((hit) => hit || network)]);
  } catch {
    return (await kept(req)) || Response.error();
  }
}
