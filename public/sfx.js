// Declare sound effects, made in the browser with Web Audio (no sound files to download).
let ctx = null;
let master = null;
let muted = false;

function ac() {
  if (!ctx) {
    const AC = window.AudioContext || window.webkitAudioContext;
    if (!AC) return null;
    ctx = new AC();
    master = ctx.createGain();
    master.gain.value = 0.9;
    master.connect(ctx.destination);
  }
  if (ctx.state === "suspended") ctx.resume();
  return ctx;
}
// iPhones only allow sound after a tap: unlock on the first touch
export function unlock() { ac(); }
["pointerdown", "touchstart", "keydown"].forEach((e) => window.addEventListener(e, unlock, { once: true, passive: true }));
export function setMuted(m) { muted = m; if (master) master.gain.value = m ? 0 : 0.9; }

let noiseBuf = null;
function noise() {
  const c = ac();
  if (!noiseBuf) {
    noiseBuf = c.createBuffer(1, c.sampleRate * 2, c.sampleRate);
    const d = noiseBuf.getChannelData(0);
    for (let i = 0; i < d.length; i++) d[i] = Math.random() * 2 - 1;
  }
  const s = c.createBufferSource();
  s.buffer = noiseBuf;
  return s;
}
function env(g, t, a, peak, hold, r) {
  g.gain.setValueAtTime(0.0001, t);
  g.gain.exponentialRampToValueAtTime(peak, t + a);
  g.gain.setValueAtTime(peak, t + a + hold);
  g.gain.exponentialRampToValueAtTime(0.0001, t + a + hold + r);
}

// ---------- small sounds ----------
export function flick(delay = 0) {
  const c = ac(); if (!c || muted) return;
  const t = c.currentTime + delay;
  const n = noise(), f = c.createBiquadFilter(), g = c.createGain();
  f.type = "bandpass"; f.frequency.value = 3200; f.Q.value = 0.9;
  n.connect(f).connect(g).connect(master);
  env(g, t, 0.004, 0.5, 0.01, 0.06);
  n.start(t, Math.random()); n.stop(t + 0.1);
}
export function shuffle(count = 7) {
  for (let i = 0; i < count; i++) flick(i * 0.07 + Math.random() * 0.02);
}
export function ding() {
  const c = ac(); if (!c || muted) return;
  const t = c.currentTime;
  [1318.5, 1975.5].forEach((fq, i) => {
    const o = c.createOscillator(), g = c.createGain();
    o.type = "sine"; o.frequency.value = fq;
    o.connect(g).connect(master);
    env(g, t + i * 0.08, 0.005, 0.35, 0.02, 0.6);
    o.start(t + i * 0.08); o.stop(t + i * 0.08 + 0.8);
  });
}
export function chime() {
  const c = ac(); if (!c || muted) return;
  const t = c.currentTime;
  [[880, 0], [1174.7, 0.14]].forEach(([fq, d]) => {
    const o = c.createOscillator(), g = c.createGain();
    o.type = "triangle"; o.frequency.value = fq;
    o.connect(g).connect(master);
    env(g, t + d, 0.01, 0.3, 0.05, 0.5);
    o.start(t + d); o.stop(t + d + 0.7);
  });
}
export function tick() {
  const c = ac(); if (!c || muted) return;
  const t = c.currentTime;
  const o = c.createOscillator(), g = c.createGain();
  o.type = "square"; o.frequency.value = 2400;
  o.connect(g).connect(master);
  env(g, t, 0.001, 0.12, 0.005, 0.03);
  o.start(t); o.stop(t + 0.05);
}

