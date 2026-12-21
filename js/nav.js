/* Horizon: navigation (step 2)
   Photon = address search, OSRM = routing. Both are free and need no key.
   Turn-by-turn, off-route rerouting and spoken directions. */
(() => {
  'use strict';
  const H = window.Horizon, { state, map, $ } = H;
  const { toRad, distM, bearing } = H.util;
  const OSRM = 'https://router.project-osrm.org/route/v1/driving/';
  const PHOTON = 'https://photon.komoot.io/api/';
  const EMPTY = { type: 'FeatureCollection', features: [] };

  const nav = H.nav = { active: false, dest: null, route: null };
  Object.defineProperty(nav, 'previewing', { get: () => !!pending }); // a route preview is open
  let coords = [], cum = [], steps = [], stepStart = [], scale = 1;
  let idx = 0, along = 0, offCount = 0, lastReroute = 0, rerouting = false, simAlong = 0;
  let said = new Set(), pending = null, destMarker = null, toastTimer = null;

  /* ---------- small helpers ---------- */
  const cap = (s) => s.charAt(0).toUpperCase() + s.slice(1);
  const low = (s) => s.charAt(0).toLowerCase() + s.slice(1);
  const COMPASS = ['north', 'north-east', 'east', 'south-east', 'south', 'south-west', 'west', 'north-west'];
  const ORD = ['first', 'second', 'third', 'fourth', 'fifth', 'sixth', 'seventh', 'eighth', 'ninth', 'tenth'];
  const fmtDist = (d) => d < 1000 ? Math.max(5, d < 100 ? Math.round(d / 5) * 5 : Math.round(d / 10) * 10) + ' m' : (d / 1000).toFixed(d < 10000 ? 1 : 0) + ' km';
  const spoken = (d) => {
    if (d < 1000) return Math.max(50, Math.round(d / 50) * 50) + ' metres';
    const k = (d / 1000).toFixed(1).replace(/\.0$/, '');
    return k + (k === '1' ? ' kilometre' : ' kilometres');
  };
  const fmtDur = (s) => { const m = Math.max(1, Math.round(s / 60)); return m < 60 ? m + ' min' : Math.floor(m / 60) + ' h ' + (m % 60) + ' min'; };
  const clock = (ms) => new Date(ms).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', hour12: false });

  function toast(msg, ms = 3500) {
    const t = $('#toast'); t.textContent = msg; t.classList.remove('hidden');
    clearTimeout(toastTimer); toastTimer = setTimeout(() => t.classList.add('hidden'), ms);
  }

  /* ---------- route layers on the map ---------- */
  function addLayers() {
    if (map.getSource('route')) return;
    map.addSource('route', { type: 'geojson', data: EMPTY });
    const before = (map.getStyle().layers.find((l) => l.type === 'symbol') || {}).id;
    const width = (a, b) => ['interpolate', ['linear'], ['zoom'], 10, a, 17, b];
    map.addLayer({ id: 'route-casing', type: 'line', source: 'route', layout: { 'line-cap': 'round', 'line-join': 'round' }, paint: { 'line-color': '#000', 'line-width': width(6, 18), 'line-opacity': 0.5 } }, before);
    map.addLayer({ id: 'route-line', type: 'line', source: 'route', layout: { 'line-cap': 'round', 'line-join': 'round' }, paint: { 'line-color': '#2DD4BF', 'line-width': width(3, 10) } }, before);
    recolorRoute();
  }
  function recolorRoute() {
    if (!map.getLayer('route-line')) return;
    const P = H.palette();
    map.setPaintProperty('route-line', 'line-color', P.route);
    map.setPaintProperty('route-casing', 'line-color', P.bg);
  }
  H.on('style', addLayers); H.on('recolor', recolorRoute);
  if (map.isStyleLoaded()) addLayers();

  function setLine(c) {
    const s = map.getSource('route');
    if (s) s.setData(c && c.length > 1 ? { type: 'Feature', geometry: { type: 'LineString', coordinates: c } } : EMPTY);
  }
  function placePin(dest) {
    if (!destMarker) { const el = document.createElement('div'); el.className = 'pin'; destMarker = new maplibregl.Marker({ element: el }); }
    destMarker.setLngLat([dest.lon, dest.lat]).addTo(map);
  }
  const clearPin = () => { if (destMarker) { destMarker.remove(); } };

  /* ---------- Photon search ---------- */
  let searchCtl = null, searchTimer = null;
  const results = $('#results');
  function showMsg(t) { results.innerHTML = ''; const d = document.createElement('div'); d.className = 'res msg'; d.textContent = t; results.appendChild(d); }

  async function doSearch(text) {
    if (searchCtl) searchCtl.abort();
    searchCtl = new AbortController();
    const near = state.lat != null ? `&lat=${state.lat.toFixed(4)}&lon=${state.lon.toFixed(4)}` : '';
    showMsg('Searching…');
    try {
      const r = await fetch(`${PHOTON}?q=${encodeURIComponent(text)}&limit=7&lang=en${near}`, { signal: searchCtl.signal });
      const j = await r.json();
      results.innerHTML = '';
      if (!j.features || !j.features.length) return showMsg('No places found');
      for (const f of j.features) {
        const p = f.properties, [lon, lat] = f.geometry.coordinates;
        const title = p.name || [p.housenumber, p.street].filter(Boolean).join(' ') || 'Unnamed place';
        const sub = [p.name ? [p.housenumber, p.street].filter(Boolean).join(' ') : '', p.district, p.city, p.state, p.country].filter(Boolean).join(', ');
        const b = document.createElement('button'); b.className = 'res'; b.textContent = title;
        if (sub) { const s = document.createElement('small'); s.textContent = sub; b.appendChild(s); }
        b.onclick = () => { closeSearch(); preview({ lat, lon, name: title }); };
        results.appendChild(b);
      }
    } catch (e) { if (e.name !== 'AbortError') showMsg('Search needs a connection. Try again when you have signal.'); }
  }
  function openSearch() { $('#sheet').classList.add('hidden'); $('#search').classList.remove('hidden'); $('#q').value = ''; results.innerHTML = ''; $('#q').focus(); }
  function closeSearch() { $('#search').classList.add('hidden'); $('#q').blur(); }
  $('#searchBtn').onclick = openSearch;
  $('#closeSearch').onclick = closeSearch;
  $('#menuBtn').addEventListener('click', closeSearch);
  $('#q').addEventListener('input', (e) => {
    clearTimeout(searchTimer);
    const t = e.target.value.trim();
    if (t.length < 3) { results.innerHTML = ''; return; }
    searchTimer = setTimeout(() => doSearch(t), 350);
  });
  $('#q').addEventListener('keydown', (e) => { if (e.key === 'Enter') { const f = results.querySelector('button.res'); if (f) f.click(); } });

  /* ---------- OSRM routing ---------- */
  async function fetchRoute(from, to) {
    const ctl = new AbortController(), t = setTimeout(() => ctl.abort(), 15000);
    try {
      const r = await fetch(`${OSRM}${from.lon.toFixed(6)},${from.lat.toFixed(6)};${to.lon.toFixed(6)},${to.lat.toFixed(6)}?overview=full&geometries=geojson&steps=true`, { signal: ctl.signal });
      const j = await r.json();
      if (j.code !== 'Ok' || !j.routes || !j.routes[0]) throw new Error(j.message || j.code || 'no route');
      return j.routes[0];
    } finally { clearTimeout(t); }
  }

  function prepare(route) {
    nav.route = route;
    coords = route.geometry.coordinates;
    steps = route.legs.flatMap((l) => l.steps);
    cum = [0];
    for (let i = 1; i < coords.length; i++) cum.push(cum[i - 1] + distM({ lat: coords[i - 1][1], lon: coords[i - 1][0] }, { lat: coords[i][1], lon: coords[i][0] }));
    const poly = cum[cum.length - 1] || 1;
    scale = route.distance / poly;
    stepStart = []; let a = 0;
    for (const s of steps) { stepStart.push(a); a += s.distance; }
    idx = 0; along = 0; offCount = 0; said = new Set();
  }

  /* ---------- instruction text + icons ---------- */
  function stepText(s) {
    const m = s.maneuver, t = m.type, mod = m.modifier || '', name = s.name || s.ref || '';
    const onto = name ? ` onto ${name}` : '';
    const dir = { uturn: 'make a U-turn', 'sharp right': 'turn sharp right', right: 'turn right', 'slight right': 'bear right', straight: 'continue straight', 'slight left': 'bear left', left: 'turn left', 'sharp left': 'turn sharp left' }[mod];
    const side = mod.includes('left') ? 'left' : mod.includes('right') ? 'right' : '';
    switch (t) {
      case 'depart': return `Head ${COMPASS[Math.round((m.bearing_after || 0) / 45) % 8]}${name ? ' on ' + name : ''}`;
      case 'arrive': return side ? `Arrive at your destination, on the ${side}` : 'Arrive at your destination';
      case 'roundabout': case 'rotary': case 'roundabout turn':
        return m.exit ? `At the roundabout, take the ${ORD[m.exit - 1] || m.exit + 'th'} exit${onto}` : `Enter the roundabout${onto}`;
      case 'exit roundabout': case 'exit rotary': return `Exit the roundabout${onto}`;
      case 'merge': return `Merge${side ? ' ' + side : ''}${onto}`;
      case 'on ramp': return `Take the ramp${side ? ' on the ' + side : ''}${onto}`;
      case 'off ramp': return `Take the exit${side ? ' on the ' + side : ''}${onto}`;
      case 'fork': return `Keep ${side || 'straight'} at the fork${onto}`;
      case 'end of road': return `${cap(dir || 'turn')} at the end of the road${onto}`;
      case 'new name': case 'continue': return !mod || mod === 'straight' ? `Continue${name ? ' on ' + name : ''}` : cap(dir) + onto;
      default: return dir ? cap(dir) + onto : `Continue${name ? ' on ' + name : ''}`;
    }
  }
  function iconFor(s) {
    const m = s.maneuver, t = m.type, mod = m.modifier || 'straight';
    const A = { 'sharp right': 140, right: 90, 'slight right': 35, straight: 0, 'slight left': -35, left: -90, 'sharp left': -140 };
    const wrap = (inner) => `<svg viewBox="0 0 48 48" fill="none" stroke="currentColor" stroke-width="5" stroke-linecap="round" stroke-linejoin="round">${inner}</svg>`;
    if (t === 'arrive') return wrap('<path d="M14 42V8"/><path d="M14 9h22l-6 8 6 8H14z" fill="currentColor"/>');
    if (mod === 'uturn') return wrap('<path d="M14 42V20a10 10 0 0 1 20 0v14"/><path d="M27 28l7 8 7-8"/>');
    if (/roundabout|rotary/.test(t)) return wrap(`<circle cx="24" cy="26" r="9"/><g transform="rotate(${A[mod] || 0} 24 26)"><path d="M24 17V5"/><path d="M17 11l7-7 7 7"/></g>`);
    return wrap(`<g transform="rotate(${A[mod] || 0} 24 24)"><path d="M24 43V12"/><path d="M12 22L24 10l12 12"/></g>`);
  }

  /* ---------- preview, start, stop ---------- */
  async function preview(dest) {
    if (state.lat == null) return toast('Waiting for a GPS fix…');
    toast('Finding route…', 8000);
    try {
      const route = await fetchRoute({ lat: state.lat, lon: state.lon }, dest);
      $('#toast').classList.add('hidden');
      pending = { dest, route };
      setLine(route.geometry.coordinates); placePin(dest);
      $('#pname').textContent = dest.name;
      $('#pstats').textContent = `${fmtDist(route.distance)} · ${fmtDur(route.duration)} · arrive ${clock(Date.now() + route.duration * 1000)}`;
      $('#turn').classList.add('hidden'); $('#preview').classList.remove('hidden');
      state.follow = false; H.emit('follow');
      const b = new maplibregl.LngLatBounds();
      route.geometry.coordinates.forEach((c) => b.extend(c));
      map.fitBounds(b, { padding: { top: 110, bottom: 90, left: 80, right: 150 }, pitch: 0, bearing: 0, duration: 900, maxZoom: 16 });
    } catch (e) { toast('Could not find a route. It needs a connection and a road route to the place.'); }
  }
  $('#cancelBtn').onclick = () => { if (pending && pending.resume) H.store.set('activeNav', null); pending = null; $('#preview').classList.add('hidden'); if (!nav.active) { setLine(null); clearPin(); } else showRoute(); H.recenter(); };
  $('#goBtn').onclick = () => { if (!pending) return; const p = pending; pending = null; $('#preview').classList.add('hidden'); startNav(p.dest, p.route); };

  function startNav(dest, route) {
    document.body.classList.add('navigating'); foldTurn(true);
    nav.active = true; nav.dest = dest; prepare(route); saveNav(); simAlong = 0; lastReroute = Date.now();
    placePin(dest); showRoute();
    $('#turn').classList.remove('hidden');
    H.recenter(); guide(true);
    H.say(`Navigation started. ${stepText(steps[0])} for ${spoken(stepStart[1] != null ? stepStart[1] : route.distance)}.`, { interrupt: true });
  }
  function showRoute() { setLine(coords); }
  function stopNav(msg) {
    document.body.classList.remove('navigating');
    nav.active = false; nav.dest = null; nav.route = null; coords = []; steps = [];
    H.store.set('activeNav', null);
    $('#turn').classList.add('hidden'); $('#turn').classList.remove('near'); foldTurn(true); setLine(null); clearPin();
    if (msg) H.say(msg, { interrupt: true });
    H.emit('navend', msg || '');
  }
  $('#endNav').onclick = () => stopNav('Navigation ended.');

  // On small screens the turn card shows as just an arrow + distance ("fold"); tap it to open the full card,
  // tap anywhere else (or wait 8 s) to fold it again. Wide screens always show the full card (CSS only folds small ones).
  const turnCard = $('#turn');
  let foldTimer = null;
  function foldTurn(on) {
    clearTimeout(foldTimer);
    turnCard.classList.toggle('fold', on);
    if (!on) foldTimer = setTimeout(() => foldTurn(true), 8000);
  }
  turnCard.addEventListener('click', (e) => { if (!e.target.closest('#endNav')) foldTurn(!turnCard.classList.contains('fold')); });
  document.addEventListener('pointerdown', (e) => { if (!turnCard.classList.contains('fold') && !turnCard.contains(e.target)) foldTurn(true); });
  foldTurn(true);

  async function reroute() {
    const now = Date.now();
    if (rerouting || now - lastReroute < 12000 || state.lat == null) return;
    rerouting = true; lastReroute = now;
    H.say('Rerouting.', { interrupt: true }); toast('Rerouting…');
    try {
      const r = await fetchRoute({ lat: state.lat, lon: state.lon }, nav.dest);
      if (nav.active) { prepare(r); saveNav(); showRoute(); simAlong = 0; }
    } catch (e) { toast('Could not reroute. Check your signal.'); }
    finally { rerouting = false; }
  }

  /* ---------- progress along the route ---------- */
  function project(lat, lon, from, to) {
    const kx = 111320 * Math.cos(toRad(lat)), ky = 110540;
    let best = { dist: Infinity, i: from, along: 0 };
    const end = Math.min(to, coords.length - 1);
    for (let i = Math.max(0, from); i < end; i++) {
      const ax = (coords[i][0] - lon) * kx, ay = (coords[i][1] - lat) * ky;
      const bx = (coords[i + 1][0] - lon) * kx, by = (coords[i + 1][1] - lat) * ky;
      const dx = bx - ax, dy = by - ay, l2 = dx * dx + dy * dy;
      let t = l2 ? -(ax * dx + ay * dy) / l2 : 0; t = Math.max(0, Math.min(1, t));
      const d = Math.hypot(ax + t * dx, ay + t * dy);
      if (d < best.dist) best = { dist: d, i, along: cum[i] + t * (cum[i + 1] - cum[i]) };
    }
    return best;
  }

  function guide(quiet = false) {
    if (!nav.active || !coords.length) return;
    const remain = Math.max(0, nav.route.distance - along);
    const last = steps.length - 1;
    let j = Math.min(1, last);
    while (j < last && stepStart[j] <= along + 3) j++;
    const distTo = j === last ? remain : Math.max(0, stepStart[j] - along);
    const st = steps[j], txt = stepText(st);

    $('#tarr').innerHTML = iconFor(st);
    $('#tdist').textContent = fmtDist(distTo);
    $('#ttext').textContent = txt;
    $('#teta').textContent = `${fmtDist(remain)} left · arrive ${clock(Date.now() + (nav.route.duration * remain / nav.route.distance) * 1000)}`;
    $('#turn').classList.toggle('near', distTo <= 50); // the folded arrow pulses in the last 50 m

    const mps = state.speed / 3.6;
    const far = Math.min(1500, Math.max(300, mps * 35)), near = Math.min(300, Math.max(70, mps * 9));
    if (quiet) return; // first call at the start of a trip: the "Navigation started" message covers it
    if (distTo <= near) {
      if (!said.has(j + 'n')) { said.add(j + 'n'); said.add(j + 'f'); H.say(txt + '.', { interrupt: true }); H.beep(1000, 90); }
    } else if (distTo <= far && !said.has(j + 'f')) {
      said.add(j + 'f'); H.say(`In ${spoken(distTo)}, ${low(txt)}.`);
    }
    if (j === last && remain < 25) stopNav('You have arrived.');
  }

  H.on('fix', () => {
    if (!nav.active || state.lat == null || !coords.length) return;
    let p = project(state.lat, state.lon, idx - 5, idx + 150);
    if (p.dist > 50) { const full = project(state.lat, state.lon, 0, coords.length - 1); if (full.dist < p.dist) p = full; }
    const tol = Math.max(45, (state.acc || 0) * 1.5);
    if (p.dist > tol) {
      offCount++;
      if (offCount >= 3) reroute();
    } else {
      offCount = 0; idx = p.i; along = p.along * scale;
      setLine([[state.lon, state.lat], ...coords.slice(idx + 1)]); // route behind you disappears
    }
    guide();
  });

  // lets the dev simulation (?sim=1) drive along the active route
  H.simNav = {
    step(mps) {
      if (!nav.active || coords.length < 2) return null;
      simAlong = Math.min(simAlong + mps, cum[cum.length - 1]);
      let i = Math.min(Math.max(0, idx - 2), coords.length - 2);
      while (i < coords.length - 2 && cum[i + 1] < simAlong) i++;
      const seg = cum[i + 1] - cum[i] || 1, t = Math.min(1, Math.max(0, (simAlong - cum[i]) / seg));
      const a = { lat: coords[i][1], lon: coords[i][0] }, b = { lat: coords[i + 1][1], lon: coords[i + 1][0] };
      return { lat: a.lat + (b.lat - a.lat) * t, lon: a.lon + (b.lon - a.lon) * t, heading: bearing(a, b) };
    },
  };

  /* ---------- keep the trip across reloads / app restarts (works with no signal) ---------- */
  function saveNav() {
    const r = nav.route; if (!r) return;
    H.store.set('activeNav', {
      t: Date.now(), dest: nav.dest,
      route: { distance: r.distance, duration: r.duration, geometry: r.geometry,
        legs: [{ steps: steps.map((s) => ({ distance: s.distance, duration: s.duration, name: s.name, ref: s.ref, maneuver: s.maneuver })) }] },
    });
  }
  H.on('start', () => {
    const s = H.store.get('activeNav', null);
    if (!s || nav.active || Date.now() - s.t > 12 * 3600e3) return;
    pending = { dest: s.dest, route: s.route, resume: true };
    setLine(s.route.geometry.coordinates); placePin(s.dest);
    $('#pname').textContent = s.dest.name;
    $('#pstats').textContent = `Resume your trip · ${fmtDist(s.route.distance)} route`;
    $('#turn').classList.add('hidden'); $('#preview').classList.remove('hidden');
  });

  // routes for the offline downloader: the pending preview route, else the active one
  // route points roughly every km, up to `meters` ahead (so hazard data can be loaded in advance)
  nav.ahead = (meters) => {
    if (!nav.active || !coords.length) return [];
    const end = (along + meters) / scale, out = []; let last = -1e9;
    for (let i = idx; i < coords.length && cum[i] <= end; i++) if (cum[i] - last >= 1000) { out.push(coords[i]); last = cum[i]; }
    return out;
  };
  nav.current = () =>(pending ? pending.route.geometry.coordinates : nav.active ? coords : null);
  H.toast = toast;

  // used by tests and later steps (e.g. multi-pin planning)
  nav.goTo = (dest) => preview(dest);
  nav.go = () => $('#goBtn').click();
})();
