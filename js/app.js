/* Horizon: core ride screen (step 1)
   - GPS speed / heading, heading-up tilted map, speed-aware zoom
   - Themes (auto day/night by sun position)
   - Overspeed visuals (needs a known limit; limits come in step 4)
   Dev mode: add ?sim=1 to simulate a ride. Optional: &speed=72 &limit=90 &theme=paper &autostart=1 */
(() => {
  'use strict';
  const $ = (s) => document.querySelector(s);
  const q = new URLSearchParams(location.search);
  const store = {
    get: (k, d) => { try { const v = localStorage.getItem('horizon.' + k); return v === null ? d : JSON.parse(v); } catch { return d; } },
    set: (k, v) => { try { localStorage.setItem('horizon.' + k, JSON.stringify(v)); } catch {} },
  };

  const state = {
    lat: null, lon: null, speed: 0, heading: 0, acc: null,
    limit: q.get('limit') ? Number(q.get('limit')) : null, // km/h, null = unknown
    lastFix: 0, prev: null, zoom: 16.5,
    themePref: q.get('theme') || store.get('theme', 'auto'),
    muted: store.get('muted', false),
    sim: q.has('sim'), follow: true, alert: 'none',
    trip: store.get('trip', 0), maxSpeed: store.get('maxSpeed', 0), // km and km/h, kept between visits
  };

  // tiny shared API so other files (voice.js, nav.js, later steps) can plug in
  const handlers = {};
  const H = window.Horizon = {
    state, $, store,
    on: (e, f) => (handlers[e] = handlers[e] || []).push(f),
    emit: (e, d) => (handlers[e] || []).forEach((f) => { try { f(d); } catch (err) { console.error(err); } }),
    log: () => {},
    styleUrl: 'https://tiles.openfreemap.org/styles/positron',
  };

  /* ---------- themes: CSS class + map palette ---------- */
  const PALETTE = {
    midnight: { bg: '#0B1220', land: '#101a2e', park: '#112338', water: '#0a1f33', build: '#16223a', road: '#22304f', major: '#2f4470', casing: '#0d1627', label: '#7f93b5', halo: '#0B1220', route: '#2DD4BF' },
    dusk:     { bg: '#1C1713', land: '#241d17', park: '#2a2118', water: '#1a1a1c', build: '#2d241c', road: '#42362a', major: '#5e4a33', casing: '#1a1511', label: '#b09a7c', halo: '#1C1713', route: '#F5B544' },
    paper:    { bg: '#ebe6da', land: '#ebe6da', park: '#dfe5d0', water: '#c9dbe3', build: '#ddd6c6', road: '#fffdf7', major: '#ffffff', casing: '#d8d1c0', label: '#6b756f', halo: '#f4f1ea', route: '#2F6F4F' },
  };
  const THEME_COLOR = { midnight: '#0B1220', dusk: '#1C1713', paper: '#F4F1EA' };
  let activeTheme = 'midnight';
  H.palette = () => PALETTE[activeTheme];
  H.isNight = () => isNight(new Date(), state.lat, state.lon);

  function isNight(date, lat, lon) {
    if (lat == null) { const h = date.getHours(); return h < 6 || h >= 19; }
    const rad = Math.PI / 180, d = date.valueOf() / 86400000 - 10957.5;
    const M = rad * (357.5291 + 0.98560028 * d);
    const C = rad * (1.9148 * Math.sin(M) + 0.02 * Math.sin(2 * M) + 0.0003 * Math.sin(3 * M));
    const L = M + C + rad * 102.9372 + Math.PI, eps = rad * 23.4397;
    const dec = Math.asin(Math.sin(L) * Math.sin(eps));
    const ra = Math.atan2(Math.sin(L) * Math.cos(eps), Math.cos(L));
    const H = rad * (280.16 + 360.9856235 * d) + rad * lon - ra;
    const phi = rad * lat;
    const alt = Math.asin(Math.sin(phi) * Math.sin(dec) + Math.cos(phi) * Math.cos(dec) * Math.cos(H));
    return alt / rad < -1;
  }

  function resolveTheme() {
    if (state.themePref !== 'auto') return state.themePref;
    return isNight(new Date(), state.lat, state.lon) ? 'midnight' : 'paper';
  }

  function applyTheme() {
    const t = resolveTheme();
    if (t !== activeTheme || !document.body.className.includes('theme-' + t)) {
      activeTheme = t;
      document.body.className = 'theme-' + t;
      document.querySelector('meta[name=theme-color]').content = THEME_COLOR[t];
      recolorMap();
    }
    document.querySelectorAll('#themeSeg button').forEach((b) => b.classList.toggle('on', b.dataset.t === state.themePref));
  }

  /* ---------- map ---------- */
  // simulation start: ?sim=1&at=lat,lon  (defaults to Imus, Cavite, Philippines)
  const simAt = (() => {
    const m = /^\s*(-?\d+(?:\.\d+)?)\s*,\s*(-?\d+(?:\.\d+)?)\s*$/.exec(q.get('at') || '');
    return m && Math.abs(+m[1]) <= 90 && Math.abs(+m[2]) <= 180 ? { lat: +m[1], lon: +m[2] } : { lat: 14.4297, lon: 120.9367 };
  })();
  const startCenter = state.sim ? [simAt.lon, simAt.lat] : [134, -25];
  const map = new maplibregl.Map({
    container: 'map',
    style: H.styleUrl,
    center: startCenter, zoom: state.sim ? 16 : 3.2, pitch: state.sim ? 55 : 0,
    attributionControl: { compact: true },
    fadeDuration: 0, maxPitch: 70,
  });
  H.map = map;
  if (q.has('debug')) {
    const box = document.createElement('pre');
    box.id = 'dbg'; box.style.cssText = 'position:absolute;z-index:99;left:8px;top:60px;max-width:70vw;font:12px monospace;color:#f66;white-space:pre-wrap';
    document.body.appendChild(box);
    const log = (m) => { box.textContent += m + '\n'; };
    H.log = log;
    window.__map = map;
    setInterval(() => { box.dataset.s = JSON.stringify({ c: map.getCenter(), z: map.getZoom(), p: map.getPitch(), b: map.getBearing(), pad: map.getPadding(), loaded: map.loaded(), tiles: map.areTilesLoaded() }); }, 1000);
    map.on('error', (e) => log('map error: ' + (e.error && e.error.message || e.message || e)));
    map.on('load', () => log('map load ok'));
    map.on('data', (e) => { if (e.dataType === 'source' && e.isSourceLoaded) log('source loaded: ' + e.sourceId); });
  }
  let mapReady = false;
  // recolor as soon as the style is parsed, before tiles draw, so the default light map never flashes
  map.on('style.load', () => {
    mapReady = true; H.emit('style'); recolorMap();
    // keep the credit as the small (i) button so it never sits under the music strip; full credits are also in the menu
    const fold = () => { const at = document.querySelector('.maplibregl-ctrl-attrib'); if (at) at.classList.remove('maplibregl-compact-show'); };
    fold(); map.once('idle', fold); setTimeout(fold, 2500);
  });

  function recolorMap() { recolorBase(); H.emit('recolor'); }
  H.recolorBase = recolorBase;
  // m = which map to recolor (the ride-screen map by default; the ride recap passes its own)
  function recolorBase(m = map) {
    if (m === map && !mapReady) return;
    const P = PALETTE[activeTheme];
    const set = (id, prop, val) => { try { m.setPaintProperty(id, prop, val); } catch {} };
    for (const l of m.getStyle().layers) {
      const id = l.id.toLowerCase();
      if (id.startsWith('route-')) continue; // our own navigation layers
      if (l.type === 'background') set(l.id, 'background-color', P.land);
      else if (l.type === 'fill') {
        let c = P.land;
        if (/water/.test(id)) c = P.water;
        else if (/park|wood|grass|forest|green|landcover|nature|cemetery|pitch/.test(id)) c = P.park;
        else if (/building/.test(id)) c = P.build;
        set(l.id, 'fill-color', c); set(l.id, 'fill-opacity', 1); set(l.id, 'fill-outline-color', c);
      } else if (l.type === 'fill-extrusion') set(l.id, 'fill-extrusion-color', P.build);
      else if (l.type === 'line') {
        if (/water/.test(id)) set(l.id, 'line-color', P.water);
        else if (/casing/.test(id)) set(l.id, 'line-color', P.casing);
        else if (/motorway|trunk|primary|highway/.test(id)) set(l.id, 'line-color', P.major);
        else if (/boundary|admin/.test(id)) set(l.id, 'line-color', P.casing);
        else set(l.id, 'line-color', P.road);
      } else if (l.type === 'symbol') {
        set(l.id, 'text-color', P.label); set(l.id, 'text-halo-color', P.halo); set(l.id, 'text-halo-width', 1.4);
      }
    }
  }

  // position arrow (always points up: the map rotates to heading-up)
  const arrowEl = document.createElement('div');
  arrowEl.innerHTML = '<svg viewBox="-30 -30 60 60" width="60" height="60"><circle r="26" fill="var(--accent)" opacity=".18"/><path d="M0 -20 L14 14 L0 6 L-14 14 Z" fill="var(--accent)" stroke="var(--bg)" stroke-width="3" stroke-linejoin="round"/></svg>';
  const marker = new maplibregl.Marker({ element: arrowEl, pitchAlignment: 'viewport', rotationAlignment: 'viewport' }).setLngLat(startCenter).addTo(map);

  // speed-aware zoom: close in when slow, pull out when fast
  const zoomFor = (kmh) => Math.max(13.6, 17 - (Math.min(kmh, 130) / 130) * 3.4);
  let first = true;

  function moveCamera() {
    if (state.lat == null) return;
    marker.setLngLat([state.lon, state.lat]);
    if (!state.follow) return; // free look: the rider is dragging the map around
    const targetZoom = zoomFor(state.speed);
    state.zoom += (targetZoom - state.zoom) * 0.25; // smooth so it never jumps
    const opts = {
      center: [state.lon, state.lat], bearing: state.heading, zoom: state.zoom, pitch: 55,
      // landscape: you ride in the lower part of the screen; upright phone: keep the arrow above the big speed number
      padding: { top: Math.round(innerHeight * (innerHeight > innerWidth * 1.1 ? 0.08 : 0.32)), bottom: 0, left: 0, right: 0 },
    };
    if (first) { map.jumpTo(opts); first = false; }
    else map.easeTo({ ...opts, duration: 900, easing: (t) => t, essential: true });
  }

  // dragging / pinching the map = free look; the Recenter pill brings follow-mode back
  ['dragstart', 'rotatestart', 'pitchstart', 'zoomstart'].forEach((ev) => map.on(ev, (e) => {
    if (e.originalEvent && state.follow) { state.follow = false; H.emit('follow'); }
  }));
  H.recenter = () => { state.follow = true; H.emit('follow'); moveCamera(); };
  // while navigating, the map comes back to following you by itself 5 s after your last touch
  // (not when browsing with no route, and not while a route preview is open: both want the map to stay where you put it)
  const AUTO_RETURN_MS = 5000;
  let returnTimer = null;
  const armReturn = () => {
    clearTimeout(returnTimer);
    returnTimer = setTimeout(() => {
      if (!state.follow && H.nav && H.nav.active && !H.nav.previewing) H.recenter();
    }, AUTO_RETURN_MS);
  };
  ['movestart', 'move', 'moveend'].forEach((ev) => map.on(ev, (e) => { if (e.originalEvent && !state.follow) armReturn(); }));
  H.on('follow', () => { if (!state.follow) armReturn(); else clearTimeout(returnTimer); });
  // two looks for the same action: a labelled pill on wide screens, a round icon button beside the controls on small ones
  H.on('follow', () => { $('#recenter').classList.toggle('hidden', state.follow); $('#recenterBtn').classList.toggle('hidden', state.follow); });
  $('#recenter').onclick = () => H.recenter();
  $('#recenterBtn').onclick = () => H.recenter();

  /* ---------- fixes (GPS or simulation) ---------- */
  const toRad = (d) => d * Math.PI / 180;
  function distM(a, b) {
    const R = 6371000, dLat = toRad(b.lat - a.lat), dLon = toRad(b.lon - a.lon);
    const h = Math.sin(dLat / 2) ** 2 + Math.cos(toRad(a.lat)) * Math.cos(toRad(b.lat)) * Math.sin(dLon / 2) ** 2;
    return 2 * R * Math.asin(Math.sqrt(h));
  }
  function bearing(a, b) {
    const y = Math.sin(toRad(b.lon - a.lon)) * Math.cos(toRad(b.lat));
    const x = Math.cos(toRad(a.lat)) * Math.sin(toRad(b.lat)) - Math.sin(toRad(a.lat)) * Math.cos(toRad(b.lat)) * Math.cos(toRad(b.lon - a.lon));
    return (Math.atan2(y, x) * 180 / Math.PI + 360) % 360;
  }

  H.util = { toRad, distM, bearing };
  H.render = render;

  function onFix(f) {
    const now = Date.now();
    const cur = { lat: f.lat, lon: f.lon, t: now };
    const acc = f.acc != null && !isNaN(f.acc) ? f.acc : 20;
    let kmh;
    if (f.speed != null && !isNaN(f.speed)) {
      kmh = f.speed * 3.6;                      // real GPS doppler speed: trust it
      if (kmh < 4) kmh = 0;                     // tiny readings are noise
    } else {
      // No speed reported (laptops, weak fixes): work it out from movement, but
      // ignore any movement smaller than the position error, since that is just jitter.
      const noise = Math.max(2 * acc, 10);
      if (!state.anchor) state.anchor = cur;
      if (distM(state.anchor, cur) <= noise) kmh = 0;
      else {
        const dt = state.lastCur ? (now - state.lastCur.t) / 1000 : 0;
        kmh = dt > 0.3 && dt < 10 ? (distM(state.lastCur, cur) / dt) * 3.6 : 0;
        state.anchor = cur;
      }
    }
    const prevCur = state.lastCur;
    state.lastCur = cur;
    state.speed = state.lastFix ? state.speed + (kmh - state.speed) * 0.6 : kmh;
    if (state.speed < 3) state.speed = 0;
    if (state.speed >= 5 && prevCur) { const d = distM(prevCur, cur); if (d < 250) state.trip += d / 1000; } // trip meter
    if (state.speed > state.maxSpeed) state.maxSpeed = state.speed;

    if (f.heading != null && !isNaN(f.heading) && kmh > 3) state.heading = f.heading;
    else if (state.prev && kmh > 3 && distM(state.prev, cur) > 4) state.heading = bearing(state.prev, cur);

    if (!state.prev || distM(state.prev, cur) > 4) state.prev = cur;
    state.lat = f.lat; state.lon = f.lon; state.acc = f.acc; state.lastFix = now;
    render(); moveCamera(); H.emit('fix');
  }

  /* ---------- UI ---------- */
  const CARD = ['N', 'NE', 'E', 'SE', 'S', 'SW', 'W', 'NW'];
  function render() {
    const v = Math.round(state.speed);
    $('#spd').textContent = v;
    $('#cardinal').textContent = CARD[Math.round(state.heading / 45) % 8];
    $('#needle').style.transform = `rotate(${state.heading}deg)`;

    const lim = state.limit;
    $('#limit').classList.toggle('unknown', lim == null);
    $('#limitText').textContent = lim == null ? '–' : lim;
    $('#barfill').style.width = Math.min(100, (v / (lim || 130)) * 100) + '%';

    let alert = 'none';
    if (lim != null) { const over = v - lim; alert = over >= 15 ? 'danger' : over > 3 ? 'warn' : 'none'; }
    document.body.dataset.alert = alert;
    if (alert !== state.alert) { state.alert = alert; H.emit('alert', { level: alert, limit: lim, speed: v }); }
    $('#ease').textContent = alert === 'none' ? '' : `Ease off · limit ${lim}`;
  }

  function tickStatus() {
    const d = new Date();
    $('#clock').textContent = d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', hour12: false });
    const age = (Date.now() - state.lastFix) / 1000;
    const dot = $('#gpsDot'); let cls = 'dot', txt = 'GPS';
    if (!state.lastFix) { cls += ''; txt = 'No fix'; }
    else if (age > 10) { cls += ' bad'; txt = 'Lost'; }
    else if (state.acc != null && state.acc > 30) { cls += ' warn'; txt = '±' + Math.round(state.acc) + ' m'; }
    else { cls += ' ok'; txt = state.acc != null ? '±' + Math.round(state.acc) + ' m' : 'GPS'; }
    dot.className = cls; $('#gpsText').textContent = txt;
  }
  setInterval(tickStatus, 1000);
  setInterval(() => { store.set('trip', +state.trip.toFixed(2)); store.set('maxSpeed', Math.round(state.maxSpeed)); }, 20000);
  setInterval(applyTheme, 60000);

  /* ---------- controls ---------- */
  function setMuted(m) {
    state.muted = m; store.set('muted', m);
    $('#slash').style.display = m ? '' : 'none';
    $('#waves').style.display = m ? 'none' : '';
    H.emit('mute', m);
  }
  $('#muteBtn').onclick = () => setMuted(!state.muted);
  $('#menuBtn').onclick = () => $('#sheet').classList.toggle('hidden');
  $('#closeSheet').onclick = () => $('#sheet').classList.add('hidden');
  // tap anywhere outside the menu (the map, for example) to close it; Esc works too
  document.addEventListener('pointerdown', (e) => {
    if (!$('#sheet').classList.contains('hidden') && !e.target.closest('#sheet, #menuBtn')) $('#sheet').classList.add('hidden');
  });
  document.addEventListener('keydown', (e) => { if (e.key === 'Escape') $('#sheet').classList.add('hidden'); });
  // menu sections fold open and closed, one at a time, and the last one you used stays open
  const groups = [...document.querySelectorAll('#sheet .grp')];
  const lastGroup = store.get('menuGroup', '');
  groups.forEach((g) => {
    g.open = g.dataset.g === lastGroup;
    g.addEventListener('toggle', () => {
      if (g.open) { groups.forEach((o) => { if (o !== g) o.open = false; }); store.set('menuGroup', g.dataset.g); }
      else if (!groups.some((o) => o.open)) store.set('menuGroup', '');
    });
  });
  $('#themeSeg').onclick = (e) => {
    const t = e.target.dataset && e.target.dataset.t; if (!t) return;
    state.themePref = t; store.set('theme', t); applyTheme();
  };
  setMuted(state.muted);

  /* ---------- screen wake lock ---------- */
  let wake = null;
  async function keepAwake() {
    try { if ('wakeLock' in navigator && document.visibilityState === 'visible') wake = await navigator.wakeLock.request('screen'); } catch {}
  }
  document.addEventListener('visibilitychange', () => { if (started) keepAwake(); });

  /* ---------- start ---------- */
  let started = false;
  function start() {
    if (started) return; started = true;
    $('#start').classList.add('hidden');
    H.emit('start'); // unlocks audio and speech (browsers need a tap first)
    keepAwake();
    if (state.sim) runSim();
    else if ('geolocation' in navigator) {
      navigator.geolocation.watchPosition(
        (p) => onFix({ lat: p.coords.latitude, lon: p.coords.longitude, speed: p.coords.speed, heading: p.coords.heading, acc: p.coords.accuracy }),
        (e) => { $('#gpsText').textContent = e.code === 1 ? 'Location blocked' : 'No GPS'; $('#gpsDot').className = 'dot bad'; },
        { enableHighAccuracy: true, maximumAge: 1000, timeout: 15000 });
    } else { $('#gpsText').textContent = 'No GPS support'; }
    applyTheme();
  }
  $('#startBtn').onclick = start;

  /* ---------- dev simulation ---------- */
  function runSim() {
    let lat = simAt.lat, lon = simAt.lon, hdg = 40, t = 0;
    const fixed = q.get('speed') != null ? Number(q.get('speed')) : null;
    const step = () => {
      t++;
      const kmh = fixed != null ? fixed : Math.max(0, 55 + 55 * Math.sin(t / 12));
      const mps = kmh / 3.6;
      const onRoute = H.simNav && H.simNav.step(mps); // while navigating, the sim rides the route
      if (onRoute) { lat = onRoute.lat; lon = onRoute.lon; hdg = onRoute.heading; }
      else {
        hdg = (hdg + 1.5) % 360;
        lat += (mps * Math.cos(toRad(hdg))) / 111320; lon += (mps * Math.sin(toRad(hdg))) / (111320 * Math.cos(toRad(lat)));
      }
      onFix({ lat, lon, speed: mps, heading: hdg, acc: 5 });
    };
    step(); setInterval(step, 1000);
  }

  state.themePref = ['auto', 'midnight', 'paper', 'dusk'].includes(state.themePref) ? state.themePref : 'auto';
  applyTheme(); tickStatus(); render();
  if (q.has('autostart')) addEventListener('load', start); // after every script has registered its handlers
})();
