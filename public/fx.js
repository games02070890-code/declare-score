// Declare animations: confetti, emoji drops, shakes, crowns.
const reduce = () => matchMedia("(prefers-reduced-motion: reduce)").matches;
// cap the drawing resolution so confetti stays smooth on modest phones
const dpr = () => Math.min(devicePixelRatio || 1, 1.5);

let canvas = null;
let parts = [];
let running = false;
function ensureCanvas() {
  if (canvas) return canvas;
  canvas = document.createElement("canvas");
  canvas.style.cssText = "position:fixed;inset:0;width:100%;height:100%;pointer-events:none;z-index:50";
  document.body.appendChild(canvas);
  const fit = () => { canvas.width = innerWidth * dpr(); canvas.height = innerHeight * dpr(); };
  fit(); addEventListener("resize", fit);
  return canvas;
}
const COLORS = ["#ffd54a", "#ff5a4e", "#2ecc71", "#4fc3f7", "#ffffff", "#ff8fd1", "#b388ff"];
export function confetti(amount = 140, spread = 1) {
  if (reduce()) return;
  const c = ensureCanvas();
  const W = c.width, d = dpr();
  for (let i = 0; i < amount; i++) {
    parts.push({
      x: W * (0.5 + (Math.random() - 0.5) * 0.9 * spread), y: -20 * d - Math.random() * 200 * d,
      vx: (Math.random() - 0.5) * 6 * d, vy: (2 + Math.random() * 4) * d,
      w: (6 + Math.random() * 6) * d, h: (8 + Math.random() * 8) * d,
      r: Math.random() * 6.28, vr: (Math.random() - 0.5) * 0.3,
      col: COLORS[(Math.random() * COLORS.length) | 0], life: 0,
    });
  }
  if (!running) { running = true; requestAnimationFrame(step); }
}
function step() {
  const c = canvas, g = c.getContext("2d");
  g.clearRect(0, 0, c.width, c.height);
  parts = parts.filter((p) => p.y < c.height + 40 && p.life < 420);
  for (const p of parts) {
    p.life++; p.vy += 0.06 * dpr(); p.vx *= 0.99; p.x += p.vx + Math.sin(p.life / 12) * 0.8; p.y += p.vy; p.r += p.vr;
    g.save(); g.translate(p.x, p.y); g.rotate(p.r); g.fillStyle = p.col;
    g.fillRect(-p.w / 2, -p.h / 2, p.w, p.h * Math.abs(Math.cos(p.life / 9)));
    g.restore();
  }
  if (parts.length) requestAnimationFrame(step);
  else { running = false; g.clearRect(0, 0, c.width, c.height); }
}

// a big emoji that drops onto an element and bounces
export function emojiDrop(target, emoji, ms = 2200) {
  const r = target.getBoundingClientRect();
  const e = document.createElement("div");
  e.textContent = emoji;
  e.style.cssText = `position:fixed;left:${r.left + r.width / 2}px;top:${r.top + r.height / 2}px;font-size:${Math.max(48, Math.min(r.width, 120))}px;z-index:60;pointer-events:none;transform:translate(-50%,-50%);line-height:1`;
  document.body.appendChild(e);
  if (!reduce()) {
    e.animate([
      { transform: "translate(-50%,-260%) scale(.6)", opacity: 0 },
      { transform: "translate(-50%,-50%) scale(1.25)", opacity: 1, offset: 0.35 },
      { transform: "translate(-50%,-62%) scale(.95)", offset: 0.5 },
      { transform: "translate(-50%,-50%) scale(1.05)", offset: 0.65 },
      { transform: "translate(-50%,-50%) scale(1)", opacity: 1, offset: 0.85 },
      { transform: "translate(-50%,-30%) scale(.9)", opacity: 0 },
    ], { duration: ms, easing: "ease-out" });
  }
  setTimeout(() => e.remove(), ms);
}

// tears that fall from an emoji
export function tears(target, ms = 1800) {
  if (reduce()) return;
  const r = target.getBoundingClientRect();
  for (let i = 0; i < 8; i++) {
    const d = document.createElement("div");
    d.textContent = "💧";
    d.style.cssText = `position:fixed;left:${r.left + r.width / 2 + (i % 2 ? 18 : -18)}px;top:${r.top + r.height / 2}px;font-size:18px;z-index:61;pointer-events:none`;
    document.body.appendChild(d);
    d.animate([{ transform: "translate(0,0)", opacity: 1 }, { transform: `translate(${(i % 2 ? 1 : -1) * (10 + i * 3)}px,${90 + i * 10}px)`, opacity: 0 }],
      { duration: 900, delay: 300 + i * 160, fill: "both", easing: "ease-in" });
    setTimeout(() => d.remove(), ms + 600);
  }
}

