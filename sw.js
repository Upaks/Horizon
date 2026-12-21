/* Horizon service worker
   - App files: network first (always fresh when online), cached copy when offline.
   - Map style + TileJSON: network first with a short timeout, so weak signal falls back to the cache fast.
   - Map tiles, fonts, sprites: cache first (they never change at the same URL).
   Bump SHELL when you add or rename app files. */
const SHELL = 'hz-shell-v5';
const META = 'hz-meta';        // style + tilejson, never trimmed
const RUNTIME = 'hz-runtime';  // tiles you simply rode or looked at, trimmed to the newest MAX_RUNTIME
const SAVED = 'hz-saved';      // areas the rider saved on purpose, never trimmed
const MAX_RUNTIME = 2500;

const SHELL_FILES = [
  './', 'index.html', 'css/style.css',
  'js/app.js', 'js/voice.js', 'js/nav.js', 'js/hazards.js', 'js/weather.js', 'js/music.js', 'js/rides.js', 'js/offline.js',
  'vendor/maplibre-gl.js', 'vendor/maplibre-gl.css',
  'manifest.webmanifest', 'icons/icon-192.png', 'icons/icon-512.png',
];

self.addEventListener('install', (e) => {
  e.waitUntil(caches.open(SHELL).then((c) => c.addAll(SHELL_FILES)).then(() => self.skipWaiting()));
});

self.addEventListener('activate', (e) => {
  e.waitUntil((async () => {
    for (const k of await caches.keys()) if (k.startsWith('hz-shell-') && k !== SHELL) await caches.delete(k);
    await self.clients.claim();
  })());
});

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function networkFirst(req, cacheName, timeout) {
  const cache = await caches.open(cacheName);
  const lookup = () => cache.match(req, { ignoreSearch: true, ignoreVary: true });
  const net = fetch(req).then((res) => { if (res && res.ok) cache.put(req, res.clone()); return res; });
  net.catch(() => {}); // avoid unhandled rejection if the timeout wins
  try {
    return await Promise.race([net, sleep(timeout).then(async () => (await lookup()) || net)]);
  } catch (err) {
    const hit = await lookup();
    if (hit) return hit;
    throw err;
  }
}

let puts = 0;
async function trim(cache) {
  if (++puts % 50) return;
  const keys = await cache.keys();
  for (let i = 0; i < keys.length - MAX_RUNTIME; i++) await cache.delete(keys[i]);
}

// while the rider is saving an area, tiles go to the permanent cache instead of the trimmed one
let saving = false;
self.addEventListener('message', (e) => { if (e.data && e.data.type === 'saving') saving = !!e.data.on; });

async function cacheFirst(req) {
  const hit = await caches.match(req, { ignoreVary: true });
  if (hit) return hit;
  const res = await fetch(req);
  if (res && res.ok) {
    const c = await caches.open(saving ? SAVED : RUNTIME);
    c.put(req, res.clone());
    if (!saving) trim(c);
  }
  return res;
}

self.addEventListener('fetch', (e) => {
  const req = e.request;
  if (req.method !== 'GET') return;
  const url = new URL(req.url);

  if (url.origin === location.origin) { e.respondWith(networkFirst(req, SHELL, 3000)); return; }

  if (url.hostname === 'tiles.openfreemap.org') {
    const p = url.pathname;
    if (p.startsWith('/styles/') || p === '/planet' || p === '/natural_earth') e.respondWith(networkFirst(req, META, 4000));
    else e.respondWith(cacheFirst(req));
  }
  // everything else (routing, search, weather...) goes straight to the network
});
