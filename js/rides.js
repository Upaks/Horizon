/* Horizon: ride log, recap and fuel reminder (step 7 + 7.5)
   Everything is saved on this phone. No account, no server, works with no signal.
   - A ride starts by itself when you start moving and ends after 5 minutes stopped, on arrival, or with "End ride".
   - Each ride keeps a point about every 30 m: position, seconds since the start, and speed (stride 4).
     Rides saved before this update have position only (stride 2) and show as a single-colour line.
   - Finished rides live in IndexedDB (roomy); the ride in progress is kept in localStorage so a reload cannot lose it.
   - Fuel range is an ESTIMATE from distance ridden since your last fill-up. The app cannot read your real tank. */
(() => {
  'use strict';
  const H = window.Horizon, { state, $, store } = H;
  const { distM } = H.util;
  const MAX_RIDES = 60, MIN_KM = 0.3, IDLE_END = 5 * 60e3, POINT_GAP_M = 30, SAVE_PTS = 1500, LIVE_MAX = 2000;

  const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const pad = (n) => String(n).padStart(2, '0');
  const hm = (ms) => { const d = new Date(ms); return pad(d.getHours()) + ':' + pad(d.getMinutes()); };
  const dayText = (ms) => new Date(ms).toLocaleDateString([], { weekday: 'short', day: 'numeric', month: 'short' });
  const dur = (sec) => { sec = Math.round(sec); const h = Math.floor(sec / 3600), m = Math.round((sec % 3600) / 60); return h ? `${h} h ${pad(m)} min` : `${Math.max(1, m)} min`; };
  const km1 = (v) => (v >= 100 ? Math.round(v) : v.toFixed(1)) + ' km';
  const avgOf = (r) => (r.mov > 30 ? r.km / (r.mov / 3600) : 0);
  const strideOf = (r) => r.s || 2;

  /* ================= storage (IndexedDB for finished rides) ================= */
  let rides = [], loaded = false;
  const DB = new Promise((res, rej) => {
    try {
      const q = indexedDB.open('horizon-rides', 1);
      q.onupgradeneeded = () => q.result.createObjectStore('rides', { keyPath: 'id' });
      q.onsuccess = () => res(q.result); q.onerror = () => rej(q.error);
    } catch (e) { rej(e); }
  });
  const dbDo = (mode, fn) => DB.then((db) => new Promise((res, rej) => {
    const t = db.transaction('rides', mode), out = fn(t.objectStore('rides'));
    t.oncomplete = () => res(out && out.result); t.onerror = () => rej(t.error);
  }));
  const dbPut = (r) => dbDo('readwrite', (s) => s.put(r)).catch(() => {});
  const dbDel = (id) => dbDo('readwrite', (s) => s.delete(id)).catch(() => {});

  let ride = store.get('rideLive', null);   // the ride in progress: { t0, tl, km, mov, top, s: 4, pts: [lat, lon, sec, kmh, ...] }
  let prev = null, idleSince = null;

  const thin = (pts, max, S) => {
    const n = pts.length / S; if (n <= max) return pts;
    const step = (n - 1) / (max - 1), out = [];
    for (let i = 0; i < max; i++) { const k = Math.round(i * step) * S; for (let j = 0; j < S; j++) out.push(pts[k + j]); }
    return out;
  };

  function finalize(rd) {
    if (!rd || rd.km < MIN_KM) return null;
    const done = { id: rd.t0, t0: rd.t0, t1: rd.tl, km: +rd.km.toFixed(2), mov: Math.round(rd.mov), top: Math.round(rd.top), s: 4, pts: thin(rd.pts, SAVE_PTS, 4) };
    rides = [done, ...rides.filter((r) => r.id !== done.id)];
    dbPut(done);
    while (rides.length > MAX_RIDES) { const old = rides.pop(); dbDel(old.id); }
    return done;
  }

  function endRide(showRecap = true) {
    if (!ride) return;
    const done = finalize(ride);
    ride = null; prev = null; idleSince = null; store.set('rideLive', null);
    renderMenu();
    if (done && showRecap) { H.toast && H.toast('Ride saved', 2500); openView('recap', done.id); }
  }

  // open the saved rides, bring over any from the first version (localStorage, position only), resume a recent live ride
  async function load() {
    try {
      const all = await dbDo('readonly', (s) => s.getAll());
      rides = (all || []).sort((a, b) => b.t0 - a.t0);
      const old = store.get('rides', null);
      if (Array.isArray(old) && old.length) {
        for (const r of old) if (r && r.pts && !rides.some((x) => x.id === r.id)) { rides.push(r); await dbPut(r); }
        rides.sort((a, b) => b.t0 - a.t0);
        try { localStorage.removeItem('horizon.rides'); } catch {}
      }
    } catch (e) { rides = []; }
    if (ride) {
      if (!ride.s) ride = null; // a live ride from the first version cannot continue
      else if (Date.now() - ride.tl > 30 * 60e3) { finalize(ride); ride = null; store.set('rideLive', null); }
    }
    loaded = true; renderMenu();
  }

  function track() {
    if (!loaded) return;
    const now = Date.now(), cur = { lat: state.lat, lon: state.lon, t: now };
    const point = () => [+cur.lat.toFixed(5), +cur.lon.toFixed(5), Math.round((now - ride.t0) / 1000), Math.round(state.speed)];
    if (state.speed >= 8 && !ride) { ride = { t0: now, tl: now, km: 0, mov: 0, top: 0, s: 4, pts: [] }; ride.pts.push(...point()); }
    if (ride) {
      if (state.speed >= 5 && prev) {
        const d = distM(prev, cur);
        if (d < 250) ride.km += d / 1000;
        ride.mov += Math.min(5, (now - prev.t) / 1000);
      }
      if (state.speed > ride.top) ride.top = state.speed;
      const n = ride.pts.length;
      if (!n || distM({ lat: ride.pts[n - 4], lon: ride.pts[n - 3] }, cur) >= POINT_GAP_M) {
        ride.pts.push(...point());
        if (ride.pts.length > LIVE_MAX * 4) ride.pts = thin(ride.pts, LIVE_MAX / 2, 4);
      }
      ride.tl = now;
      if (state.speed < 2) { idleSince = idleSince || now; if (now - idleSince > IDLE_END) endRide(true); }
      else idleSince = null;
    }
    prev = cur;
  }
  const saveLive = () => { if (ride) store.set('rideLive', ride); };
  setInterval(saveLive, 20000);
  addEventListener('pagehide', saveLive);
  document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'hidden') saveLive(); });

  /* ================= fuel ================= */
  let fuel = Object.assign({ enabled: true, tank: 0, kmpl: 0, warn: 80, used: 0, fired: [] }, store.get('fuel', {}));
  // off = no chip, no alerts, and distance is not counted; the tank settings are kept
  const fuelOn = () => fuel.enabled !== false && fuel.tank > 0 && fuel.kmpl > 0;
  const fuelRange = () => fuel.tank * fuel.kmpl;
  const fuelLeft = () => Math.max(0, fuelRange() - fuel.used);
  const saveFuel = () => store.set('fuel', fuel);

  function nearestText() {
    const f = H.hazards && H.hazards.nearestFuel && H.hazards.nearestFuel();
    return f ? { f, text: `${f.name || 'Fuel station'}, ${f.d < 950 ? Math.round(f.d / 10) * 10 + ' metres' : (f.d / 1000).toFixed(1) + ' kilometres'} away` } : null;
  }

  let fuelPrev = null;
  function fuelFix() {
    const cur = { lat: state.lat, lon: state.lon };
    if (fuelOn() && fuelPrev && state.speed >= 5) { const d = distM(fuelPrev, cur); if (d < 250) fuel.used += d / 1000; }
    fuelPrev = cur;
    if (!fuelOn()) return;
    const pct = (fuel.used / fuelRange()) * 100;
    const stage = pct >= 95 ? 95 : pct >= fuel.warn ? fuel.warn : 0;
    if (stage && !fuel.fired.includes(stage)) {
      fuel.fired.push(stage); saveFuel();
      const left = Math.round(fuelLeft()), n = nearestText();
      const msg = stage === 95 ? `Fuel is low. About ${left} kilometres of range left.` : `Fuel check. You have used about ${Math.round(pct)} percent of your tank. About ${left} kilometres left.`;
      H.beep && H.beep(520, 160);
      H.say && H.say(msg + (n ? ` Nearest fuel: ${n.text}.` : ''));
      H.toast && H.toast('⛽ ' + msg, 6000);
    }
  }
  setInterval(saveFuel, 20000);
  addEventListener('pagehide', saveFuel);

  function renderChip() {
    const c = $('#fuelChip');
    if (!fuelOn()) { c.classList.add('hidden'); return; }
    const pct = (fuel.used / fuelRange()) * 100;
    c.classList.remove('hidden');
    c.textContent = '⛽ ' + Math.round(fuelLeft()) + ' km';
    c.classList.toggle('warnchip', pct >= fuel.warn);
    c.title = 'Estimated range left. Tap for fuel settings.';
  }

  /* ================= recap: real street map (falls back to a drawn line with no map) ================= */
  const ov = $('#ov'), card = $('#ovcard');
  let view = null, rmap = null, colorsOn = store.get('rideColors', true);

  function routeSvg(pts, S) {
    const n = pts.length / S;
    if (n < 2) return '<div class="rnone">No route recorded</div>';
    let la0 = 90, la1 = -90, lo0 = 180, lo1 = -180;
    for (let i = 0; i < pts.length; i += S) { la0 = Math.min(la0, pts[i]); la1 = Math.max(la1, pts[i]); lo0 = Math.min(lo0, pts[i + 1]); lo1 = Math.max(lo1, pts[i + 1]); }
    const W = 320, Hh = 190, P = 18, kx = Math.cos(((la0 + la1) / 2) * Math.PI / 180);
    const w = Math.max((lo1 - lo0) * kx, 1e-5), h = Math.max(la1 - la0, 1e-5), s = Math.min((W - 2 * P) / w, (Hh - 2 * P) / h);
    const ox = (W - w * s) / 2, oy = (Hh - h * s) / 2;
    const pt = (i) => [(ox + (pts[i + 1] - lo0) * kx * s).toFixed(1), (Hh - oy - (pts[i] - la0) * s).toFixed(1)];
    const line = []; for (let i = 0; i < pts.length; i += S) line.push(pt(i).join(','));
    const a = pt(0), b = pt(pts.length - S);
    return `<svg viewBox="0 0 ${W} ${Hh}" role="img" aria-label="Route you rode"><polyline points="${line.join(' ')}" fill="none" stroke="var(--accent)" stroke-width="4" stroke-linecap="round" stroke-linejoin="round"/><circle cx="${a[0]}" cy="${a[1]}" r="6" fill="var(--bg)" stroke="var(--muted)" stroke-width="3"/><circle cx="${b[0]}" cy="${b[1]}" r="7" fill="var(--accent)" stroke="var(--bg)" stroke-width="3"/></svg>`;
  }

  function destroyMap() { if (rmap) { try { rmap.remove(); } catch {} rmap = null; } }

  function mountMap(r) {
    const box = $('#rmapbox'); if (!box) return;
    const S = strideOf(r), n = r.pts.length / S, hasV = S >= 4;
    if (n < 2 || typeof maplibregl === 'undefined') { box.innerHTML = routeSvg(r.pts, S); return; }
    const cs = getComputedStyle(document.body), col = (v, d) => cs.getPropertyValue(v).trim() || d;
    const accent = col('--accent', '#2DD4BF'), warn = col('--warn', '#F59E0B'), danger = col('--danger', '#F43F5E'), bg = col('--bg', '#0B1220');
    const feats = [], bounds = new maplibregl.LngLatBounds();
    for (let i = 0; i < n; i++) {
      const c = [r.pts[i * S + 1], r.pts[i * S]]; bounds.extend(c);
      if (i) feats.push({ type: 'Feature', properties: { v: hasV ? (r.pts[(i - 1) * S + 3] + r.pts[i * S + 3]) / 2 : 0 }, geometry: { type: 'LineString', coordinates: [[r.pts[(i - 1) * S + 1], r.pts[(i - 1) * S]], c] } });
    }
    const paintColor = () => (hasV && colorsOn ? ['interpolate', ['linear'], ['get', 'v'], 0, accent, 45, warn, 90, danger] : accent);
    let ok = false, m;
    try { m = new maplibregl.Map({ container: box, style: H.styleUrl, bounds, fitBoundsOptions: { padding: 36, maxZoom: 17 }, attributionControl: { compact: true }, fadeDuration: 0, maxPitch: 70 }); }
    catch (e) { box.innerHTML = routeSvg(r.pts, S); return; }
    rmap = m;
    // keep the map credit as the small (i) button so it never covers a small map
    const fold = () => { const at = box.querySelector('.maplibregl-ctrl-attrib'); if (at) at.classList.remove('maplibregl-compact-show'); };
    m.on('style.load', () => {
      ok = true; fold(); m.once('idle', fold); setTimeout(fold, 2500);
      H.recolorBase && H.recolorBase(m);
      m.addSource('ride', { type: 'geojson', data: { type: 'FeatureCollection', features: feats } });
      m.addLayer({ id: 'rr-casing', type: 'line', source: 'ride', layout: { 'line-cap': 'round', 'line-join': 'round' }, paint: { 'line-color': bg, 'line-width': 9, 'line-opacity': 0.9 } });
      m.addLayer({ id: 'rr-line', type: 'line', source: 'ride', layout: { 'line-cap': 'round', 'line-join': 'round' }, paint: { 'line-color': paintColor(), 'line-width': 5 } });
      const pin = (c, cls) => new maplibregl.Marker({ element: Object.assign(document.createElement('div'), { className: 'rpin ' + cls }) }).setLngLat(c).addTo(m);
      pin([r.pts[1], r.pts[0]], 's'); pin([r.pts[(n - 1) * S + 1], r.pts[(n - 1) * S]], 'e');
      m.__setColors = () => { try { m.setPaintProperty('rr-line', 'line-color', paintColor()); } catch {} };
    });
    // no style and no tiles (offline, never cached): fall back to the drawn line
    setTimeout(() => { if (!ok && rmap === m) { destroyMap(); box.innerHTML = routeSvg(r.pts, S); } }, 7000);
  }

  function setColors(on) {
    colorsOn = on; store.set('rideColors', on);
    if (rmap && rmap.__setColors) rmap.__setColors();
    const b = $('#colorsBtn'), lg = $('#rlegend'); if (b) b.textContent = 'Speed colours: ' + (on ? 'On' : 'Off');
    if (lg) lg.classList.toggle('hidden', !on);
  }

  /* ================= panel (recap, list, fuel) ================= */
  function cell(label, value) { return `<div class="rcell"><small>${label}</small><b>${value}</b></div>`; }

  function recapHtml(r) {
    const hasV = strideOf(r) >= 4;
    return `<div class="ovhead"><b>Ride recap</b><button class="x" data-act="close" aria-label="Close">✕</button></div>
      <div class="rmapbox" id="rmapbox"></div>
      ${hasV ? `<div class="rlegend${colorsOn ? '' : ' hidden'}" id="rlegend"><span>Slow</span><i></i><span>Fast</span></div>` : '<p class="note">This ride was saved before speed colours existed, so it shows as one colour.</p>'}
      <div class="rstats">${cell('Distance', km1(r.km))}${cell('Moving time', dur(r.mov))}${cell('Average', Math.round(avgOf(r)) + ' km/h')}${cell('Top speed', r.top + ' km/h')}</div>
      <p class="note">${esc(dayText(r.t0))} · ${hm(r.t0)} to ${hm(r.t1)}</p>
      <div class="pbtns"><button class="go sm" data-act="close">Done</button><button class="ghost" data-act="list">All rides</button>${hasV ? `<button class="ghost" id="colorsBtn" data-act="colors">Speed colours: ${colorsOn ? 'On' : 'Off'}</button>` : ''}<button class="ghost" data-act="del" data-id="${r.id}">Delete</button></div>`;
  }

  const mb = (bytes) => (bytes / 1048576 < 0.1 ? '< 0.1' : (bytes / 1048576).toFixed(1)) + ' MB';
  const sizeOf = () => rides.reduce((a, r) => a + r.pts.length * 8 + 120, 0);

  function listHtml() {
    const total = rides.reduce((a, r) => a + r.km, 0);
    const rows = rides.map((r) => `<button class="rrow" data-act="open" data-id="${r.id}"><span><b>${esc(dayText(r.t0))}</b><small>${hm(r.t0)} · ${dur(r.mov)} · top ${r.top} km/h</small></span><em>${km1(r.km)}</em></button>`).join('');
    return `<div class="ovhead"><b>Ride log</b><button class="x" data-act="close" aria-label="Close">✕</button></div>
      <p class="note">${rides.length ? `${rides.length} ride${rides.length > 1 ? 's' : ''} · ${km1(total)} in total · about ${mb(sizeOf())} on this phone (keeps your latest ${MAX_RIDES})` : 'No rides yet. A ride is saved automatically when you start moving and then stop.'}</p>
      <div class="rlist">${rows}</div>`;
  }

  function fuelHtml() {
    const n = nearestText(), on = fuelOn(), pct = on ? Math.min(100, (fuel.used / fuelRange()) * 100) : 0, enabled = fuel.enabled !== false;
    const head = `<div class="ovhead"><b>Fuel and range</b><button class="x" data-act="close" aria-label="Close">✕</button></div>
      <button class="ghost wide${enabled ? ' onbtn' : ''}" data-act="fueltoggle">Fuel reminder: ${enabled ? 'On' : 'Off'}</button>`;
    if (!enabled) return head + '<p class="note">The fuel chip and alerts are hidden and no distance is counted. Your tank settings are kept, so you can turn it back on any time.</p>';
    return head + `
      <div class="frow"><label for="fTank">Tank size (litres)</label><input id="fTank" type="number" inputmode="decimal" min="0" max="60" step="0.5" value="${fuel.tank || ''}" placeholder="e.g. 5.5"></div>
      <div class="frow"><label for="fEco">Fuel economy (km per litre)</label><input id="fEco" type="number" inputmode="decimal" min="0" max="120" step="1" value="${fuel.kmpl || ''}" placeholder="e.g. 40"></div>
      <div class="frow"><label for="fWarn">Warn me when this much of the tank is used</label><select id="fWarn">${[60, 70, 80, 90].map((v) => `<option value="${v}"${v === fuel.warn ? ' selected' : ''}>${v}%</option>`).join('')}</select></div>
      ${on ? `<div class="fbar"><i style="width:${pct.toFixed(0)}%"></i></div>
      <div class="rstats">${cell('Full tank', Math.round(fuelRange()) + ' km')}${cell('Ridden since fill', Math.round(fuel.used) + ' km')}${cell('Left (estimate)', Math.round(fuelLeft()) + ' km')}${cell('Warns at', Math.round(fuelRange() * fuel.warn / 100) + ' km')}</div>` : '<p class="note">Enter your tank size and economy once. Range is worked out from the distance you ride.</p>'}
      <div class="pbtns"><button class="go sm" data-act="filled"${on ? '' : ' disabled'}>Just filled up</button>${n ? '<button class="ghost" data-act="gofuel">Take me to fuel</button>' : ''}</div>
      <p class="note">${n ? 'Nearest fuel: ' + esc(n.f.name || 'Fuel station') + ', ' + (n.f.d < 950 ? Math.round(n.f.d / 10) * 10 + ' m' : (n.f.d / 1000).toFixed(1) + ' km') + ' away (from map data near you).' : 'Nearest fuel shows once map data near you has loaded.'}</p>
      <p class="note">This is an estimate from distance. The app cannot read your real tank, so tap "Just filled up" each time you fill, and keep a reserve.</p>`;
  }

  function openView(v, id) {
    destroyMap();
    view = { v, id };
    const r = v === 'recap' ? (rides.find((x) => x.id === id) || rides[0]) : null;
    if (v === 'recap' && !r) v = 'list';
    card.innerHTML = v === 'recap' ? recapHtml(r) : v === 'fuel' ? fuelHtml() : listHtml();
    ov.classList.remove('hidden'); $('#sheet').classList.add('hidden');
    if (v === 'recap') mountMap(r);
  }
  function closeView() { destroyMap(); ov.classList.add('hidden'); view = null; }

  ov.addEventListener('pointerdown', (e) => { if (e.target === ov) closeView(); });
  document.addEventListener('keydown', (e) => { if (e.key === 'Escape' && view) closeView(); });
  card.addEventListener('click', (e) => {
    const b = e.target.closest('[data-act]'); if (!b) return;
    const act = b.dataset.act, id = Number(b.dataset.id);
    if (act === 'close') closeView();
    else if (act === 'list') openView('list');
    else if (act === 'open') openView('recap', id);
    else if (act === 'colors') setColors(!colorsOn);
    else if (act === 'del') { rides = rides.filter((r) => r.id !== id); dbDel(id); openView('list'); renderMenu(); }
    else if (act === 'fueltoggle') { fuel.enabled = fuel.enabled === false; if (fuel.enabled) { fuel.fired = []; fuelPrev = null; } saveFuel(); renderChip(); renderMenu(); openView('fuel'); }
    else if (act === 'filled') { fuel.used = 0; fuel.fired = []; saveFuel(); renderChip(); renderMenu(); H.toast && H.toast('Fuel range reset. Full tank.', 2500); openView('fuel'); }
    else if (act === 'gofuel') { const n = nearestText(); if (n && H.nav) { closeView(); H.nav.goTo({ lat: n.f.lat, lon: n.f.lon, name: n.f.name || 'Fuel station' }); } }
  });
  card.addEventListener('change', (e) => {
    const t = e.target;
    if (t.id === 'fTank') fuel.tank = Math.max(0, Math.min(60, parseFloat(t.value) || 0));
    else if (t.id === 'fEco') fuel.kmpl = Math.max(0, Math.min(120, parseFloat(t.value) || 0));
    else if (t.id === 'fWarn') { fuel.warn = Number(t.value) || 80; fuel.fired = []; }
    else return;
    saveFuel(); renderChip(); renderMenu(); openView('fuel');
  });

  /* ================= menu + chip wiring ================= */
  function renderMenu() {
    $('#rideInfo').textContent = ride
      ? `Riding now: ${km1(ride.km)} · ${dur(ride.mov)} · saved automatically when you stop`
      : rides.length ? `${rides.length} saved · last ride ${km1(rides[0].km)} on ${dayText(rides[0].t0)}` : 'Rides are saved automatically on this phone.';
    $('#endRideBtn').disabled = !ride;
    $('#fuelInfo').textContent = fuel.enabled === false ? 'Fuel reminder is off.'
      : fuelOn() ? `About ${Math.round(fuelLeft())} km left of ${Math.round(fuelRange())} km (estimate)`
      : 'Add your tank size and economy for a range reminder.';
  }
  $('#ridesBtn').onclick = () => openView('list');
  $('#endRideBtn').onclick = () => { $('#sheet').classList.add('hidden'); if (ride && ride.km >= MIN_KM) endRide(true); else { ride = null; store.set('rideLive', null); H.toast && H.toast('Ride too short to save', 2500); renderMenu(); } };
  $('#fuelBtn').onclick = () => openView('fuel');
  $('#fuelChip').onclick = () => openView('fuel');
  $('#menuBtn').addEventListener('click', renderMenu);

  H.on('fix', () => { if (state.lat == null) return; track(); fuelFix(); });
  H.on('navend', (msg) => { if (msg && /arrived/i.test(msg)) setTimeout(() => endRide(true), 15000); });
  setInterval(() => { renderChip(); if (!$('#sheet').classList.contains('hidden')) renderMenu(); }, 5000);
  renderChip(); renderMenu(); load();

  H.rides = { map: () => rmap, list: () => rides, current: () => ride, end: endRide, open: openView, fuel: () => fuel, ready: () => loaded };
})();