export function shake(el, ms = 500, px = 8) {
  if (reduce()) return;
  const a = px, b = Math.round(px * 0.6);
  el.animate([{ transform: "translateX(0)" }, { transform: `translateX(-${a}px)` }, { transform: `translateX(${a}px)` }, { transform: `translateX(-${b}px)` }, { transform: `translateX(${b}px)` }, { transform: "translateX(0)" }], { duration: ms });
}
export function pop(el) {
  if (reduce()) return;
  el.animate([{ transform: "scale(1)" }, { transform: "scale(1.35)" }, { transform: "scale(1)" }], { duration: 600, easing: "cubic-bezier(.3,1.6,.5,1)" });
}
export function crown(target) {
  const r = target.getBoundingClientRect();
  const e = document.createElement("div");
  e.textContent = "👑";
  e.style.cssText = `position:fixed;left:${r.left + r.width / 2}px;top:${r.top}px;font-size:40px;z-index:60;pointer-events:none;transform:translate(-50%,-70%)`;
  document.body.appendChild(e);
  if (!reduce()) e.animate([{ transform: "translate(-50%,-260%) rotate(-30deg)", opacity: 0 }, { transform: "translate(-50%,-70%) rotate(8deg)", opacity: 1, offset: 0.6 }, { transform: "translate(-50%,-70%) rotate(0)", opacity: 1 }], { duration: 900, easing: "ease-out", fill: "both" });
  return e;
}
// a card flying from one element to another
export function fly(fromEl, toEl, html, ms = 450) {
  if (reduce() || !fromEl || !toEl) return;
  const a = fromEl.getBoundingClientRect(), b = toEl.getBoundingClientRect();
  const e = document.createElement("div");
  e.innerHTML = html;
  e.style.cssText = `position:fixed;left:${a.left}px;top:${a.top}px;z-index:55;pointer-events:none`;
  document.body.appendChild(e);
  e.animate([{ transform: "translate(0,0) rotate(0)" }, { transform: `translate(${b.left - a.left}px,${b.top - a.top}px) rotate(${(Math.random() - 0.5) * 30}deg)` }], { duration: ms, easing: "cubic-bezier(.2,.8,.3,1)", fill: "forwards" });
  setTimeout(() => e.remove(), ms + 50);
}

// ---------- moments timed to their sounds ----------
const at = (ms, fn) => setTimeout(fn, ms);

// wrong declare, timed to the losing horn (4.4 s):
// "wah" 0.0s, "wah" 0.3s, "wah" 0.6s, long sad note 1.5s to 3.2s, fade to 4.3s
export function wrongDeclareFx(target, onScore) {
  const total = 4400;
  const r = target.getBoundingClientRect();
  const e = document.createElement("div");
  e.textContent = "😭";
  e.style.cssText = `position:fixed;left:${r.left + r.width / 2}px;top:${r.top + r.height / 2}px;font-size:${Math.max(56, Math.min(r.width, 120))}px;z-index:60;pointer-events:none;transform:translate(-50%,-50%);line-height:1`;
  document.body.appendChild(e);
  const k = (ms) => ms / total;
  if (!reduce()) {
    e.animate([
      { offset: 0, transform: "translate(-50%,-240%) scale(.7)", opacity: 0 },
      { offset: k(180), transform: "translate(-50%,-50%) scale(1.15)", opacity: 1 },  // lands on wah 1
      { offset: k(300), transform: "translate(-50%,-50%) scale(.95)" },
      { offset: k(380), transform: "translate(-50%,-56%) scale(1.15)" },               // wah 2
      { offset: k(600), transform: "translate(-50%,-50%) scale(.95)" },
      { offset: k(680), transform: "translate(-50%,-56%) scale(1.2)" },                // wah 3
      { offset: k(1100), transform: "translate(-50%,-50%) scale(1)" },
      { offset: k(1500), transform: "translate(-50%,-50%) scale(1.25) rotate(-6deg)" }, // long note starts
      { offset: k(2300), transform: "translate(-50%,-48%) scale(1.15) rotate(6deg)" },
      { offset: k(3200), transform: "translate(-50%,-44%) scale(1.05) rotate(-4deg)", opacity: 1 },
      { offset: 1, transform: "translate(-50%,-20%) scale(.85)", opacity: 0 },        // fades with the horn
    ], { duration: total, easing: "ease-out", fill: "both" });
    // one small nudge on the long sad note, the emoji does the rest
    at(1500, () => { shake(document.body, 350, 3); tears(target, 2000); });
  }
  at(1500, () => onScore && onScore()); // score turns red on the long note
  at(total, () => e.remove());
}

// right declare, timed to horn (0 to 1.2 s) and crowd (0.35 to 4 s)
export function rightDeclareFx(onScore) {
  onScore && onScore();
  confetti(170);
  [500, 1100, 1700, 2400].forEach((ms, i) => at(ms, () => confetti(60 - i * 10, 1.2)));
}

// game winner, timed to the fanfare: notes until 3.6 s, final chord 3.7 s, crowd to 7 s
export function winnerFx(target) {
  [200, 700, 1200, 1700, 2200, 2700, 3200].forEach((ms) => at(ms, () => confetti(18, 0.5)));
  let c = null;
  at(3600, () => {
    c = crown(target);
    confetti(200, 1.3);
    pop(target);
  });
  at(4400, () => confetti(120, 1.4));
  at(5200, () => confetti(80, 1.4));
  at(7600, () => c && c.remove());
}
