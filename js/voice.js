/* Horizon: voice + chimes. Uses the phone's built-in speech, so it works with no signal. */
(() => {
  'use strict';
  const H = window.Horizon;
  const synth = window.speechSynthesis;
  let ctx = null, lastAlert = 0;

  H.say = (text, { interrupt = false } = {}) => {
    H.lastSay = text; H.log('say: ' + text);
    if (H.state.muted || !synth) return;
    H.emit('say', text); // lets the music player lower its volume while we speak
    if (interrupt) synth.cancel();
    const u = new SpeechSynthesisUtterance(text);
    u.lang = 'en-US'; u.rate = 1.02;
    synth.speak(u);
  };

  H.beep = (freq = 880, ms = 150) => {
    if (H.state.muted) return;
    try {
      ctx = ctx || new AudioContext();
      const o = ctx.createOscillator(), g = ctx.createGain();
      o.frequency.value = freq; g.gain.value = 0.15;
      o.connect(g); g.connect(ctx.destination);
      o.start(); o.stop(ctx.currentTime + ms / 1000);
    } catch {}
  };

  // browsers only allow sound after a tap, so unlock on "Start ride"
  H.on('start', () => {
    try { ctx = ctx || new AudioContext(); ctx.resume(); if (synth) synth.speak(new SpeechSynthesisUtterance('')); } catch {}
  });
  H.on('mute', (m) => { if (m && synth) synth.cancel(); });

  // spoken overspeed alert (at most once every 20 s)
  H.on('alert', ({ level, limit }) => {
    if (level === 'none' || limit == null) return;
    const now = Date.now();
    if (now - lastAlert < 20000) return;
    lastAlert = now;
    H.beep(level === 'danger' ? 1100 : 880, 180);
    H.say(level === 'danger' ? `Slow down. The limit is ${limit}.` : `You are over the limit of ${limit}.`, { interrupt: true });
  });
})();
