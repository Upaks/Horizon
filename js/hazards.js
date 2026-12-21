/* Horizon: speed limits + hazard warnings (step 4)
   Data: OpenStreetMap via the free Overpass API, fetched in small cells and cached on the device.
   Only as good as what mappers have tagged: untagged roads show "limit unknown". */
(() => {
  'use strict';
  const H = window.Horizon, { state, map, $ } = H;
  const { toRad, distM, bearing } = H.util;
  const q = new URLSearchParams(location.search);
  const fixedLimit = q.has('limit');           // ?limit=90 overrides the map data (testing)

  const CELL = 0.025;                           // degrees, roughly 2.8 km
  const CACHE = 'hz-data', MAX_AGE = 14 * 864e5, MAX_CELLS = 30;
  const MIRRORS = [
    'https://overpass-api.de/api/interpreter',
    'https://overpass.openstreetmap.fr/api/interpreter',
    'https://maps.mail.ru/osm/tools/overpass/api/interpreter',
    'https://overpass.private.coffee/api/interpreter',
  ];
  const ROADS = '^(motorway|trunk|primary|secondary|tertiary|unclassified|residential|road)(_link)?$';

  const cells = new Map();                      // "cx,cy" -> { t, ways, points }
  const failed = new Map();                     // cell -> retry-after timestamp
  const queued = new Set(), queue = [];
  let working = false, mirror = 0;

  const cellOf = (lat, lon) => [Math.floor(lon / CELL), Math.floor(lat / CELL)];
  const keyOf = (lat, lon) => cellOf(lat, lon).join(',');
  const wait = (ms) => new Promise((r) => setTimeout(r, ms));

  /* ---------- parsing ---------- */
  function parseSpeed(v) {
    if (!v) return null;
    const m = /^(\d{1,3})\s*(mph|km\/h|kph)?$/i.exec(String(v).trim());
    if (!m) return null;
    let n = +m[1];
    if (/mph/i.test(m[2] || '')) n = Math.round(n * 1.609 / 5) * 5;
    return n >= 5 && n <= 130 ? n : null;
  }

  function parse(json) {
    const ways = [], points = [], seen = new Set();
    const add = (type, lat, lon, extra = {}) => {
      const id = `${type}:${lat.toFixed(4)}:${lon.toFixed(4)}`;
      if (seen.has(id)) return; seen.add(id);
      points.push({ type, lat: +lat.toFixed(5), lon: +lon.toFixed(5), ...extra });
    };
    for (const e of json.elements || []) {
      const t = e.tags || {};
      if (e.type === 'way') {
        const pts = (e.geometry || []).map((g) => [+g.lon.toFixed(5), +g.lat.toFixed(5)]);
        if (pts.length < 2) continue;
        if (t.junction === 'roundabout') {
          const c = pts.reduce((a, p) => [a[0] + p[0] / pts.length, a[1] + p[1] / pts.length], [0, 0]);
          add('roundabout', c[1], c[0]);
        }
        const ms = parseSpeed(t.maxspeed), msf = parseSpeed(t['maxspeed:forward']), msb = parseSpeed(t['maxspeed:backward']);
        if (t.highway && (ms || msf || msb)) {
          let x0 = 180, y0 = 90, x1 = -180, y1 = -90;
          for (const [x, y] of pts) { if (x < x0) x0 = x; if (x > x1) x1 = x; if (y < y0) y0 = y; if (y > y1) y1 = y; }
          ways.push({ ms, msf, msb, pts, bb: [x0, y0, x1, y1] });
        }
      } else if (e.type === 'node') {
        const type =
          t.enforcement === 'traffic_signals' ? 'redlight'
          : t.highway === 'speed_camera' || /^(maxspeed|average_speed)$/.test(t.enforcement || '') ? 'camera'
          : t.railway === 'level_crossing' ? 'crossing'
          : t.barrier === 'cattle_grid' ? 'grid'
          : /bump|hump|table|cushion|chicane/.test(t.traffic_calming || '') ? 'bump'
          : t.highway === 'mini_roundabout' ? 'roundabout'
          : t.amenity === 'fuel' ? 'fuel' : null;
        if (!type) continue;
        add(type, e.lat, e.lon, type === 'camera' ? { limit: parseSpeed(t.maxspeed) } : type === 'fuel' ? { name: t.name || t.brand || 'Fuel' } : {});
      }
    }
    return { ways, points };
  }

  /* ---------- fetching + cache ---------- */
  const cacheUrl = (k) => 'https://hazards.horizon.local/' + k;
  async function readCache(k) { try { const r = await (await caches.open(CACHE)).match(cacheUrl(k)); return r ? await r.json() : null; } catch { return null; } }
  async function writeCache(k, d) { try { await (await caches.open(CACHE)).put(cacheUrl(k), new Response(JSON.stringify(d))); } catch {} }

  async function fetchCell(k) {
    const [cx, cy] = k.split(',').map(Number), p = 0.0005;
    const S = (cy * CELL - p).toFixed(5), W = (cx * CELL - p).toFixed(5), N = ((cy + 1) * CELL + p).toFixed(5), E = ((cx + 1) * CELL + p).toFixed(5);
    const b = `(${S},${W},${N},${E})`;
    const body = '[out:json][timeout:30];(' +
      `way["highway"~"${ROADS}"]["maxspeed"]${b};` +
      `way["highway"~"${ROADS}"]["maxspeed:forward"]${b};` +
      `way["junction"="roundabout"]${b};` +
      `node["highway"="speed_camera"]${b};` +
      `node["enforcement"~"^(maxspeed|traffic_signals|average_speed)$"]${b};` +
      `node["railway"="level_crossing"]${b};` +
      `node["barrier"="cattle_grid"]${b};` +
      `node["traffic_calming"~"bump|hump|table|cushion|chicane"]${b};` +
      `node["highway"="mini_roundabout"]${b};` +
      `node["amenity"="fuel"]${b};` +
      ');out geom;';
    for (let a = 0; a < MIRRORS.length; a++) {
      const i = (mirror + a) % MIRRORS.length, ctl = new AbortController(), to = setTimeout(() => ctl.abort(), 30000);
      try {
        const r = await fetch(MIRRORS[i], { method: 'POST', body: 'data=' + encodeURIComponent(body), headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, signal: ctl.signal });
        if (!r.ok || !/json/.test(r.headers.get('content-type') || '')) throw new Error('bad response');
        const j = await r.json(); mirror = i; return j;
      } catch { /* try the next mirror */ } finally { clearTimeout(to); }
    }
    throw new Error('no Overpass server answered');
  }

  // returns 'net' if it hit the network, so callers can pace themselves
  async function loadCell(k) {
    if (cells.has(k)) { const c = cells.get(k); cells.delete(k); cells.set(k, c); return 'mem'; }
    let data = await readCache(k), via = 'cache';
    if (!(data && Date.now() - data.t < MAX_AGE) && navigator.onLine) {
      try { data = { t: Date.now(), ...parse(await fetchCell(k)) }; await writeCache(k, data); via = 'net'; H.stamp && H.stamp('hazards'); }
      catch { if (!data) { failed.set(k, Date.now() + 30000); return 'fail'; } }
    }
    if (!data) return 'fail';
    cells.set(k, data);
    while (cells.size > MAX_CELLS) cells.delete(cells.keys().next().value);
    dotsDirty = true;
    return via;
  }

  async function pump() {
    if (working) return; working = true;
    try { while (queue.length) { const k = queue.shift(); queued.delete(k); if ((await loadCell(k)) === 'net') await wait(1200); } }
    finally { working = false; }
  }
  function ensure(keys, urgent = false) {
    for (const k of keys) {
      if (cells.has(k) || queued.has(k) || (failed.get(k) || 0) > Date.now()) continue;
      queued.add(k); urgent ? queue.unshift(k) : queue.push(k);
    }
    pump();
  }

  /* ---------- helpers for other files (offline saving) ---------- */
  function cellsForPath(coords) {
    const set = new Set();
    let last = null;
    for (const [lon, lat] of coords) {
      if (!last || distM(last, { lat, lon }) > 1200) { set.add(keyOf(lat, lon)); last = { lat, lon }; }
    }
    const e = coords[coords.length - 1]; if (e) set.add(keyOf(e[1], e[0]));
    return set;
  }
  function cellsForArea(lat, lon, km) {
    const set = new Set(), dLat = km / 110.54, dLon = km / (111.32 * Math.cos(toRad(lat)));
    const [x0, y0] = cellOf(lat - dLat, lon - dLon), [x1, y1] = cellOf(lat + dLat, lon + dLon);
    for (let x = x0; x <= x1; x++) for (let y = y0; y <= y1; y++) set.add(x + ',' + y);
    return set;
  }
  async function prefetch(keys, onProgress) {
    const list = [...keys]; let done = 0;
    for (const k of list) {
      const via = await loadCell(k);
      if (via === 'net') await wait(1200);
      onProgress && onProgress(++done, list.length);
    }
    return list.length;
  }

  /* ---------- hazard dots on the map ---------- */
  const EMPTY = { type: 'FeatureCollection', features: [] };
  let dotsDirty = false;
  function addDots() {
    if (map.getSource('hazards')) return;
    map.addSource('hazards', { type: 'geojson', data: EMPTY });
    map.addLayer({
      id: 'hazard-dots', type: 'circle', source: 'hazards', minzoom: 13,
      paint: {
        'circle-radius': ['interpolate', ['linear'], ['zoom'], 12, 3, 17, 7],
        'circle-color': ['match', ['get', 'type'], 'camera', '#F43F5E', 'redlight', '#F43F5E', 'crossing', '#F59E0B', 'grid', '#F59E0B', 'bump', '#FBBF24', 'roundabout', '#94A3B8', 'fuel', '#2DD4BF', '#ffffff'],
        'circle-stroke-width': 1.5, 'circle-stroke-color': '#0B1220',
      },
    });
  }
  H.on('style', addDots); if (map.isStyleLoaded()) addDots();

  function nearbyCells(lat, lon) {
    const [cx, cy] = cellOf(lat, lon), out = [];
    for (let dx = -1; dx <= 1; dx++) for (let dy = -1; dy <= 1; dy++) { const c = cells.get((cx + dx) + ',' + (cy + dy)); if (c) out.push(c); }
    return out;
  }
  function refreshDots() {
    dotsDirty = false;
    const s = map.getSource('hazards'); if (!s || state.lat == null) return;
    const features = [];
    for (const c of nearbyCells(state.lat, state.lon)) for (const p of c.points) features.push({ type: 'Feature', properties: { type: p.type }, geometry: { type: 'Point', coordinates: [p.lon, p.lat] } });
    s.setData({ type: 'FeatureCollection', features });
  }

  /* ---------- speed limit from the road under you ---------- */
  const angDiff = (a, b) => { const d = Math.abs(a - b) % 360; return d > 180 ? 360 - d : d; };
  function matchLimit() {
    const { lat, lon, heading, speed, acc } = state;
    const kx = 111320 * Math.cos(toRad(lat)), ky = 110540;
    const thr = Math.max(22, Math.min(acc || 15, 40)), pad = thr / 100000;
    const moving = speed > 8;
    let best = null;
    for (const c of nearbyCells(lat, lon)) {
      for (const w of c.ways) {
        if (lon < w.bb[0] - pad || lon > w.bb[2] + pad || lat < w.bb[1] - pad || lat > w.bb[3] + pad) continue;
        let dMin = Infinity, segBrg = 0;
        for (let i = 0; i < w.pts.length - 1; i++) {
          const ax = (w.pts[i][0] - lon) * kx, ay = (w.pts[i][1] - lat) * ky, bx = (w.pts[i + 1][0] - lon) * kx, by = (w.pts[i + 1][1] - lat) * ky;
          const dx = bx - ax, dy = by - ay, l2 = dx * dx + dy * dy;
          let t = l2 ? -(ax * dx + ay * dy) / l2 : 0; t = Math.max(0, Math.min(1, t));
          const d = Math.hypot(ax + t * dx, ay + t * dy);
          if (d < dMin) { dMin = d; segBrg = (Math.atan2(dx, dy) * 180 / Math.PI + 360) % 360; }
        }
        if (dMin > thr) continue;
        const diff = angDiff(heading, segBrg), forward = diff <= 90, off = Math.min(diff, 180 - diff);
        if (moving && off > 45) continue;                          // a road crossing yours, not the one you are on
        const ms = forward ? (w.msf != null ? w.msf : w.ms) : (w.msb != null ? w.msb : w.ms);
        if (ms == null) continue;
        const score = dMin + (moving ? off * 0.25 : 0);
        if (!best || score < best.score) best = { score, ms };
      }
    }
    return best ? best.ms : null;
  }

  let pendingLim = null, pendCount = 0, lastMatch = 0;
  function updateLimit() {
    if (fixedLimit) return;
    const m = matchLimit(), now = Date.now();
    if (m != null) {
      lastMatch = now;
      if (m === state.limit) { pendingLim = null; pendCount = 0; return; }
      if (pendingLim === m) pendCount++; else { pendingLim = m; pendCount = 1; }
      if (pendCount >= (state.limit == null ? 1 : 2)) { state.limit = m; pendingLim = null; pendCount = 0; H.render(); }
    } else if (state.limit != null && now - lastMatch > 6000) { state.limit = null; H.render(); }
  }

  /* ---------- hazard warnings ---------- */
  const INFO = {
    camera:    { txt: 'Speed camera',    say: 'Speed camera ahead' },
    redlight:  { txt: 'Red light camera', say: 'Red light camera ahead' },
    crossing:  { txt: 'Railway crossing', say: 'Railway crossing ahead' },
    grid:      { txt: 'Cattle grid',     say: 'Cattle grid ahead' },
    bump:      { txt: 'Speed bump',      say: 'Speed bump ahead' },
    roundabout:{ txt: 'Roundabout',      say: 'Roundabout ahead' },
  };
  const announced = new Map();                    // id -> time
  const lastSpoken = {};                          // type -> { time, p }
  const banner = $('#hazard');
  const fmt = (d) => d < 1000 ? Math.max(10, Math.round(d / 10) * 10) + ' m' : (d / 1000).toFixed(1) + ' km';

  function checkHazards() {
    const { lat, lon, heading, speed } = state;
    if (speed < 15) { banner.classList.remove('show'); return; }
    const mps = speed / 3.6, range = Math.min(700, Math.max(150, mps * 12));
    let best = null;
    for (const c of nearbyCells(lat, lon)) {
      for (const p of c.points) {
        const info = INFO[p.type]; if (!info) continue;
        const d = distM({ lat, lon }, p);
        if (d > range || d < 12) continue;
        const ang = angDiff(heading, bearing({ lat, lon }, p));
        if (ang > 30 || d * Math.sin(toRad(ang)) > 30) continue;   // not on your line of travel
        if (!best || d < best.d) best = { p, d, info };
      }
    }
    if (!best) { banner.classList.remove('show'); return; }
    const id = `${best.p.type}:${best.p.lat}:${best.p.lon}`, now = Date.now();
    if (!announced.has(id) || now - announced.get(id) > 10 * 60000) {
      announced.set(id, now);
      // bumps, roundabouts and the like come in clusters: speak once per cluster (the banner still shows each one)
      const prev = lastSpoken[best.p.type];
      if (!(prev && now - prev.time < 40000 && distM(prev.p, best.p) < 600)) {
        lastSpoken[best.p.type] = { time: now, p: best.p };
        H.beep(740, 110); setTimeout(() => H.beep(980, 130), 150);
        H.say(best.info.say + (best.p.limit ? `. Limit ${best.p.limit}.` : '.'), { interrupt: false });
      }
    }
    $('#hazText').textContent = best.info.txt + (best.p.limit ? ` · ${best.p.limit}` : '');
    $('#hazDist').textContent = fmt(best.d);
    banner.classList.add('show');
  }

  /* ---------- keep the right cells loaded ---------- */
  let lastEnsure = 0;
  function ensureAround() {
    const now = Date.now(); if (now - lastEnsure < 2000) return; lastEnsure = now;
    const { lat, lon, heading, speed } = state;
    ensure([keyOf(lat, lon)], true);
    if (speed > 5) {
      for (const m of [1500, 3500]) {
        const a = toRad(heading);
        ensure([keyOf(lat + Math.cos(a) * m / 110540, lon + Math.sin(a) * m / (111320 * Math.cos(toRad(lat))))]);
      }
    }
    if (H.nav && H.nav.active) {
      const pts = H.nav.ahead(8000); ensure(pts.map((c) => keyOf(c[1], c[0])));
    }
  }

  H.on('fix', () => {
    if (state.lat == null) return;
    ensureAround();
    updateLimit();
    checkHazards();
    if (dotsDirty) refreshDots();
  });
  setInterval(() => { if (state.lat != null) refreshDots(); }, 15000);

  H.hazards = {
    ensure, prefetch, cellsForPath, cellsForArea, parse,
    nearestFuel() {
      let best = null;
      for (const c of nearbyCells(state.lat, state.lon)) for (const p of c.points) if (p.type === 'fuel') { const d = distM(state, p); if (!best || d < best.d) best = { ...p, d }; }
      return best;
    },
    stats: () => ({ cells: cells.size, ways: [...cells.values()].reduce((n, c) => n + c.ways.length, 0), points: [...cells.values()].reduce((n, c) => n + c.points.length, 0) }),
  };
})();
