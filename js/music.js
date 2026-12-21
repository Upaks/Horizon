/* Horizon: speed-aware music (step 6)
   Plays audio files you add (kept on this device in the browser's own storage, no server, no streaming).
   Songs can be tied to a speed band; the player crossfades between bands as your speed settles. */
(() => {
  'use strict';
  const H = window.Horizon, { state, $ } = H;

  const BANDS = { all: 'All', low: 'Under 50', mid: '50–90', high: '90+' };
  const ASSIGN = { any: 'Any speed', low: 'Under 50', mid: '50–90', high: '90+' };
  const CYCLE = ['any', 'low', 'mid', 'high'];
  const XFADE = 3, BAND_FADE = 5, HOLD_MS = 10000;

  /* ---------- storage (IndexedDB: metadata and audio kept apart so lists stay light) ---------- */
  const db = (() => {
    let p;
    const open = () => p || (p = new Promise((res, rej) => {
      const r = indexedDB.open('horizon-music', 1);
      r.onupgradeneeded = () => { const d = r.result; d.createObjectStore('tracks', { keyPath: 'id', autoIncrement: true }); d.createObjectStore('blobs', { keyPath: 'id' }); };
      r.onsuccess = () => res(r.result); r.onerror = () => rej(r.error);
    }));
    const run = async (stores, mode, fn) => {
      const d = await open();
      return new Promise((res, rej) => {
        const t = d.transaction(stores, mode), r = fn(t);
        t.oncomplete = () => res(r && 'result' in r ? r.result : r);
        t.onerror = t.onabort = () => rej(t.error || new Error('storage error'));
      });
    };
    return {
      list: () => run('tracks', 'readonly', (t) => t.objectStore('tracks').getAll()),
      blob: (id) => run('blobs', 'readonly', (t) => t.objectStore('blobs').get(id)),
      add: (meta, blob) => run(['tracks', 'blobs'], 'readwrite', (t) => { const rq = t.objectStore('tracks').add(meta); rq.onsuccess = () => t.objectStore('blobs').put({ id: rq.result, blob }); return rq; }),
      put: (meta) => run('tracks', 'readwrite', (t) => t.objectStore('tracks').put(meta)),
      del: (id) => run(['tracks', 'blobs'], 'readwrite', (t) => { t.objectStore('tracks').delete(id); t.objectStore('blobs').delete(id); }),
      clear: () => run(['tracks', 'blobs'], 'readwrite', (t) => { t.objectStore('tracks').clear(); t.objectStore('blobs').clear(); }),
    };
  })();

  let lib = [];                                   // metadata of every saved song
  const byId = (id) => lib.find((t) => t.id === id);
  const pool = (band) => { const p = lib.filter((t) => t.band === band || t.band === 'any'); return p.length ? p : lib; };
  async function reload() { try { lib = (await db.list()).sort((a, b) => a.added - b.added); } catch { lib = []; } renderAll(); }

  /* ---------- audio engine: two decks + gains = real crossfades (also works on iPhone) ---------- */
  const AC = window.AudioContext || window.webkitAudioContext;
  let ctx = null, master = null, analyser = null, active = 0, current = null, token = 0, pendingNext = false;
  const decks = [];
  const history = [];
  let bag = [];
  let bandNow = 'low', selTab = 'all', auto = H.store.get('musicAuto', true);

  function init() {
    if (ctx || !AC) return;
    ctx = new AC();
    master = ctx.createGain(); analyser = ctx.createAnalyser(); analyser.fftSize = 128;
    master.connect(analyser); analyser.connect(ctx.destination);
    for (let i = 0; i < 2; i++) {
      const el = new Audio(); el.preload = 'auto';
      const g = ctx.createGain(); g.gain.value = 0;
      ctx.createMediaElementSource(el).connect(g); g.connect(master);
      el.addEventListener('ended', () => { if (i === active) advance(0); });
      el.addEventListener('timeupdate', () => { if (i === active) onTime(el); });
      el.addEventListener('play', renderStrip); el.addEventListener('pause', renderStrip);
      decks.push({ el, g, url: null });
    }
  }
  const ramp = (g, to, sec) => { const t = ctx.currentTime; g.gain.cancelScheduledValues(t); g.gain.setValueAtTime(g.gain.value, t); g.gain.linearRampToValueAtTime(to, t + Math.max(0.05, sec)); };

  function pickNext() {
    const p = pool(bandNow); if (!p.length) return null;
    if (!bag.length) bag = p.map((t) => t.id).sort(() => Math.random() - 0.5);
    let id = bag.pop();
    if (current && id === current.id && bag.length) { const alt = bag.pop(); bag.unshift(id); id = alt; }
    return byId(id) || p[0];
  }

  async function playTrack(t, fade = 0.3, pushHistory = true) {
    if (!t) return;
    init(); if (!ctx) return H.toast && H.toast('This browser cannot play audio here');
    const my = ++token;
    try { await ctx.resume(); } catch {}
    const rec = await db.blob(t.id).catch(() => null);
    if (!rec || my !== token) return;
    const nd = decks[1 - active], od = decks[active], url = URL.createObjectURL(rec.blob);
    if (nd.url) URL.revokeObjectURL(nd.url);
    nd.url = url; nd.el.src = url;
    nd.g.gain.cancelScheduledValues(ctx.currentTime); nd.g.gain.value = 0;
    try { await nd.el.play(); } catch (e) { H.toast && H.toast('Tap play to start the music'); return; }
    if (my !== token) { nd.el.pause(); return; }
    const oldPlaying = !od.el.paused;
    ramp(nd.g, 1, oldPlaying ? fade : 0.3);
    if (oldPlaying) { ramp(od.g, 0, fade); setTimeout(() => { if (decks[active] !== od) od.el.pause(); }, fade * 1000 + 100); }
    if (pushHistory && current) history.push(current.id);
    active = 1 - active; current = t; pendingNext = false;
    setMedia(); renderAll();
  }

  function advance(fade) { playTrack(pickNext(), fade); }
  function onTime(el) {
    renderProgress(el);
    if (!pendingNext && el.duration && isFinite(el.duration) && el.duration - el.currentTime < XFADE + 0.3 && lib.length > 1) { pendingNext = true; advance(XFADE); }
  }
  function playing() { return decks[active] && !decks[active].el.paused; }
  async function togglePlay() {
    if (!lib.length) { openSheet(); return; }
    init(); if (!ctx) return;
    if (!current) { advance(0.3); return; }
    const d = decks[active];
    if (d.el.paused) { try { await ctx.resume(); await d.el.play(); ramp(d.g, 1, 0.3); } catch {} }
    else { ramp(d.g, 0, 0.25); setTimeout(() => d.el.pause(), 280); }
  }
  function prev() {
    const d = decks[active];
    if (d && d.el.currentTime > 4) { d.el.currentTime = 0; return; }
    const id = history.pop(); const t = id && byId(id);
    if (t) playTrack(t, 0.4, false); else if (d) d.el.currentTime = 0;
  }

  // voice directions come first: lower the music while the app speaks
  H.on('say', (text) => {
    if (!ctx || !master) return;
    const t = ctx.currentTime, ms = 900 + String(text).length * 65;
    master.gain.cancelScheduledValues(t); master.gain.setTargetAtTime(0.3, t, 0.08);
    clearTimeout(H._duck); H._duck = setTimeout(() => master.gain.setTargetAtTime(1, ctx.currentTime, 0.4), ms);
  });

  function setMedia() {
    if (!('mediaSession' in navigator) || !current) return;
    try {
      navigator.mediaSession.metadata = new MediaMetadata({ title: current.title, artist: current.artist || 'Horizon', album: 'Horizon' });
      navigator.mediaSession.setActionHandler('play', togglePlay); navigator.mediaSession.setActionHandler('pause', togglePlay);
      navigator.mediaSession.setActionHandler('nexttrack', () => advance(1)); navigator.mediaSession.setActionHandler('previoustrack', prev);
    } catch {}
  }

  /* ---------- speed bands ---------- */
  function nextBand(s, cur) {                      // small dead zone at the edges so it never flaps
    if (cur === 'low') return s >= 53 ? (s >= 93 ? 'high' : 'mid') : 'low';
    if (cur === 'mid') return s >= 93 ? 'high' : s < 47 ? 'low' : 'mid';
    return s < 87 ? (s < 47 ? 'low' : 'mid') : 'high';
  }
  let candSince = 0, candBand = null;
  H.on('fix', () => {
    if (state.speed < 8) { candSince = 0; candBand = null; return; }   // stopped at lights: keep the music as it is
    const cand = nextBand(state.speed, bandNow), now = Date.now();
    if (cand === bandNow) { candSince = 0; candBand = null; return; }
    if (cand !== candBand) { candBand = cand; candSince = now; return; } // a different target restarts the 10 s hold
    if (now - candSince >= HOLD_MS) { candSince = 0; candBand = null; switchBand(cand); }
  });
  // how to react when the speed band changes (chosen in the menu):
  //   now    = crossfade straight away, even mid-song
  //   smart  = let the song end, unless more than SMART_WAIT seconds are left
  //   finish = always let the song end; the next song then comes from the new band
  const SMART_WAIT = 60;
  let switchMode = H.store.get('musicSwitch', 'smart');
  if (!['now', 'smart', 'finish'].includes(switchMode)) switchMode = 'smart';
  function switchBand(b) {
    bandNow = b; bag = []; renderStrip();
    if (!auto || !playing()) return;
    if (current && pool(b).some((t) => t.id === current.id)) return;   // this song suits the new speed too
    if (switchMode === 'finish') return;                                // next pick comes from the new band when it ends
    if (switchMode === 'smart') {
      const el = decks[active].el, left = el.duration && isFinite(el.duration) ? el.duration - el.currentTime : 0;
      if (left <= SMART_WAIT) return;                                   // nearly over: just wait
    }
    advance(BAND_FADE);
  }

  const SWITCH_NOTE = {
    now: 'The music crossfades to the new speed\'s playlist as soon as your speed settles, even in the middle of a song.',
    smart: 'Waits for the song to end. If more than a minute is left, it crossfades instead so the music still matches your speed.',
    finish: 'Always lets the current song finish, then picks the next one from the new speed\'s playlist.',
  };
  function renderSwitch() {
    document.querySelectorAll('#mSwitchSeg button').forEach((b) => b.classList.toggle('on', b.dataset.m === switchMode));
    $('#mSwitchNote').textContent = SWITCH_NOTE[switchMode];
  }
  $('#mSwitchSeg').onclick = (e) => {
    const m = e.target.dataset && e.target.dataset.m; if (!m) return;
    switchMode = m; H.store.set('musicSwitch', m); renderSwitch();
  };
  renderSwitch();

  /* ---------- adding songs ---------- */
  const AUDIO_EXT = /\.(mp3|m4a|aac|wav|ogg|oga|opus|flac|webm|weba)$/i;
  function meta(f, band) {
    const base = f.name.replace(/\.[^.]+$/, '').replace(/_/g, ' ').trim(), i = base.indexOf(' - ');
    return { title: i > 0 ? base.slice(i + 3) : base, artist: i > 0 ? base.slice(0, i) : '', band, size: f.size, added: Date.now() };
  }
  async function addFiles(files) {
    const band = selTab === 'all' ? 'any' : selTab; let n = 0, skipped = 0;
    for (const f of files) {
      if (!/^audio\//.test(f.type) && !AUDIO_EXT.test(f.name)) { skipped++; continue; }
      try { await db.add(meta(f, band), f); n++; }
      catch (e) { H.toast && H.toast(/quota/i.test(e && e.name || '') ? 'Not enough space on the phone for more music' : 'Could not save ' + f.name, 5000); break; }
    }
    await reload();
    H.toast && H.toast(n ? `Added ${n} song${n > 1 ? 's' : ''}${skipped ? ` (${skipped} skipped, not audio)` : ''}` : 'No audio files found');
  }
  $('#addBtn').onclick = () => $('#fileIn').click();
  $('#fileIn').addEventListener('change', async (e) => { await addFiles([...e.target.files]); e.target.value = ''; });

  /* ---------- UI ---------- */
  const ICON = {
    play: '<svg viewBox="0 0 24 24" fill="currentColor"><path d="M8 5v14l11-7z"/></svg>',
    pause: '<svg viewBox="0 0 24 24" fill="currentColor"><path d="M7 5h4v14H7zM13 5h4v14h-4z"/></svg>',
    next: '<svg viewBox="0 0 24 24" fill="currentColor"><path d="M6 5l9 7-9 7zM17 5h2v14h-2z"/></svg>',
    prev: '<svg viewBox="0 0 24 24" fill="currentColor"><path d="M18 5l-9 7 9 7zM5 5h2v14H5z"/></svg>',
  };
  const mmss = (s) => (isFinite(s) ? Math.floor(s / 60) + ':' + String(Math.floor(s % 60)).padStart(2, '0') : '0:00');
  const mb = (n) => (n / 1048576).toFixed(n > 1e8 ? 0 : 1);

  function renderStrip() {
    const p = playing();
    $('#miniName').textContent = current ? current.title : (lib.length ? 'Tap play' : 'Add your music');
    $('#miniBand').textContent = (auto ? 'Auto · ' : '') + ASSIGN[bandNow === 'low' ? 'low' : bandNow];
    $('#miniPlay').innerHTML = p ? ICON.pause : ICON.play;
    $('#mPlay').innerHTML = p ? ICON.pause : ICON.play;
    $('#mini').classList.toggle('on', p);
  }
  function renderProgress(el) {
    el = el || (decks[active] && decks[active].el); if (!el) return;
    const d = el.duration, c = el.currentTime;
    $('#mCur').textContent = mmss(c); $('#mDur').textContent = mmss(d);
    $('#mFill').style.width = d && isFinite(d) ? (c / d * 100) + '%' : '0%';
  }
  function renderList() {
    const list = $('#tList'); list.innerHTML = '';
    const rows = selTab === 'all' ? lib : lib.filter((t) => t.band === selTab);
    if (!rows.length) {
      const d = document.createElement('div'); d.className = 'empty';
      d.textContent = selTab === 'all' ? 'No songs yet. Tap Add songs. Songs marked Any speed play at every speed.' : `No songs for ${BANDS[selTab]} yet. Tap Add songs, or change a song's speed tag.`;
      list.appendChild(d); return;
    }
    for (const t of rows) {
      const row = document.createElement('div'); row.className = 'trow' + (current && current.id === t.id ? ' now' : '');
      const name = document.createElement('button'); name.className = 'tname'; name.textContent = t.title;
      if (t.artist) { const s = document.createElement('small'); s.textContent = t.artist; name.appendChild(s); }
      name.onclick = () => playTrack(t, 0.6);
      const tag = document.createElement('button'); tag.className = 'ttag'; tag.textContent = ASSIGN[t.band]; tag.title = 'Tap to change which speed this song plays at';
      tag.onclick = async () => { t.band = CYCLE[(CYCLE.indexOf(t.band) + 1) % CYCLE.length]; await db.put(t); bag = []; renderAll(); };
      const del = document.createElement('button'); del.className = 'tdel'; del.textContent = '✕'; del.setAttribute('aria-label', 'Remove song');
      del.onclick = async () => { await db.del(t.id); if (current && current.id === t.id) { current = null; } await reload(); };
      row.append(name, tag, del); list.appendChild(row);
    }
  }
  async function renderStore() {
    const total = lib.reduce((n, t) => n + (t.size || 0), 0);
    $('#mStore').textContent = lib.length ? `${lib.length} song${lib.length > 1 ? 's' : ''} · ${mb(total)} MB on this device` : 'Songs stay on this device. Nothing is uploaded.';
  }
  function renderTabs() { document.querySelectorAll('#mTabs button').forEach((b) => b.classList.toggle('on', b.dataset.b === selTab)); }
  function renderAll() {
    renderStrip(); renderTabs(); renderList(); renderStore(); renderProgress();
    if (current) { $('#mTitle').textContent = current.title; $('#mSub').textContent = (current.artist ? current.artist + ' · ' : '') + ASSIGN[current.band]; }
    else { $('#mTitle').textContent = lib.length ? 'Ready' : 'No music yet'; $('#mSub').textContent = lib.length ? 'Tap play' : 'Add songs from your phone'; }
    $('#autoBtn').textContent = 'Auto by speed: ' + (auto ? 'On' : 'Off'); $('#autoBtn').classList.toggle('on', auto);
  }

  /* waveform bars (sheet only) */
  const wave = $('#wave');
  for (let i = 0; i < 36; i++) wave.appendChild(document.createElement('i'));
  const bars = [...wave.children], data = new Uint8Array(64);
  let raf = 0;
  function draw() {
    raf = 0; if ($('#msheet').classList.contains('open') === false) return;
    if (analyser && playing()) { analyser.getByteFrequencyData(data); bars.forEach((b, i) => { b.style.height = (8 + data[Math.min(63, Math.floor(i * 1.3) + 1)] / 255 * 52) + 'px'; }); }
    else bars.forEach((b, i) => { b.style.height = (8 + Math.abs(Math.sin(i * 0.5)) * 6) + 'px'; });
    raf = setTimeout(draw, 60);
  }

  const sheet = $('#msheet');
  function openSheet() { $('#sheet').classList.add('hidden'); sheet.classList.add('open'); renderAll(); if (!raf) draw(); }
  function closeSheet() { sheet.classList.remove('open'); }
  $('#mini').addEventListener('click', (e) => { if (e.target.closest('#miniPlay,#miniPrev,#miniNext')) return; openSheet(); });
  $('#mClose').onclick = closeSheet;
  $('#menuBtn').addEventListener('click', closeSheet);
  // tap anywhere outside the player (the map, for example) to close it; Esc works too
  document.addEventListener('pointerdown', (e) => {
    if (sheet.classList.contains('open') && !e.target.closest('#msheet, #mini, #toast')) closeSheet();
  });
  document.addEventListener('keydown', (e) => { if (e.key === 'Escape') closeSheet(); });
  $('#miniPlay').onclick = togglePlay; $('#mPlay').onclick = togglePlay;
  $('#miniNext').onclick = () => lib.length && advance(1); $('#mNext').onclick = () => lib.length && advance(1);
  $('#miniPrev').onclick = prev; $('#mPrev').onclick = prev;
  $('#mBar').onclick = (e) => { const d = decks[active]; if (!d || !d.el.duration) return; const r = e.currentTarget.getBoundingClientRect(); d.el.currentTime = Math.max(0, Math.min(1, (e.clientX - r.left) / r.width)) * d.el.duration; };
  $('#mTabs').onclick = (e) => { const b = e.target.dataset && e.target.dataset.b; if (!b) return; selTab = b; renderAll(); };
  $('#autoBtn').onclick = () => { auto = !auto; H.store.set('musicAuto', auto); renderAll(); };
  $('#clearMusic').onclick = async () => {
    if (!lib.length || !confirm('Delete all saved songs from this device?')) return;
    token++; decks.forEach((d) => { d.el.pause(); }); current = null; history.length = 0; bag = [];
    await db.clear(); await reload(); H.toast && H.toast('Music cleared');
  };
  H.on('start', () => { init(); });

  reload();
  H.music = { reload, mode: () => switchMode, left: () => { const el = decks[active] && decks[active].el; return el && el.duration ? Math.round(el.duration - el.currentTime) : null; }, tracks: () => lib, band: () => bandNow, current: () => current && current.title, playing, play: togglePlay, next: () => advance(1), select: (b) => { selTab = b; renderAll(); } };
})();
