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
    // limiter so loud moments never crackle
    const lim = ctx.createDynamicsCompressor();
    lim.threshold.value = -6; lim.knee.value = 4; lim.ratio.value = 12; lim.attack.value = 0.003; lim.release.value = 0.2;
    master.connect(lim).connect(ctx.destination);
  }
  if (ctx.state === "suspended" && ctx.resume) ctx.resume().catch?.(() => {});
  return ctx;
}
// iPhones only allow sound after a tap: unlock on the first touch
export function unlock() { ac(); preload(); }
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
// big stadium-style reverb, generated once
let verb = null;
function reverb() {
  const c = ac();
  if (verb) return verb;
  const len = c.sampleRate * 2.6;
  const ir = c.createBuffer(2, len, c.sampleRate);
  for (let ch = 0; ch < 2; ch++) {
    const d = ir.getChannelData(ch);
    for (let i = 0; i < len; i++) d[i] = (Math.random() * 2 - 1) * Math.pow(1 - i / len, 3.2);
  }
  const conv = c.createConvolver(); conv.buffer = ir;
  const wet = c.createGain(); wet.gain.value = 0.55;
  conv.connect(wet).connect(master);
  verb = conv;
  return verb;
}
function drive(amount = 4) {
  const c = ac();
  const sh = c.createWaveShaper();
  const curve = new Float32Array(1024);
  for (let i = 0; i < 1024; i++) { const x = i / 512 - 1; curve[i] = Math.tanh(x * amount); }
  sh.curve = curve; sh.oversample = "4x";
  return sh;
}
// stadium air horn: one loud brassy blast with a long echo
export function airHorn(blasts = [0.9]) {
  const c = ac(); if (!c || muted) return;
  let t = c.currentTime + 0.02;
  const rv = reverb();
  for (const len of blasts) {
    const sh = drive(6);
    const body = c.createBiquadFilter(); body.type = "peaking"; body.frequency.value = 900; body.Q.value = 1.2; body.gain.value = 9;
    const lp = c.createBiquadFilter(); lp.type = "lowpass"; lp.frequency.value = 3800;
    const g = c.createGain();
    sh.connect(body).connect(lp).connect(g);
    g.connect(master); g.connect(rv);
    g.gain.setValueAtTime(0.0001, t);
    g.gain.exponentialRampToValueAtTime(0.32, t + 0.03);
    g.gain.setValueAtTime(0.32, t + len);
    g.gain.exponentialRampToValueAtTime(0.0001, t + len + 0.18);
    // two reeds slightly apart give the classic "BWAAA" beat
    [[466.2, 1], [470.5, 1], [233.1, 0.7], [699, 0.35]].forEach(([fq, lvl]) => {
      const o = c.createOscillator(), og = c.createGain();
      o.type = "sawtooth";
      o.frequency.setValueAtTime(fq * 0.88, t);
      o.frequency.exponentialRampToValueAtTime(fq, t + 0.05);
      o.frequency.setValueAtTime(fq, t + len - 0.05);
      o.frequency.exponentialRampToValueAtTime(fq * 0.94, t + len + 0.15);
      og.gain.value = lvl;
      o.connect(og).connect(sh);
      o.start(t); o.stop(t + len + 0.25);
    });
    t += len + 0.16;
  }
  return t - c.currentTime;
}
// a crowd clapping and cheering in a stadium
export function applause(seconds = 3, density = 26) {
  const c = ac(); if (!c || muted) return;
  const t0 = c.currentTime + 0.05;
  const rv = reverb();
  const bus = c.createGain(); bus.gain.value = 0.9;
  bus.connect(master); bus.connect(rv);
  // overall swell and fade
  bus.gain.setValueAtTime(0.0001, t0);
  bus.gain.exponentialRampToValueAtTime(0.9, t0 + 0.3);
  bus.gain.setValueAtTime(0.9, t0 + seconds * 0.6);
  bus.gain.exponentialRampToValueAtTime(0.0001, t0 + seconds);
  const n = Math.round(seconds * density);
  for (let i = 0; i < n; i++) {
    const t = t0 + Math.random() * seconds;
    const src = noise(), bp = c.createBiquadFilter(), g = c.createGain(), pan = c.createStereoPanner ? c.createStereoPanner() : null;
    bp.type = "bandpass"; bp.frequency.value = 900 + Math.random() * 1600; bp.Q.value = 1.4;
    src.connect(bp).connect(g);
    if (pan) { pan.pan.value = Math.random() * 1.6 - 0.8; g.connect(pan).connect(bus); } else g.connect(bus);
    env(g, t, 0.002, 0.25 + Math.random() * 0.35, 0.004, 0.05 + Math.random() * 0.04);
    src.start(t, Math.random() * 1.5); src.stop(t + 0.12);
  }
  // crowd "woo" underneath
  const crowd = noise(), f = c.createBiquadFilter(), cg = c.createGain();
  f.type = "bandpass"; f.frequency.value = 650; f.Q.value = 0.7;
  crowd.loop = true;
  crowd.connect(f).connect(cg).connect(bus);
  cg.gain.setValueAtTime(0.0001, t0);
  cg.gain.exponentialRampToValueAtTime(0.22, t0 + 0.5);
  cg.gain.exponentialRampToValueAtTime(0.0001, t0 + seconds);
  crowd.start(t0); crowd.stop(t0 + seconds + 0.1);
}
// ---------- recorded sounds (Pixabay, mixed for Declare) ----------
const FILES = { right: "/sounds/right-declare.mp3", winner: "/sounds/game-winner.mp3?v=2", wrong: "/sounds/wrong-declare.mp3" };
const buffers = {};
let preloading = null;
export function preload() {
  const c = ac(); if (!c || preloading) return preloading;
  preloading = Promise.all(Object.entries(FILES).map(async ([k, url]) => {
    try {
      const data = await (await fetch(url)).arrayBuffer();
      buffers[k] = await new Promise((res, rej) => c.decodeAudioData(data, res, rej));
    } catch {}
  }));
  return preloading;
}
function playBuffer(k) {
  const c = ac(); if (!c || muted || !buffers[k]) return false;
  const src = c.createBufferSource(); src.buffer = buffers[k];
  src.connect(master); src.start();
  return true;
}
// right declare: stadium air horn, then the crowd cheers and claps
export function rightDeclare() {
  if (playBuffer("right")) return;
  if (preloading && !buffers.right) { preloading.then(() => playBuffer("right") || rightDeclareSynth()); return; }
  rightDeclareSynth();
}
function rightDeclareSynth() {
  airHorn([0.9]);
  setTimeout(() => applause(3.2, 28), 250);
}
// wrong declare: losing horn (falls back to the generated baby cry)
export function wrongDeclare() {
  if (playBuffer("wrong")) return;
  if (preloading && !buffers.wrong) { preloading.then(() => playBuffer("wrong") || babyCry()); return; }
  babyCry();
}
// game winner: victory fanfare with the crowd
export function gameWinner() {
  if (playBuffer("winner")) return;
  if (preloading && !buffers.winner) { preloading.then(() => playBuffer("winner") || gameWinnerSynth()); return; }
  gameWinnerSynth();
}
function gameWinnerSynth() {
  airHorn([0.3, 0.3, 1.3]);
  setTimeout(() => applause(5.5, 40), 400);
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

// ---------- background music: party track (Pixabay), looped, off by default ----------
let music = null;
export function startMusic(volume = 0.35) {
  const c = ac(); if (!c || music) return;
  const el = new Audio("/sounds/party-music.mp3");
  el.loop = true; el.preload = "auto"; el.crossOrigin = "anonymous"; el.setAttribute("playsinline", "");
  let gain = null;
  try {
    const srcNode = c.createMediaElementSource(el);
    gain = c.createGain(); gain.gain.value = volume;
    srcNode.connect(gain).connect(master);
  } catch { el.volume = volume; }
  music = { el, gain, volume };
  if (ducked) duck(true);
  // if the browser blocks it (no tap yet), allow a retry on the next tap
  el.play().catch(() => { if (music && music.el === el) music = null; });
}
export function stopMusic() {
  if (!music) return;
  const { el, gain } = music;
  music = null;
  try {
    if (gain) { gain.gain.setTargetAtTime(0, ctx.currentTime, 0.15); setTimeout(() => el.pause(), 700); }
    else el.pause();
  } catch { el.pause(); }
}
export const musicOn = () => !!music;
// music goes quiet while somebody is talking
let ducked = false;
export function duck(on) {
  ducked = on;
  if (!music) return;
  const v = on ? music.volume * 0.06 : music.volume;
  if (music.gain) music.gain.gain.setTargetAtTime(v, ctx.currentTime, on ? 0.08 : 0.5); else music.el.volume = v;
}
export const vibrate = (p) => { try { navigator.vibrate?.(p); } catch {} };
