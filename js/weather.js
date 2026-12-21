/* Horizon: weather, parked screen, rain radar (step 5)
   Open-Meteo = weather + sunset, RainViewer = radar. Both free, no key.
   Always shows the last data with an "updated" time when you are offline. */
(() => {
  'use strict';
  const H = window.Horizon, { state, map, $ } = H;
  const { distM, toRad } = H.util;
  const WX = 'https://api.open-meteo.com/v1/forecast';
  const RAIN_CODES = new Set([51, 53, 55, 56, 57, 61, 63, 65, 66, 67, 80, 81, 82, 95, 96, 99]);

  let wx = H.store.get('wx', null);            // { t, lat, lon, d }
  let fetched = false, busy = false;

  /* ---------- helpers ---------- */
  function describe(code) {
    if (code === 0) return ['Clear sky', 'clear'];
    if (code === 1) return ['Mainly clear', 'clear'];
    if (code === 2) return ['Partly cloudy', 'cloud'];
    if (code === 3) return ['Overcast', 'cloud'];
    if (code === 45 || code === 48) return ['Fog', 'fog'];
    if (code >= 51 && code <= 55) return ['Drizzle', 'rain'];
    if (code === 56 || code === 57) return ['Freezing drizzle', 'rain'];
    if (code === 61) return ['Light rain', 'rain'];
    if (code === 63) return ['Rain', 'rain'];
    if (code === 65) return ['Heavy rain', 'rain'];
    if (code === 66 || code === 67) return ['Freezing rain', 'rain'];
    if (code >= 71 && code <= 77) return ['Snow', 'snow'];
    if (code >= 80 && code <= 82) return ['Rain showers', 'rain'];
    if (code === 85 || code === 86) return ['Snow showers', 'snow'];
    if (code >= 95) return ['Thunderstorm', 'storm'];
    return ['Unknown', 'cloud'];
  }
  const CARD = ['N', 'NNE', 'NE', 'ENE', 'E', 'ESE', 'SE', 'SSE', 'S', 'SSW', 'SW', 'WSW', 'W', 'WNW', 'NW', 'NNW'];
  const cardinal = (d) => CARD[Math.round(d / 22.5) % 16];
  const hhmm = (ms, tz) => new Date(ms).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', hour12: false, timeZone: tz });

  function icon(kind, night) {
    const s = (p) => `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">${p}</svg>`;
    const cloud = '<path d="M7 18a4 4 0 0 1-.5-7.97A5.5 5.5 0 0 1 17 9.5a4.25 4.25 0 0 1 0 8.5z"/>';
    if (kind === 'clear') return night ? s('<path d="M20 14.5A8 8 0 0 1 9.5 4 8 8 0 1 0 20 14.5z"/>') : s('<circle cx="12" cy="12" r="4"/><path d="M12 2v2M12 20v2M2 12h2M20 12h2M4.9 4.9l1.4 1.4M17.7 17.7l1.4 1.4M4.9 19.1l1.4-1.4M17.7 6.3l1.4-1.4"/>');
    if (kind === 'rain') return s(cloud + '<path d="M8 20l-1 2M12 20l-1 2M16 20l-1 2"/>');
    if (kind === 'storm') return s(cloud + '<path d="M12 14l-2 4h3l-2 4"/>');
    if (kind === 'snow') return s(cloud + '<path d="M8 21h.01M12 21h.01M16 21h.01"/>');
    if (kind === 'fog') return s('<path d="M4 8h16M3 12h18M5 16h14M8 20h8"/>');
    return s(cloud);
  }

  const cur = () => wx && wx.d && wx.d.current;
  // wind blowing from the right of your direction of travel counts as positive
  function crosswind() {
    const c = cur(); if (!c) return null;
    const a = toRad(c.wind_direction_10m - state.heading);
    return { steady: c.wind_speed_10m * Math.sin(a), gust: c.wind_gusts_10m * Math.sin(a) };
  }
  function nextSun() {
    const d = wx && wx.d && wx.d.daily; if (!d) return null;
    const off = wx.d.utc_offset_seconds * 1000, now = Date.now(), list = [];
    d.sunset.forEach((s, i) => { list.push({ k: 'Sunset', t: Date.parse(s + 'Z') - off }); list.push({ k: 'Sunrise', t: Date.parse(d.sunrise[i] + 'Z') - off }); });
    const n = list.filter((e) => e.t > now).sort((a, b) => a.t - b.t)[0];
    return n ? { label: n.k, text: hhmm(n.t, wx.d.timezone) } : null;
  }
  const stampText = () => {
    if (!wx) return state.offline ? 'Offline · no weather saved yet' : 'Waiting for location…';
    const age = Date.now() - wx.t, t = hhmm(wx.t);
    return (state.offline ? 'Offline · ' : '') + (age > 3600e3 ? 'old data · ' : '') + 'updated ' + t;
  };

  /* ---------- fetching ---------- */
  async function refresh(force) {
    if (busy || !navigator.onLine) return;
    const lat = state.lat != null ? state.lat : wx && wx.lat, lon = state.lat != null ? state.lon : wx && wx.lon;
    if (lat == null) return;
    if (!force && wx && Date.now() - wx.t < 10 * 60e3 && distM(wx, { lat, lon }) < 10000) return;
    busy = true;
    try {
      const url = `${WX}?latitude=${lat.toFixed(3)}&longitude=${lon.toFixed(3)}&current=temperature_2m,apparent_temperature,relative_humidity_2m,precipitation,weather_code,cloud_cover,wind_speed_10m,wind_direction_10m,wind_gusts_10m&daily=sunrise,sunset&timezone=auto&forecast_days=2&wind_speed_unit=kmh`;
      const r = await fetch(url); if (!r.ok) throw new Error('HTTP ' + r.status);
      const prev = cur(); const d = await r.json();
      wx = { t: Date.now(), lat, lon, d }; H.store.set('wx', wx); H.stamp('weather');
      rainAlert(prev, d.current);
      renderAll();
    } catch (e) { H.log('weather: ' + e.message); }
    finally { busy = false; }
  }

  /* ---------- ride-screen chip ---------- */
  function renderChip() {
    const c = cur(), chip = $('#wxChip');
    if (!c) { chip.classList.add('hidden'); return; }
    const [, kind] = describe(c.weather_code);
    chip.innerHTML = icon(kind, H.isNight()) + `<span>${Math.round(c.temperature_2m)}°</span>`;
    chip.classList.toggle('rainy', c.precipitation > 0);
    chip.classList.remove('hidden');
    chip.title = describe(c.weather_code)[0] + ' · ' + stampText();
  }

  /* ---------- parked / weather screen ---------- */
  const pk = $('#parked');
  let starsDone = false, shownManually = false;
  function stars() {
    if (starsDone) return; starsDone = true;
    const w = innerWidth, h = innerHeight * 0.6, out = [];
    for (let i = 0; i < 70; i++) out.push(`${Math.round(Math.random() * w)}px ${Math.round(Math.random() * h)}px 0 ${Math.random() < 0.2 ? 1 : 0}px rgba(255,255,255,${(0.25 + Math.random() * 0.6).toFixed(2)})`);
    $('#stars').style.boxShadow = out.join(',');
  }
  function renderParked() {
    if (pk.classList.contains('hidden')) return;
    const c = cur(), night = H.isNight();
    $('#pwClock').textContent = new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', hour12: false });
    $('#pwStamp').textContent = stampText();
    let kind = 'cloud';
    if (c) {
      const [txt, k] = describe(c.weather_code); kind = k;
      $('#pwTemp').textContent = Math.round(c.temperature_2m) + '°';
      $('#pwCond').textContent = txt;
      $('#pwSub').textContent = `Feels ${Math.round(c.apparent_temperature)}° · Wind ${Math.round(c.wind_speed_10m)} km/h ${cardinal(c.wind_direction_10m)} · Gusts ${Math.round(c.wind_gusts_10m)} · Humidity ${c.relative_humidity_2m}% · Cloud ${c.cloud_cover}%`;
      const sun = nextSun(); $('#c1l').textContent = sun ? sun.label : 'Sun'; $('#c1').textContent = sun ? sun.text : '–';
      $('#c2').textContent = c.precipitation > 0 ? c.precipitation.toFixed(1) + ' mm' : 'None';
      const x = crosswind();
      $('#c3').textContent = Math.abs(x.steady) < 1 ? 'Calm' : `${Math.round(Math.abs(x.steady))} km/h ${x.steady >= 0 ? 'R' : 'L'}`;
    } else {
      $('#pwTemp').textContent = '–'; $('#pwCond').textContent = state.offline ? 'No weather saved yet' : 'Loading weather…'; $('#pwSub').textContent = '';
      $('#c1').textContent = $('#c2').textContent = $('#c3').textContent = '–';
    }
    $('#c4').textContent = state.trip.toFixed(1) + ' km';
    $('#c4s').textContent = 'max ' + Math.round(state.maxSpeed) + ' km/h';
    pk.dataset.kind = kind; pk.dataset.night = night ? '1' : '0';
    stars();
  }
  function showParked(manual) { shownManually = !!manual; pk.classList.remove('hidden'); $('#sheet').classList.add('hidden'); renderParked(); }
  function hideParked() { pk.classList.add('hidden'); }
  pk.addEventListener('click', () => { hideParked(); dismissed = true; });
  $('#wxScreenBtn').onclick = () => showParked(true);
  $('#wxChip').onclick = () => showParked(true);

  // auto show when stopped for a while (never while navigating, you may just be at a red light)
  let stoppedSince = null, dismissed = false;
  H.on('fix', () => {
    if (!fetched && state.lat != null) { fetched = true; refresh(false); }
    if (state.speed < 2) { if (!stoppedSince) stoppedSince = Date.now(); }
    else { stoppedSince = null; if (state.speed >= 8) { dismissed = false; if (!pk.classList.contains('hidden') && !shownManually) hideParked(); } }
    crosswindAlert();
  });
  setInterval(() => {
    if (stoppedSince && !dismissed && Date.now() - stoppedSince > 45000 && !(H.nav && H.nav.active) && pk.classList.contains('hidden')) showParked(false);
    renderParked(); renderChip();
  }, 5000);

  /* ---------- alerts ---------- */
  let lastRain = 0, lastCross = {};
  function rainAlert(prev, now) {
    if (!prev || !now) return;
    if (prev.precipitation <= 0 && now.precipitation > 0 && RAIN_CODES.has(now.weather_code) && Date.now() - lastRain > 30 * 60e3) {
      lastRain = Date.now(); H.beep(660, 120); H.say('It has started to rain.'); H.toast && H.toast('Rain has started', 4000);
    }
  }
  function crosswindAlert() {
    const x = crosswind(); if (!x || state.speed < 40 || Math.abs(x.gust) < 40) return;
    const side = x.gust > 0 ? 'right' : 'left', now = Date.now();
    if (now - (lastCross[side] || 0) < 15 * 60e3) return;
    lastCross[side] = now; H.beep(600, 150); H.say(`Strong crosswind from the ${side}.`);
  }

  /* ---------- rain radar ---------- */
  let radarOn = H.store.get('radar', false), radarTimer = null;
  const radarBtn = $('#radarBtn');
  function radarLabel() { radarBtn.textContent = 'Rain radar: ' + (radarOn ? 'On' : 'Off'); radarBtn.classList.toggle('on', radarOn); }
  function removeRadar() {
    if (map.getLayer('radar')) map.removeLayer('radar');
    if (map.getSource('radar')) map.removeSource('radar');
    $('#radarChip').classList.add('hidden');
  }
  async function showRadar() {
    try {
      const j = await (await fetch('https://api.rainviewer.com/public/weather-maps.json')).json();
      const f = j.radar.past[j.radar.past.length - 1];
      removeRadar();
      map.addSource('radar', { type: 'raster', tileSize: 256, maxzoom: 7, tiles: [`${j.host}${f.path}/256/{z}/{x}/{y}/2/1_1.png`], attribution: 'Radar © RainViewer' });
      const before = map.getLayer('route-casing') ? 'route-casing' : (map.getStyle().layers.find((l) => l.type === 'symbol') || {}).id;
      map.addLayer({ id: 'radar', type: 'raster', source: 'radar', paint: { 'raster-opacity': 0.65, 'raster-fade-duration': 0 } }, before);
      $('#radarChip').textContent = 'Radar ' + hhmm(f.time * 1000); $('#radarChip').classList.remove('hidden');
      H.stamp('radar');
    } catch (e) { H.toast && H.toast('Rain radar needs a connection'); removeRadar(); }
  }
  function setRadar(on) {
    radarOn = on; H.store.set('radar', on); radarLabel(); clearInterval(radarTimer);
    if (!on) { removeRadar(); return; }
    if (!navigator.onLine) { H.toast && H.toast('Rain radar needs a connection'); }
    showRadar(); radarTimer = setInterval(() => { if (navigator.onLine) showRadar(); }, 8 * 60e3);
  }
  radarBtn.onclick = () => setRadar(!radarOn);
  radarLabel();
  H.on('start', () => { if (radarOn) { if (map.isStyleLoaded()) setRadar(true); else map.once('load', () => setRadar(true)); } });

  /* ---------- trip ---------- */
  const tripInfo = () => { $('#tripInfo').textContent = `Trip ${state.trip.toFixed(1)} km · top speed ${Math.round(state.maxSpeed)} km/h`; };
  $('#resetTrip').onclick = () => { state.trip = 0; state.maxSpeed = 0; H.store.set('trip', 0); H.store.set('maxSpeed', 0); tripInfo(); renderParked(); H.toast && H.toast('Trip reset'); };
  $('#menuBtn').addEventListener('click', () => { tripInfo(); $('#wxStamp').textContent = stampText(); });

  /* ---------- go ---------- */
  function renderAll() { renderChip(); renderParked(); $('#wxStamp').textContent = stampText(); }
  H.on('net', (offline) => { if (!offline) refresh(true); renderAll(); });
  H.on('recolor', renderChip);
  setInterval(() => refresh(false), 60000);
  renderAll(); tripInfo();

  H.weather = { refresh, show: showParked, data: () => wx, crosswind, describe };
})();
