/* Horizon: offline support (step 3)
   - registers the service worker (app + map caching)
   - "Save this area" and "Save route" (downloads map tiles along the route)
   - offline badge, data-freshness helpers, install button */
(() => {
  'use strict';
  const H = window.Horizon, { state, map, $ } = H;
  const { distM } = H.util;
  const SAVED = 'hz-saved', META = 'hz-meta', RUNTIME = 'hz-runtime';
  const MAX_TILES = 5000;
  const off = H.offline = {};

  /* ---------- service worker, persistent storage ---------- */
  const secure = location.protocol === 'https:' || ['localhost', '127.0.0.1'].includes(location.hostname);
  if ('serviceWorker' in navigator && secure) navigator.serviceWorker.register('sw.js').catch((e) => H.log('sw: ' + e.message));
  H.on('start', () => { try { navigator.storage && navigator.storage.persist && navigator.storage.persist(); } catch {} });

  /* ---------- online / offline badge ---------- */
  function netState() { state.offline = !navigator.onLine; $('#offChip').classList.toggle('hidden', !state.offline); H.emit('net', state.offline); }
  addEventListener('online', netState); addEventListener('offline', netState); netState();

  /* ---------- data freshness (used by weather, radar... later) ---------- */
  H.stamp = (key) => H.store.set('stamp.' + key, Date.now());
  H.updatedLabel = (key) => {
    const t = H.store.get('stamp.' + key, 0);
    return t ? 'updated ' + new Date(t).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', hour12: false }) : 'no data yet';
  };

  /* ---------- tile maths ---------- */
  const clampLat = (l) => Math.max(-85.05, Math.min(85.05, l));
  const tx = (lon, z) => Math.floor(((lon + 180) / 360) * 2 ** z);
  const ty = (lat, z) => { const r = clampLat(lat) * Math.PI / 180; return Math.floor((1 - Math.log(Math.tan(r) + 1 / Math.cos(r)) / Math.PI) / 2 * 2 ** z); };
  const tileMeters = (lat, z) => 40075016 * Math.cos(clampLat(lat) * Math.PI / 180) / 2 ** z;
  // zoom levels worth having while riding (the vector data tops out at 14) and how wide a margin around the line
  const PLAN = [{ z: 6, b: 1 }, { z: 7, b: 1 }, { z: 8, b: 1 }, { z: 9, b: 1 }, { z: 10, b: 1 }, { z: 11, b: 1 }, { z: 12, b: 1 }, { z: 13, b: 1 }, { z: 14, b: 2 }];

  function pathTiles(coords, plan) {
    const set = new Set();
    for (const { z, b } of plan) {
      const max = 2 ** z - 1, add = (lon, lat) => {
        const cx = tx(lon, z), cy = ty(lat, z);
        for (let dx = -b; dx <= b; dx++) for (let dy = -b; dy <= b; dy++) {
          const x = cx + dx, y = cy + dy;
          if (x >= 0 && x <= max && y >= 0 && y <= max) set.add(z + '/' + x + '/' + y);
        }
      };
      add(coords[0][0], coords[0][1]);
      for (let i = 1; i < coords.length; i++) {
        const a = { lat: coords[i - 1][1], lon: coords[i - 1][0] }, c = { lat: coords[i][1], lon: coords[i][0] };
        const steps = Math.max(1, Math.ceil(distM(a, c) / (tileMeters(a.lat, z) / 2)));
        for (let k = 1; k <= steps; k++) add(a.lon + (c.lon - a.lon) * k / steps, a.lat + (c.lat - a.lat) * k / steps);
      }
    }
    return set;
  }
  function areaTiles(lat, lon, radiusM, plan) {
    const set = new Set(), dLat = radiusM / 110540, dLon = radiusM / (111320 * Math.cos(clampLat(lat) * Math.PI / 180));
    for (const { z } of plan) {
      const max = 2 ** z - 1;
      const x0 = Math.max(0, tx(lon - dLon, z)), x1 = Math.min(max, tx(lon + dLon, z));
      const y0 = Math.max(0, ty(lat + dLat, z)), y1 = Math.min(max, ty(lat - dLat, z));
      for (let x = x0; x <= x1; x++) for (let y = y0; y <= y1; y++) set.add(z + '/' + x + '/' + y);
    }
    return set;
  }

  /* ---------- downloading ---------- */
  async function putUrl(url, cacheName = SAVED) {
    const c = await caches.open(cacheName);
    if (await c.match(url, { ignoreVary: true })) return;
    const r = await fetch(url);
    if (r.status === 404 || r.status === 204) return; // empty tile (open sea etc.)
    if (!r.ok) throw new Error('HTTP ' + r.status);
    await c.put(url, r);
  }

  // style, TileJSON, sprites and the common font ranges, so labels work offline too
  async function basics() {
    const st = map.getStyle();
    await putUrl(H.styleUrl, META);
    const tj = st.sources.openmaptiles && st.sources.openmaptiles.url;
    let template = null;
    if (tj) { await putUrl(tj, META); template = (await (await fetch(tj)).json()).tiles[0]; }
    const extra = [];
    if (typeof st.sprite === 'string') for (const s of ['.json', '.png', '@2x.json', '@2x.png']) extra.push(st.sprite + s);
    if (st.glyphs) {
      const fonts = new Set(JSON.stringify(st.layers).match(/Noto Sans[A-Za-z ]*/g) || ['Noto Sans Regular']);
      for (const f of fonts) for (const r of ['0-255', '256-511', '8192-8447']) extra.push(st.glyphs.replace('{fontstack}', encodeURIComponent(f)).replace('{range}', r));
    }
    for (const u of extra) { try { await putUrl(u); } catch {} }
    return template;
  }

  // tell the service worker to keep tiles in the permanent cache while we download
  const tellSW = (on) => { try { const c = navigator.serviceWorker && navigator.serviceWorker.controller; if (c) c.postMessage({ type: 'saving', on }); } catch {} };

  let busy = false;
  const bar = $('#dlBar'), fill = $('#dlFill');
  async function download(tileSet, label, hazardKeys) {
    if (busy) return H.toast('A download is already running');
    if (state.offline) return H.toast('You need a connection to save maps');
    if (tileSet.size > MAX_TILES) return H.toast(`That is ${tileSet.size} tiles, too many for one save (limit ${MAX_TILES}).`, 6000);
    busy = true; tellSW(true); bar.classList.remove('hidden'); fill.style.width = '0%';
    H.toast(`Saving ${label}: ${tileSet.size} tiles…`, 4000);
    try {
      const template = await basics();
      if (!template) throw new Error('no tile template');
      const queue = [...tileSet], total = queue.length; let done = 0, fail = 0;
      const worker = async () => {
        while (queue.length) {
          const t = queue.pop(), [z, x, y] = t.split('/');
          try { await putUrl(template.replace('{z}', z).replace('{x}', x).replace('{y}', y)); } catch { fail++; }
          done++; if (done % 8 === 0 || done === total) { fill.style.width = (done / total * 100) + '%'; $('#offInfo').textContent = `Saving… ${done} / ${total}`; }
        }
      };
      await Promise.all(Array.from({ length: 6 }, worker));
      if (hazardKeys && hazardKeys.size && H.hazards) { // speed limits + hazards, paced politely for the free Overpass servers
        fill.style.width = '0%';
        await H.hazards.prefetch(hazardKeys, (d, t) => { fill.style.width = (d / t * 100) + '%'; $('#offInfo').textContent = `Saving speed limits and hazards… ${d} / ${t}`; });
      }
      H.toast(fail ? `Saved ${label} (${fail} tiles failed, try again later)` : `Saved ${label} for offline use`, 5000);
      H.say && H.say('Map saved for offline use.');
    } catch (e) { H.toast('Could not save the map. Check your signal.', 5000); }
    finally { busy = false; tellSW(false); setTimeout(() => bar.classList.add('hidden'), 1500); refreshInfo(); }
  }

  /* ---------- actions ---------- */
  function routeCoords() { return H.nav && H.nav.current && H.nav.current(); }
  off.saveRoute = () => {
    const c = routeCoords();
    if (!c || c.length < 2) return H.toast('Plan a route first, then save it');
    let set = pathTiles(c, PLAN);
    if (set.size > MAX_TILES) set = pathTiles(c, PLAN.map((p) => ({ ...p, b: 1 }))); // narrower margin for very long routes
    return download(set, 'route', H.hazards && H.hazards.cellsForPath(c));
  };
  off.saveArea = (radiusKm = 15) => {
    const lat = state.lat != null ? state.lat : map.getCenter().lat, lon = state.lat != null ? state.lon : map.getCenter().lng;
    // map tiles for the full radius, but limits/hazards only for the nearest 8 km (that data is much heavier)
    return download(areaTiles(lat, lon, radiusKm * 1000, PLAN), `${radiusKm} km area`, H.hazards && H.hazards.cellsForArea(lat, lon, Math.min(radiusKm, 8)));
  };
  off.clear = async () => {
    for (const n of [SAVED, RUNTIME, META, 'hz-data']) await caches.delete(n);
    H.toast('Saved maps cleared'); refreshInfo();
  };
  off.tileCount = (coords) => pathTiles(coords, PLAN).size; // for testing

  async function refreshInfo() {
    if (busy) return;
    let n = 0, est = '';
    try { n = (await (await caches.open(SAVED)).keys()).length; } catch {}
    try { const e = await navigator.storage.estimate(); est = ` · ${(e.usage / 1048576).toFixed(0)} MB used`; } catch {}
    $('#offInfo').textContent = n ? `${n} map tiles saved${est}. Maps you ride are also kept automatically.` : 'No areas saved yet. Maps you ride are kept automatically.';
  }

  $('#saveView').onclick = () => off.saveArea(15);
  $('#saveRoute').onclick = off.saveRoute;
  $('#saveOfflineBtn').onclick = off.saveRoute;
  $('#clearMaps').onclick = () => { if (confirm('Delete all saved and cached maps from this device?')) off.clear(); };
  $('#menuBtn').addEventListener('click', refreshInfo);
  refreshInfo();

  /* ---------- install button (Android / desktop Chrome) ---------- */
  let deferred = null;
  addEventListener('beforeinstallprompt', (e) => { e.preventDefault(); deferred = e; $('#installBtn').classList.remove('hidden'); });
  $('#installBtn').onclick = async () => { if (!deferred) return; deferred.prompt(); await deferred.userChoice; deferred = null; $('#installBtn').classList.add('hidden'); };
  addEventListener('appinstalled', () => $('#installBtn').classList.add('hidden'));
})();