// ---------- big moments ----------
// stadium air horn: a loud, slightly out-of-tune chord
export function airHorn(blasts = [0.55]) {
  const c = ac(); if (!c || muted) return;
  let t = c.currentTime + 0.02;
  for (const len of blasts) {
    const f = c.createBiquadFilter(); f.type = "lowpass"; f.frequency.value = 2600; f.Q.value = 2;
    const g = c.createGain();
    const shaper = c.createWaveShaper();
    const curve = new Float32Array(256);
    for (let i = 0; i < 256; i++) { const x = i / 128 - 1; curve[i] = Math.tanh(x * 2.5); }
    shaper.curve = curve;
    shaper.connect(f).connect(g).connect(master);
    env(g, t, 0.02, 0.45, len, 0.12);
    [233, 236, 293.7, 349.2, 466].forEach((fq) => {
      const o = c.createOscillator();
      o.type = "sawtooth";
      o.frequency.setValueAtTime(fq * 0.94, t);
      o.frequency.exponentialRampToValueAtTime(fq, t + 0.06);
      o.connect(shaper);
      o.start(t); o.stop(t + len + 0.2);
    });
    t += len + 0.12;
  }
}
// baby crying: three wailing "waa" sounds with a shaky voice
export function babyCry() {
  const c = ac(); if (!c || muted) return;
  const start = c.currentTime + 0.02;
  const syll = [[0, 0.7, 520], [0.85, 0.55, 560], [1.55, 1.0, 500]];
  for (const [d, len, base] of syll) {
    const t = start + d;
    const o = c.createOscillator(); o.type = "sawtooth";
    o.frequency.setValueAtTime(base * 0.8, t);
    o.frequency.linearRampToValueAtTime(base * 1.12, t + len * 0.35);
    o.frequency.linearRampToValueAtTime(base * 0.78, t + len);
    const vib = c.createOscillator(), vg = c.createGain();
    vib.frequency.value = 7; vg.gain.value = base * 0.035;
    vib.connect(vg).connect(o.frequency);
    // vocal tract: two formants for an "aaah"
    const f1 = c.createBiquadFilter(); f1.type = "bandpass"; f1.frequency.value = 1100; f1.Q.value = 5;
    const f2 = c.createBiquadFilter(); f2.type = "bandpass"; f2.frequency.value = 2400; f2.Q.value = 6;
    const g = c.createGain();
    o.connect(f1).connect(g); o.connect(f2).connect(g);
    g.connect(master);
    g.gain.setValueAtTime(0.0001, t);
    g.gain.exponentialRampToValueAtTime(1.6, t + 0.08);
    g.gain.setValueAtTime(1.6, t + len * 0.6);
    g.gain.exponentialRampToValueAtTime(0.0001, t + len);
    o.start(t); vib.start(t); o.stop(t + len + 0.05); vib.stop(t + len + 0.05);
    // breath between cries
    const n = noise(), nf = c.createBiquadFilter(), ng = c.createGain();
    nf.type = "highpass"; nf.frequency.value = 2000;
    n.connect(nf).connect(ng).connect(master);
    env(ng, t + len, 0.03, 0.05, 0.05, 0.1);
    n.start(t + len); n.stop(t + len + 0.25);
  }
}
// "wah wah wah waaah" for last place
export function sadTrombone() {
  const c = ac(); if (!c || muted) return;
  const t0 = c.currentTime + 0.02;
  const notes = [[293.7, 0, 0.38], [277.2, 0.42, 0.38], [261.6, 0.84, 0.38], [246.9, 1.26, 1.1]];
  for (const [fq, d, len] of notes) {
    const t = t0 + d;
    const o = c.createOscillator(); o.type = "sawtooth"; o.frequency.value = fq;
    const f = c.createBiquadFilter(); f.type = "lowpass"; f.Q.value = 6;
    f.frequency.setValueAtTime(300, t);
    f.frequency.linearRampToValueAtTime(1400, t + 0.15);
    f.frequency.linearRampToValueAtTime(500, t + len);
    const g = c.createGain();
    o.connect(f).connect(g).connect(master);
    env(g, t, 0.03, 0.35, len - 0.12, 0.09);
    if (len > 1) {
      const v = c.createOscillator(), vg = c.createGain();
      v.frequency.value = 5; vg.gain.value = 6;
      v.connect(vg).connect(o.frequency); v.start(t + 0.3); v.stop(t + len);
    }
    o.start(t); o.stop(t + len + 0.05);
  }
}

// ---------- background music (soft lounge loop, off by default) ----------
let music = null;
export function startMusic() {
  const c = ac(); if (!c || music) return;
  const g = c.createGain(); g.gain.value = 0.06; g.connect(master);
  const chords = [[220, 277.2, 329.6, 415.3], [196, 246.9, 293.7, 370], [174.6, 220, 261.6, 329.6], [196, 246.9, 293.7, 349.2]];
  let i = 0;
  const play = () => {
    const t = c.currentTime;
    for (const fq of chords[i % chords.length]) {
      const o = c.createOscillator(), og = c.createGain();
      o.type = "sine"; o.frequency.value = fq;
      o.connect(og).connect(g);
      env(og, t, 0.4, 0.5, 1.4, 0.6);
      o.start(t); o.stop(t + 2.5);
    }
    i++;
  };
  play();
  music = { g, timer: setInterval(play, 2400) };
}
export function stopMusic() {
  if (!music) return;
  clearInterval(music.timer);
  try { music.g.disconnect(); } catch {}
  music = null;
}
export const vibrate = (p) => { try { navigator.vibrate?.(p); } catch {} };
