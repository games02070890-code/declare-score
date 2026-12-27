import { classifyDiscard, handValue, rankLabel, SUIT_SYMBOL, cardText } from "/online-rules.js";
import { FACE } from "/faces.js";
import * as sfx from "/sfx.js?v=8";
import * as fx from "/fx.js?v=4";
import { createVoice } from "/voice.js?v=1";

const $ = (id) => document.getElementById(id);
const STORE = "declare.online";
const NAME = "declare.name";
const load = (k) => { try { return JSON.parse(localStorage.getItem(k)); } catch { return null; } };
const store = (k, v) => { try { v == null ? localStorage.removeItem(k) : localStorage.setItem(k, JSON.stringify(v)); } catch {} };
const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));

let session = load(STORE); // { code, playerId, token }
let S = null; // state from the server
let ws = null;
let retry = 0;
let mode = null; // "peek" | "join" | "play"
let pendingName = null;
let offset = 0; // server clock - local clock
let selected = new Set();
let vibrated = false;
let lastTickSec = null;
let newCardIds = new Set();

// ---------- sound ----------
const SOUND = "declare.sound";
let soundMode = load(SOUND) || "all"; // music plays from the start unless the player turned it off
function applySound() {
  sfx.setMuted(soundMode === "off");
  if (soundMode === "all") sfx.startMusic(0.3); else sfx.stopMusic();
  const icon = soundMode === "all" ? "🔊" : soundMode === "fx" ? "🔈" : "🔇";
  document.querySelectorAll(".pill.snd").forEach((b) => (b.textContent = icon));
  document.querySelectorAll("[data-snd]").forEach((b) => b.classList.toggle("on", b.dataset.snd === soundMode));
}
function setSound(m) { soundMode = m; store(SOUND, m); applySound(); }
document.querySelectorAll(".pill.snd").forEach((b) => (b.onclick = () => setSound(soundMode === "fx" ? "all" : soundMode === "all" ? "off" : "fx")));
document.querySelectorAll("[data-snd]").forEach((b) => (b.onclick = () => setSound(b.dataset.snd)));
// load sounds and music after the screen is up, so opening the app stays quick
const idle = (fn, ms) => (window.requestIdleCallback ? requestIdleCallback(fn, { timeout: ms }) : setTimeout(fn, ms));
sfx.setMuted(soundMode === "off");
idle(() => { sfx.preload(); applySound(); }, 1200);
// phones may block sound until the first tap on this page: start it then
const kick = () => { sfx.unlock(); voice.unlock(); if (soundMode === "all") sfx.startMusic(0.3); };
["pointerdown", "touchend", "keydown"].forEach((e) => window.addEventListener(e, kick, { passive: true }));

// ---------- voice ----------
const VOICE = "declare.voice";
const voiceCalls = new Map();
let voiceRid = 0;
const voice = createVoice({
  call(op, data = {}) {
    return new Promise((resolve, reject) => {
      if (!ws || ws.readyState !== 1) return reject(new Error("offline"));
      const rid = ++voiceRid;
      voiceCalls.set(rid, { resolve, reject });
      setTimeout(() => { if (voiceCalls.delete(rid)) reject(new Error("timeout")); }, 25000);
      ws.send(JSON.stringify({ ...data, type: "voice", op, rid }));
    });
  },
  onChange: () => paintVoice(),
  onProblem: (t) => toast(t, 4500),
});
window.__voice = voice;
let hiddenAt = 0;
document.addEventListener("visibilitychange", () => {
  if (document.visibilityState === "hidden") { hiddenAt = Date.now(); voice.release(); }
  else if (hiddenAt && Date.now() - hiddenAt > 15000 && S?.me) voice.resync(); // the phone paused it while away
});
for (const id of ["ptt", "ptt2"]) {
  const b = $(id);
  b.addEventListener("pointerdown", (e) => { if (e.button) return; e.preventDefault(); voice.hold(); });
  b.addEventListener("contextmenu", (e) => e.preventDefault());
  b.addEventListener("keydown", (e) => { if ((e.key === " " || e.key === "Enter") && !e.repeat) { e.preventDefault(); voice.hold(); } });
  b.addEventListener("keyup", (e) => { if (e.key === " " || e.key === "Enter") voice.release(); });
}
for (const e of ["pointerup", "pointercancel", "touchend", "touchcancel", "blur"]) window.addEventListener(e, () => voice.release());

const MIC_OFF = `<span class="moff"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round"><rect x="9" y="3" width="6" height="11" rx="3" fill="currentColor"/><path d="M5 11a7 7 0 0 0 14 0M12 18v3M4 3l16 18"/></svg></span>`;
function paintVoice() {
  if (!S) return;
  const on = voice.on && !!S.me, talk = on ? voice.talking() : [];
  const mutedMe = on && voice.hostMuted(S.me);
  for (const id of ["ptt", "ptt2"]) {
    $(id).classList.toggle("hidden", !on);
    $(id).className = `ptt ${on ? "" : "hidden"} ${voice.status === "talking" ? "live" : voice.status === "connecting" ? "wait" : ""} ${mutedMe ? "off" : ""}`;
    $(id).querySelector("span").textContent = mutedMe ? "Muted by host" : voice.status === "talking" ? "Talking…" : voice.status === "connecting" ? "Connecting…" : "Hold to talk";
  }
  document.querySelectorAll("#t-opps .opp").forEach((el) => {
    const pid = el.dataset.pid;
    el.classList.toggle("talk", talk.includes(pid));
    el.querySelectorAll(".wave,.moff").forEach((x) => x.remove());
    if (talk.includes(pid)) el.insertAdjacentHTML("beforeend", `<span class="wave"><i></i><i></i><i></i><i></i></span>`);
    else if (on && (voice.isQuiet(pid) || voice.hostMuted(pid))) el.insertAdjacentHTML("beforeend", MIC_OFF);
  });
  const names = talk.map(nameOf);
  const line = voice.status === "talking" ? "Everyone can hear you. Let go to stop."
    : names.length ? `🔊 ${names.length > 2 ? `${names.length} people are` : `${names.join(" and ")} ${names.length > 1 ? "are" : "is"}`} talking` : "";
  const say = $("t-say");
  say.textContent = line;
  say.classList.toggle("hidden", !line);
  if (line && !$("s-table").classList.contains("hidden")) { // on a full screen the glowing tile is enough
    const a = say.getBoundingClientRect(), hit = (el) => { const b = el.getBoundingClientRect(); return a.top < b.bottom && a.bottom > b.top && a.left < b.right && a.right > b.left; };
    if (hit($("t-msg")) || hit(document.querySelector("#s-table .piles"))) say.classList.add("hidden");
  }
  $("r-ptt-row").classList.toggle("hidden", !on);
  $("r-say").textContent = names.length ? line : "";
  sfx.duck(on && (talk.length > 0 || voice.status !== "idle"));
  $("m-voice").classList.toggle("hidden", !voice.available);
  document.querySelectorAll("[data-voice]").forEach((b) => b.classList.toggle("on", (b.dataset.voice === "1") === voice.on));
  if (!$("sh-voice").classList.contains("hidden")) paintVoiceSheet();
}
document.querySelectorAll("[data-voice]").forEach((b) => (b.onclick = () => { store(VOICE, b.dataset.voice === "1" ? "on" : "off"); voice.setOn(b.dataset.voice === "1"); }));
let voicePid = null;
function paintVoiceSheet() {
  $("v-name").textContent = nameOf(voicePid);
  $("v-me-sub").textContent = `Only you stop hearing ${nameOf(voicePid)}`;
  $("v-me").querySelector(".tg").classList.toggle("on", voice.isQuiet(voicePid));
  $("v-all").classList.toggle("hidden", !isHost());
  $("v-all").querySelector(".tg").classList.toggle("on", voice.hostMuted(voicePid));
}
$("t-opps").addEventListener("click", (e) => {
  const pid = e.target.closest(".opp")?.dataset.pid;
  if (!pid || !voice.on || S.players.find((p) => p.id === pid)?.left) return;
  voicePid = pid;
  $("sh-voice").classList.remove("hidden");
  paintVoiceSheet();
});
$("v-me").onclick = () => voice.toggleQuiet(voicePid);
$("v-all").onclick = () => send({ type: "voice", op: "hostMute", pid: voicePid, on: !voice.hostMuted(voicePid) });

// ---------- screens ----------
const SCREENS = ["s-create", "s-invite", "s-lobby", "s-table", "s-result"];
function show(id) {
  for (const s of SCREENS) $(s).classList.toggle("hidden", s !== id);
}
function toast(t, ms = 3000) {
  const el = $("toast");
  el.textContent = t;
  el.classList.remove("hidden");
  clearTimeout(toast.t);
  toast.t = setTimeout(() => el.classList.add("hidden"), ms);
}
document.querySelectorAll(".sheet").forEach((sh) => {
  sh.addEventListener("click", (e) => { if (e.target === sh || e.target.hasAttribute("data-close")) sh.classList.add("hidden"); });
});

// ---------- cards ----------
const RED = { H: 1, D: 1 };
function cardHtml(c, extra = "") {
  const face = FACE[rankLabel(c.r)];
  const col = RED[c.s] ? "#c62828" : "#111";
  const corner = `<div class="c">${rankLabel(c.r)}<em>${SUIT_SYMBOL[c.s]}</em></div>`;
  // face cards: same rank + suit corner as number cards, figure in the middle (its own letter removed)
  const inner = face
    ? corner + face.replace(/<text[\s\S]*?<\/text>/, "").replace("<svg", `<svg style="color:${col}"`)
    : corner + SUIT_SYMBOL[c.s];
  return `<div class="card ${RED[c.s] ? "red" : ""} ${face ? "face" : ""} ${extra}" data-id="${c.id}">${inner}</div>`;
}

// ---------- start up ----------
const params = new URLSearchParams(location.search);
const joinCode = (params.get("join") || "").toUpperCase().replace(/[^A-Z0-9]/g, "");
$("c-name").value = load(NAME) || "";
$("inv-name").value = load(NAME) || "";
if (joinCode) {
  history.replaceState(null, "", "/online");
  if (session && session.code === joinCode) { mode = "play"; connect(joinCode); }
  else { mode = "peek"; show("s-invite"); $("inv-card").innerHTML = `<div class="dim">Loading game ${esc(joinCode)}…</div>`; connect(joinCode); }
} else if (session && !params.has("new")) {
  mode = "play";
  connect(session.code);
} else {
  show("s-create");
}

// ---------- create ----------
$("btn-create").addEventListener("click", async () => {
  const hostName = $("c-name").value.trim();
  if (!hostName) return toast("Enter your name");
  store(NAME, hostName);
  $("btn-create").disabled = true;
  try {
    const res = await fetch("/api/online/create", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ hostName, gameName: $("c-game").value.trim(), rounds: $("c-rounds").value, turnSeconds: $("c-turn").value, penalty: $("c-penalty").value }),
    });
    const d = await res.json();
    if (!res.ok || !d.code) throw new Error(d.error || "The app is still updating. Wait a minute and try again.");
    session = { code: d.code, playerId: d.playerId, token: d.token };
    store(STORE, session);
    mode = "play";
    connect(d.code);
  } catch (e) { toast(e.message); }
  finally { $("btn-create").disabled = false; }
});

// ---------- join ----------
$("btn-join").addEventListener("click", () => {
  const name = $("inv-name").value.trim();
  if (!name) return toast("Enter your name");
  store(NAME, name);
  pendingName = name;
  mode = "join";
  if (ws && ws.readyState === 1) ws.send(JSON.stringify({ type: "join", name }));
  else connect(joinCode || S?.code);
});

// ---------- connection ----------
function connect(code) {
  voice.reset(); // voice belongs to this connection, it is set up again after reconnecting
  for (const [, p] of voiceCalls) p.reject(new Error("closed"));
  voiceCalls.clear();
  if (ws) { ws.onclose = null; try { ws.close(); } catch {} }
  const proto = location.protocol === "https:" ? "wss" : "ws";
  ws = new WebSocket(`${proto}://${location.host}/api/online/${code}/ws`);
  ws.onopen = () => {
    retry = 0;
    $("conn").classList.add("hidden");
    if (mode === "join" && pendingName) ws.send(JSON.stringify({ type: "join", name: pendingName }));
    else if (mode === "ask") ws.send(JSON.stringify({ type: "join", name: pendingName || load(NAME) || "Player" }));
    else if (mode === "play" && session) ws.send(JSON.stringify({ type: "rejoin", playerId: session.playerId, token: session.token }));
    else ws.send(JSON.stringify({ type: "peek" }));
  };
  ws.onmessage = (e) => {
    const m = JSON.parse(e.data);
    if (m.type === "joined") {
      session = { code: m.code, playerId: m.playerId, token: m.token };
      store(STORE, session);
      mode = "play";
      pendingName = null;
      $("sh-pick").classList.add("hidden");
      try { history.replaceState(null, "", `/online?join=${m.code}`); } catch {}
    } else if (m.type === "needApproval") {
      showPick(m);
    } else if (m.type === "waiting") {
      $("pk-choose").classList.add("hidden");
      $("pk-wait").classList.remove("hidden");
      $("pk-wait-text").textContent = `${m.name}, the host has been asked to let you in. Keep this page open.`;
    } else if (m.type === "denied") {
      $("sh-pick").classList.add("hidden");
      mode = "peek";
      toast("The host didn't let you in");
    } else if (m.type === "state") {
      const prev = S;
      S = m.state;
      offset = S.serverNow - Date.now();
      render();
      voice.update(S.voice, S.me);
      try { moments(prev, S); } catch (err) { console.warn(err); }
    } else if (m.type === "voice") {
      if (S) S.voice = m.voice;
      voice.update(m.voice, S?.me);
    } else if (m.type === "voiceRes") {
      const p = voiceCalls.get(m.rid);
      voiceCalls.delete(m.rid);
      if (p) m.ok ? p.resolve(m) : p.reject(Object.assign(new Error(m.error), { name: m.refused ? "Refused" : "Error" }));
    } else if (m.type === "pong") {
      offset = m.serverNow - Date.now();
    } else if (m.type === "error") {
      toast(m.error);
      if (mode === "join") mode = "peek";
      selected.clear();
      if (S) render();
    } else if (m.type === "kicked") {
      toast("You are no longer in this game");
      goHome();
    }
  };
  ws.onclose = () => {
    if (!S && mode !== "play") {
      if (mode === "peek") $("inv-card").innerHTML = `<div class="gn">Game not found</div><div class="dim">Check the link or ask for a new one.</div>`;
      $("inv-name-wrap").classList.add("hidden");
      $("btn-join").classList.add("hidden");
      return;
    }
    $("conn").classList.remove("hidden");
    retry = Math.min(retry + 1, 6);
    setTimeout(() => connect(session?.code || S?.code || joinCode), 500 * retry);
  };
}
setInterval(() => { if (ws && ws.readyState === 1) ws.send('{"type":"ping"}'); }, 5000);
document.addEventListener("visibilitychange", () => {
  if (document.visibilityState === "visible" && (session || S) && (!ws || ws.readyState > 1)) connect(session?.code || S.code);
});
const send = (o) => { if (ws && ws.readyState === 1) ws.send(JSON.stringify(o)); else toast("Not connected, trying again…"); };

function goHome() {
  store(STORE, null);
  session = null;
  if (ws) { ws.onclose = null; try { ws.close(); } catch {} }
  location.href = "/";
}
document.querySelectorAll(".btn-leave").forEach((b) => b.addEventListener("click", () => {
  if (!session) return goHome();
  const msg = S && S.status !== "lobby" && S.status !== "finished"
    ? "Leave this game? You will be removed and your score so far is kept."
    : "Leave this game?";
  if (!confirm(msg)) return;
  send({ type: "leave" });
  setTimeout(goHome, 150);
}));

// ---------- helpers ----------
const now = () => Date.now() + offset;
const P = (id) => S.players.find((p) => p.id === id);
const nameOf = (id) => P(id)?.name || "?";
const me = () => (S && S.me ? P(S.me) : null);
const isHost = () => S && S.me && S.hostId === S.me;
const shareUrl = () => `${location.origin}/online?join=${S.code}`;
const ord = (n) => n + (n % 10 === 1 && n % 100 !== 11 ? "st" : n % 10 === 2 && n % 100 !== 12 ? "nd" : n % 10 === 3 && n % 100 !== 13 ? "rd" : "th");

function share() {
  const text = `Join my Declare game "${S.name}": ${shareUrl()}`;
  location.href = `https://wa.me/?text=${encodeURIComponent(text)}`;
}
async function copyLink() {
  try { await navigator.clipboard.writeText(shareUrl()); toast("Link copied"); } catch { toast(shareUrl(), 6000); }
}
$("btn-wa").onclick = share; $("m-wa").onclick = share;
$("btn-copy").onclick = copyLink; $("m-copy").onclick = copyLink;

// ---------- late joining / coming back ----------
function showPick(m) {
  mode = "ask";
  $("pk-choose").classList.remove("hidden");
  $("pk-wait").classList.add("hidden");
  $("pk-name").value = pendingName || load(NAME) || "";
  $("pk-list").innerHTML = m.players.map((p) => `<div class="pl"><span class="nm">${esc(p.name)}${p.left ? ' <span class="dim small">left</span>' : ""}</span><button class="btn small light" data-claim="${p.id}">That's me</button></div>`).join("");
  $("pk-list").querySelectorAll("[data-claim]").forEach((b) => (b.onclick = () => send({ type: "request", claim: b.dataset.claim })));
  $("sh-pick").classList.remove("hidden");
}
$("pk-new").onclick = () => {
  const name = $("pk-name").value.trim();
  if (!name) return toast("Enter your name");
  store(NAME, name);
  send({ type: "request", name });
};
$("pk-cancel").onclick = () => { $("sh-pick").classList.add("hidden"); location.href = "/"; };

let apReq = null;
function renderApprovals() {
  const req = isHost() ? (S.requests || [])[0] : null;
  $("sh-approve").classList.toggle("hidden", !req);
  if (!req) { apReq = null; return; }
  if (apReq === req.id) return;
  apReq = req.id;
  const back = !!req.claim;
  const wasLeft = back && P(req.claim)?.left;
  $("ap-title").textContent = back ? `${req.name} wants to come back` : `${req.name} wants to join`;
  $("ap-text").textContent = back
    ? (wasLeft ? "They left earlier. Their score is kept and they play from the next deal." : "They are reconnecting from a new phone or browser. The old one will be signed out.")
    : `They play from round ${(S.round?.n || S.results.length) + 1}.`;
  const between = S.status === "finished";
  if (!back && between) $("ap-text").textContent = "They join the next game, starting at 0 like everyone else.";
  $("ap-start-wrap").classList.toggle("hidden", back || between);
  $("ap-start-hint").classList.toggle("hidden", back || between);
  $("ap-start").value = S.highest || 0;
  $("ap-start-hint").textContent = `Filled in with the highest total in the game (${S.highest || 0}). Lower it to help them catch up.`;
}
$("ap-yes").onclick = () => { if (apReq) { send({ type: "approve", reqId: apReq, start: Number($("ap-start").value) || 0 }); $("sh-approve").classList.add("hidden"); } };
$("ap-no").onclick = () => { if (apReq) { send({ type: "deny", reqId: apReq }); $("sh-approve").classList.add("hidden"); } };
$("m-unstart").onclick = () => {
  if (confirm("Go back to the waiting room? The cards dealt for round 1 are thrown in and more players can join.")) { send({ type: "unstart" }); $("sh-menu").classList.add("hidden"); }
};

// ---------- render ----------
function render() {
  if (!S) return;
  if (!S.me) return renderInvite();
  if (S.status === "lobby") renderLobby();
  else if (S.status === "playing") renderTable();
  else renderResult();
  renderMenu();
  renderApprovals();
  refreshInstall();
}

function settingsChips() {
  const st = S.settings;
  const n = S.players.filter((p) => !p.left).length;
  return `<span class="chip">${st.rounds} rounds</span><span class="chip">${st.turnSeconds}s turns</span><span class="chip">Wrong declare ${st.penalty}</span><span class="chip">${n > 6 ? "2 packs" : "1 pack"}</span>`;
}

function renderInvite() {
  show("s-invite");
  const host = P(S.hostId);
  const ps = S.players.filter((p) => !p.left);
  $("inv-name-wrap").classList.remove("hidden"); $("btn-join").classList.remove("hidden");
  if (S.status !== "lobby") {
    $("inv-card").innerHTML = `<div class="gn">${esc(S.name)}</div><div class="dim">This game has already started. Were you playing, or want to join? Enter your name and the host will be asked to let you in.</div>`;
    $("btn-join").textContent = "Join or rejoin";
    return;
  }
  $("btn-join").textContent = "Join game";
  $("inv-card").innerHTML = `<div class="dim">${esc(host ? host.name : "A friend")} invited you to play</div>
    <div class="gn">${esc(S.name)}</div>
    <div class="avs">${ps.map((p) => `<div class="av">${esc(p.name[0].toUpperCase())}</div>`).join("")}</div>
    <div class="dim small">${ps.length} of 8 players in · waiting to start</div>
    <div class="chips">${settingsChips()}</div>`;
}

function renderLobby() {
  show("s-lobby");
  $("l-title").textContent = `${S.name} · waiting room`;
  $("l-code").textContent = S.code;
  $("l-chips").innerHTML = settingsChips();
  const ps = S.players.filter((p) => !p.left);
  $("l-players").innerHTML = ps.map((p) => `<div class="pl"><div class="av">${esc(p.name[0].toUpperCase())}</div><span class="nm">${esc(p.name)}</span>
    ${p.id === S.hostId ? "<em>host</em>" : ""}${p.id === S.me ? "<em>you</em>" : ""}
    ${isHost() && p.id !== S.me ? `<button class="btn small outline" data-kick="${p.id}">Remove</button>` : ""}
    <i class="d ${p.net}"></i></div>`).join("") +
    (ps.length < 8 ? `<div class="pl" style="opacity:.5"><div class="av">+</div><span class="nm">Waiting for players…</span></div>` : "");
  $("l-players").querySelectorAll("[data-kick]").forEach((b) => (b.onclick = () => { if (confirm(`Remove ${nameOf(b.dataset.kick)}?`)) send({ type: "kick", playerId: b.dataset.kick }); }));
  $("btn-start").classList.toggle("hidden", !isHost());
  $("btn-start").textContent = ps.length < 2 ? "Waiting for at least 2 players" : `Start game (${ps.length} players)`;
  $("btn-start").disabled = ps.length < 2;
  $("l-wait").classList.toggle("hidden", isHost());
}
$("btn-start").onclick = () => send({ type: "start" });

// ----- table -----
function ring(frac, color) {
  const c = 2 * Math.PI * 20;
  return `<svg viewBox="0 0 44 44"><circle cx="22" cy="22" r="20" fill="none" stroke="rgba(255,255,255,.18)" stroke-width="4"/>${frac > 0 ? `<circle cx="22" cy="22" r="20" fill="none" stroke="${color}" stroke-width="4" stroke-linecap="round" stroke-dasharray="${c * frac} ${c}"/>` : ""}</svg>`;
}

function renderTable() {
  show("s-table");
  const R = S.round;
  const myTurn = R.turnPid === S.me;
  const turnName = nameOf(R.turnPid);
  $("t-name").textContent = S.name;
  $("t-sub").textContent = `Round ${R.n} of ${S.settings.rounds} · code ${S.code}`;

  // opponents in turn order, starting after me
  const order = R.order.filter((id) => id !== S.me);
  const myIdx = R.order.indexOf(S.me);
  if (myIdx >= 0) { order.length = 0; for (let i = 1; i < R.order.length; i++) order.push(R.order[(myIdx + i) % R.order.length]); }
  // up to 4 opponents: one row of tall tiles. 5 to 7: compact tiles, everyone visible without scrolling
  $("t-opps").className = `opps ${order.length > 4 ? "crowd" : ""} n${order.length}`;
  $("t-opps").innerHTML = order.map((id) => {
    const p = P(id);
    const turn = id === R.turnPid;
    const netIcon = p.net === "on" ? "✓" : p.net === "off" ? "✕" : "!";
    let st = "";
    if (p.left) st = `<div class="st bad">left</div>`;
    else if (turn) st = `<div class="st" data-countdown>${Math.max(0, Math.ceil((R.turnEndsAt - now()) / 1000))}s</div>`;
    else if (p.net === "off") st = `<div class="st bad">offline</div>`;
    else if (p.net === "weak") st = `<div class="st warn">reconnecting</div>`;
    else if (p.away) st = `<div class="st warn">away</div>`;
    else st = `<div class="st"></div>`;
    return `<div class="opp ${turn ? "turn" : ""} ${p.left ? "left" : ""}" data-pid="${id}"><span class="net ${p.left ? "off" : p.net}">${p.left ? "✕" : netIcon}</span>
      <div class="ring">${ring(0)}<div class="av">${esc(p.name[0].toUpperCase())}</div></div>
      <div class="nm">${esc(p.name)}</div><div class="meta"><span>${p.cards} card${p.cards === 1 ? "" : "s"}</span> <span>${p.total} pts</span></div>${st}</div>`;
  }).join("");

  // piles
  const canPick = myTurn && R.phase === "pick";
  $("t-deck").classList.toggle("can", canPick);
  $("t-deckcount").textContent = `Deck · ${R.deckCount}`;
  $("t-open").classList.toggle("can", canPick);
  $("t-open").innerHTML = R.open.map((c) => cardHtml(c)).join("");
  $("t-openlabel").textContent = R.openFrom ? (R.openFrom === S.me ? "Your discard" : `${nameOf(R.openFrom)}'s discard`) : "Open card";

  // message
  const declOpen = R.turnsTaken >= R.declareAfter;
  let msg;
  const sittingOut = !R.order.includes(S.me) || me()?.waitNext;
  if (sittingOut) {
    msg = `<b>You're in!</b> You'll get cards at the next deal.<span class="sub">${esc(turnName)} is playing now.</span>`;
  } else if (myTurn && R.phase === "discard" && !R.hand.length) {
    msg = `<b>You have no cards left!</b> ${declOpen ? `Tap Declare to win the round.<span class="sub">If time runs out, the app declares for you.</span>` : "Your turn will pass."}`;
  } else if (myTurn && R.phase === "discard") {
    msg = `<b>Your turn.</b> Step 1: tap cards to discard. Step 2: take a card from the deck or ${R.openFrom ? esc(nameOf(R.openFrom)) + "'s discard" : "the open card"}.
      <span class="sub">${declOpen ? "You can declare now instead of discarding. " : ""}Throw the same rank as the open card and your turn ends with no pick. If time runs out, your highest card is discarded and you draw from the deck.</span>`;
  } else if (myTurn) {
    msg = `<b>Now pick one card:</b> tap the deck or one of the open cards.<span class="sub">You discarded ${R.pending.map(cardText).join(" ")}</span>`;
  } else {
    const p = P(R.turnPid);
    msg = `<b>${esc(turnName)} is playing.</b>` +
      (R.phase === "pick" && R.pending.length ? ` Discarded ${R.pending.map(cardText).join(" ")}, now picking.` : "") +
      (p.net === "off" ? `<span class="sub">${esc(turnName)} is offline. Their move is played for them when the timer runs out.</span>` : "") +
      (R.lastAction?.text && R.phase !== "pick" ? `<span class="sub">${esc(R.lastAction.text)}</span>` : "");
  }
  $("t-msg").innerHTML = msg;

  // my hand
  const hand = R.hand || [];
  for (const id of [...selected]) if (!hand.some((c) => c.id === id)) selected.delete(id);
  if (!(myTurn && R.phase === "discard")) selected.clear();
  const canSelect = myTurn && R.phase === "discard";
  $("t-hand").classList.toggle("locked", !canSelect);
  $("t-hand").classList.toggle("many", hand.length > 8);
  $("t-hand").innerHTML = hand.map((c) => cardHtml(c, (selected.has(c.id) ? "sel " : "") + (newCardIds.has(c.id) ? "new" : ""))).join("");
  newCardIds.clear();
  updateSelectionUI();
  const mine = me();
  $("t-total").textContent = `Your total: ${mine ? mine.total : 0}`;
  $("t-handval").textContent = `Hand now: ${handValue(hand)}`;
  $("t-mytimer").style.visibility = myTurn ? "visible" : "hidden";
  // Declare only appears once everyone has had their first turn
  $("btn-declare").classList.toggle("hidden", !declOpen);
  $("btn-declare").disabled = !(myTurn && R.phase === "discard");
  if (!myTurn) vibrated = false;
  tick();
}

function updateSelectionUI() {
  const R = S.round;
  const myTurn = R && R.turnPid === S.me && R.phase === "discard";
  const cards = (R?.hand || []).filter((c) => selected.has(c.id));
  const hint = $("t-hint");
  const btn = $("btn-discard");
  if (!myTurn) {
    const picking = R && R.turnPid === S.me && R.phase === "pick";
    hint.textContent = picking ? "Tap the deck or an open card" : "";
    hint.classList.remove("bad");
    btn.textContent = "Discard";
    btn.disabled = true;
    return;
  }
  if (!cards.length) {
    hint.textContent = R.hand.length ? "Tap one or more cards to discard" : "";
    hint.classList.remove("bad");
    btn.textContent = "Discard";
    btn.disabled = true;
    return;
  }
  const k = classifyDiscard(cards);
  const openSameRank = R.open.length > 0 && R.open.every((c) => c.r === R.open[0].r);
  const match = k.ok && (k.kind === "single" || k.kind === "set") && openSameRank && R.open[0].r === cards[0].r;
  hint.textContent = k.ok ? `Selected: ${cards.map(cardText).join(" ")} · ${k.label} ✓${match ? " · matches the open card, turn ends with no pick" : ""}` : k.reason;
  hint.classList.toggle("bad", !k.ok);
  btn.textContent = `Discard ${cards.length}`;
  btn.disabled = !k.ok;
}

$("t-hand").addEventListener("click", (e) => {
  const el = e.target.closest(".card");
  const R = S?.round;
  if (!el || !R || R.turnPid !== S.me || R.phase !== "discard") return;
  const id = Number(el.dataset.id);
  selected.has(id) ? selected.delete(id) : selected.add(id);
  el.classList.toggle("sel", selected.has(id));
  updateSelectionUI();
});
$("btn-discard").onclick = () => {
  if (!selected.size) return;
  send({ type: "discard", ids: [...selected] });
  selected.clear();
};
$("btn-declare").onclick = () => {
  const v = handValue(S.round.hand || []);
  if (confirm(`Declare with ${v} points? If someone has fewer points, you get ${S.settings.penalty}.`)) send({ type: "declare" });
};
$("t-deck").onclick = () => {
  const R = S?.round;
  if (R && R.turnPid === S.me && R.phase === "pick") send({ type: "pick", from: "deck" });
};
$("t-open").addEventListener("click", (e) => {
  const el = e.target.closest(".card");
  const R = S?.round;
  if (el && R && R.turnPid === S.me && R.phase === "pick") send({ type: "pick", from: "open", cardId: Number(el.dataset.id) });
});

// timers: my bar, opponent rings, round countdown
function tick() {
  if (!S) return;
  if (S.status === "playing" && S.round) {
    const R = S.round;
    const total = (P(R.turnPid)?.away ? 3 : S.settings.turnSeconds) * 1000;
    const left = Math.max(0, R.turnEndsAt - now());
    const frac = Math.min(1, left / total);
    const secs = Math.ceil(left / 1000);
    const low = secs <= 10;
    if (R.turnPid === S.me) {
      $("t-fill").style.width = `${frac * 100}%`;
      $("t-fill").classList.toggle("low", low);
      $("t-secs").textContent = `${secs}s`;
      $("t-secs").classList.toggle("low", low);
      if (low && !vibrated && secs > 0) { vibrated = true; try { navigator.vibrate?.([120, 80, 120]); } catch {} }
      if (low && secs > 0 && secs !== lastTickSec) { lastTickSec = secs; sfx.tick(); }
    }
    const tile = document.querySelector(`.opp[data-pid="${R.turnPid}"]`);
    if (tile) {
      tile.querySelector(".ring svg").outerHTML = ring(frac, low ? "#ff5a4e" : "#ffd54a");
      const cd = tile.querySelector("[data-countdown]");
      if (cd) cd.textContent = `${secs}s`;
    }
  } else if (S.status === "roundover" && S.nextRoundAt) {
    const secs = Math.max(0, Math.ceil((S.nextRoundAt - now()) / 1000));
    $("r-next").textContent = `Next round starts in ${secs}s`;
  }
}
setInterval(tick, 250);

// ----- results -----
function gridHtml() {
  const cols = S.players.filter((p) => !p.left).concat(S.players.filter((p) => p.left));
  const act = S.players.filter((p) => !p.left);
  const sorted = [...act].sort((a, b) => a.total - b.total);
  const place = {};
  sorted.forEach((p, i) => (place[p.id] = i && p.total === sorted[i - 1].total ? place[sorted[i - 1].id] : i + 1));
  const best = sorted[0]?.total;
  let h = `<table class="sg"><thead><tr><th class="rl">Round</th>${cols.map((p) => `<th class="${p.left ? "gone" : ""}">${esc(p.name)}</th>`).join("")}</tr></thead><tbody>`;
  // late joiners: their starting score and the round they came in
  if (cols.some((p) => p.joinedRound)) h += `<tr class="start-row"><th>Start</th>${cols.map((p) => `<td>${p.joinedRound ? `${p.start || 0}<small class="joined">joined R${p.joinedRound}</small>` : ""}</td>`).join("")}</tr>`;
  for (let i = 0; i < S.settings.rounds; i++) {
    const r = S.results[i];
    h += `<tr><th>Round ${i + 1}</th>${cols.map((p) => {
      if (!r) return `<td class="${p.left ? "gone" : ""}"></td>`;
      const v = r.final[p.id];
      let cls = p.left ? "gone" : "";
      let tag = "";
      if (r.declarer === p.id) { cls += r.result === "won" ? " ok" : " bad"; tag = `<span class="dtag">D</span>`; }
      return `<td class="${cls}">${v ?? "–"}${tag}</td>`;
    }).join("")}</tr>`;
  }
  h += `</tbody><tfoot><tr><th>Total</th>${cols.map((p) => p.left
    ? `<td class="gone">${p.total}<span class="rank">left</span></td>`
    : `<td class="${S.results.length && p.total === best ? "lead" : ""}">${p.total}${S.results.length ? `<span class="rank">${ord(place[p.id])}</span>` : ""}</td>`).join("")}</tr></tfoot></table>`;
  return h;
}
$("btn-scores").onclick = $("btn-board").onclick = () => { $("sh-grid").innerHTML = gridHtml(); $("sh-scores").classList.remove("hidden"); };

function renderResult() {
  show("s-result");
  const r = S.lastResult;
  const finished = S.status === "finished";
  $("r-name").textContent = S.name;
  $("r-sub").textContent = finished ? `Final · ${S.results.length} rounds` : `Round ${r?.n} of ${S.settings.rounds} · results`;
  const act = S.players.filter((p) => !p.left);
  if (finished) {
    const best = Math.min(...act.map((p) => p.total));
    const winners = act.filter((p) => p.total === best).map((p) => p.name);
    $("r-banner").className = "banner";
    $("r-banner").innerHTML = `<div>Winner${winners.length > 1 ? "s" : ""}</div><div class="wname">${esc(winners.join(" & ") || "–")}</div><div>${best} points after ${S.results.length} rounds</div>`;
  } else if (r) {
    const lowest = Math.min(...Object.values(r.raw));
    $("r-banner").className = "banner" + (r.result === "won" ? "" : " bad");
    $("r-banner").innerHTML = `<div>${esc(nameOf(r.declarer))} declared</div><b>${r.result === "won" ? "Right declare, scores 0" : `Wrong declare, ${r.final[r.declarer]} points`}</b><div style="font-size:13px">${r.result !== "won" && r.lowest?.length ? `${r.lowest.map((id) => esc(nameOf(id))).join(" & ")} had the lowest hand (${lowest}), scores 0` : `Lowest hand: ${lowest} points`}</div>`;
  }
  if (r && r.hands) {
    const ids = Object.keys(r.hands).sort((a, b) => (a === r.declarer ? -1 : b === r.declarer ? 1 : r.raw[a] - r.raw[b]));
    const lowestOther = (id) => Math.min(...Object.entries(r.raw).filter(([k]) => k !== r.declarer).map(([, v]) => v));
    $("r-rows").innerHTML = (finished ? `<p class="dim small" style="margin:6px 0">Last round</p>` : "") + ids.map((id) => {
      let tag = "";
      if (id === r.declarer) tag = "declared";
      else if (r.result === "won" && r.raw[id] === r.raw[r.declarer]) tag = `tied at ${r.raw[id]}`;
      else if (r.lowest?.includes(id)) tag = `lowest, had ${r.raw[id]}`;
      const cls = id === r.declarer ? (r.result === "won" ? "ok" : "bad") : "";
      return `<div class="rrow" data-pid="${id}"><div class="who">${esc(nameOf(id))}${id === S.me ? " (you)" : ""}<small>${tag}</small></div><div class="mini">${r.hands[id].map((c) => cardHtml(c)).join("")}</div><div class="pts ${cls}">${r.final[id]}</div></div>`;
    }).join("");
    void lowestOther;
  } else $("r-rows").innerHTML = "";
  $("r-grid").classList.toggle("hidden", !finished);
  if (finished) $("r-grid").innerHTML = gridHtml();
  $("r-next").classList.toggle("hidden", finished);
  $("btn-next").classList.toggle("hidden", finished || !isHost());
  $("btn-rematch").classList.toggle("hidden", !finished || !isHost());
  tick();
}
$("btn-next").onclick = () => send({ type: "next" });
$("btn-rematch").onclick = () => { if (confirm("Start a new game with the same players?")) send({ type: "rematch" }); };
$("btn-menu").onclick = $("btn-menu2").onclick = () => $("sh-menu").classList.remove("hidden");

function renderMenu() {
  $("m-code").textContent = S.code;
  $("m-unstart").classList.toggle("hidden", !(isHost() && S.status === "playing" && S.results.length === 0));
  $("m-host").classList.toggle("hidden", !isHost());
  if (!isHost()) return;
  $("m-players").innerHTML = S.players.filter((p) => !p.left && p.id !== S.me).map((p) =>
    `<div class="pl"><span class="nm">${esc(p.name)}</span><button class="btn small light" data-host="${p.id}">Make host</button><button class="btn small outline" data-rm="${p.id}">Remove</button></div>`).join("") || `<p class="dim small">No other players yet.</p>`;
  $("m-players").querySelectorAll("[data-host]").forEach((b) => (b.onclick = () => { if (confirm(`Make ${nameOf(b.dataset.host)} the host?`)) { send({ type: "makeHost", playerId: b.dataset.host }); $("sh-menu").classList.add("hidden"); } }));
  $("m-players").querySelectorAll("[data-rm]").forEach((b) => (b.onclick = () => { if (confirm(`Remove ${nameOf(b.dataset.rm)}? Their score so far is kept.`)) { send({ type: "kick", playerId: b.dataset.rm }); $("sh-menu").classList.add("hidden"); } }));
}

// ---------- add to home screen ----------
const ua = navigator.userAgent;
const isIOS = /iPad|iPhone|iPod/.test(ua) || (navigator.platform === "MacIntel" && navigator.maxTouchPoints > 1);
const isAndroid = /Android/.test(ua);
const standalone = () => matchMedia("(display-mode: standalone)").matches || navigator.standalone === true;
const inApp = /FBAN|FBAV|Instagram|WhatsApp|Line\/|Snapchat|; wv\)/.test(ua) || (isIOS && !/Safari\//.test(ua) && !/CriOS|FxiOS|EdgiOS/.test(ua));
let deferred = null;
const DISMISS = "declare.installDismissed";
if ("serviceWorker" in navigator) navigator.serviceWorker.register("/sw.js").catch(() => {});
window.addEventListener("beforeinstallprompt", (e) => { e.preventDefault(); deferred = e; refreshInstall(); });
window.addEventListener("appinstalled", () => { deferred = null; refreshInstall(); toast("Declare is on your Home Screen"); });
const canOffer = () => !standalone() && (isIOS || isAndroid || deferred);
const dismissed = () => { const t = load(DISMISS); return t && Date.now() - t < 7 * 86400000; };
function refreshInstall() {
  for (const [id, when] of [["l-install", "lobby"], ["r-install", "finished"]]) {
    const c = $(id);
    const due = canOffer() && !dismissed() && S && S.me && S.status === when;
    c.classList.toggle("hidden", !due);
    if (due && !c.dataset.ready) {
      c.innerHTML = `<img src="/apple-touch-icon.png" alt=""><div class="t"><b>Add Declare to your Home Screen</b><small>One tap to play next time. No download.</small></div><button class="btn small yellow" data-add>Add</button><button class="x" data-x aria-label="Not now">×</button>`;
      c.querySelector("[data-add]").onclick = startInstall;
      c.querySelector("[data-x]").onclick = () => { store(DISMISS, Date.now()); refreshInstall(); };
      c.dataset.ready = "1";
    }
  }
}
const SHARE_ICON = '<svg viewBox="0 0 24 24"><path d="M12 3v12M8 7l4-4 4 4" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"/><path d="M6 11H5a1 1 0 0 0-1 1v8a1 1 0 0 0 1 1h14a1 1 0 0 0 1-1v-8a1 1 0 0 0-1-1h-1" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"/></svg>';
async function startInstall() {
  if (deferred) { deferred.prompt(); try { await deferred.userChoice; } catch {} deferred = null; refreshInstall(); return; }
  let steps, sub = "No download, no app store. It opens full screen like an app.", copy = false;
  if (inApp) {
    sub = "This page is open inside another app, which cannot add it to your Home Screen.";
    steps = isIOS ? ["Tap Copy link below", "Open <b>Safari</b> and paste the link", `Tap Share ${SHARE_ICON} then <b>Add to Home Screen</b>`]
      : ["Tap the ⋮ menu and choose <b>Open in Chrome</b>", "In Chrome, tap ⋮ then <b>Add to Home screen</b>"];
    copy = isIOS;
  } else if (isIOS) steps = [`Tap the Share button ${SHARE_ICON}`, "Tap <b>Add to Home Screen</b>", "Tap <b>Add</b>"];
  else steps = ["Tap your browser's ⋮ menu", "Tap <b>Add to Home screen</b> or <b>Install app</b>", "Confirm"];
  $("ig-sub").textContent = sub;
  $("ig-steps").innerHTML = steps.map((x) => `<li><span>${x}</span></li>`).join("");
  $("ig-copy").classList.toggle("hidden", !copy);
  $("sh-install").classList.remove("hidden");
}
$("ig-copy").onclick = async () => { try { await navigator.clipboard.writeText(location.origin + "/"); toast("Link copied"); } catch {} };

// ---------- sounds and animations for game moments ----------
function moments(prev, cur) {
  if (!prev || !cur.me || prev.code !== cur.code) return;
  const R = cur.round, PR = prev.round;

  // a new round is dealt
  if (cur.status === "playing" && R && (!PR || PR.n !== R.n || prev.status !== "playing")) {
    sfx.shuffle(8);
    (R.hand || []).forEach((c) => newCardIds.add(c.id));
    renderTable();
    if (R.turnPid === cur.me) setTimeout(() => { sfx.chime(); sfx.vibrate(120); }, 700);
    return;
  }

  // during play
  if (cur.status === "playing" && R && PR && PR.n === R.n) {
    // someone discarded
    if (PR.phase === "discard" && R.phase === "pick" && PR.turnPid === R.turnPid) {
      sfx.flick();
      if (R.turnPid !== cur.me) {
        const from = document.querySelector(`.opp[data-pid="${R.turnPid}"]`);
        if (from) R.pending.forEach((c, i) => setTimeout(() => fx.fly(from, $("t-open"), cardHtml(c), 380), i * 60));
      }
    }
    // someone matched the open card: their discard lands and the turn moves on
    if ((R.matchSeq || 0) > (PR.matchSeq || 0) && R.lastMatch) {
      const m = R.lastMatch;
      sfx.flick();
      if (m.pid !== cur.me) {
        const from = document.querySelector(`.opp[data-pid="${m.pid}"]`);
        if (from) m.cards.forEach((c, i) => setTimeout(() => fx.fly(from, $("t-open"), cardHtml(c), 380), i * 60));
      }
      setTimeout(() => { sfx.ding(); fx.pop($("t-open")); fx.confetti(25, 0.3); }, 250);
    }
    // a turn ended (picked, skipped or timed out)
    if (R.turnsTaken > PR.turnsTaken) {
      const who = PR.turnPid;
      sfx.flick(0.05);
      if (who === cur.me) {
        const before = new Set((PR.hand || []).map((c) => c.id));
        (R.hand || []).forEach((c) => { if (!before.has(c.id)) newCardIds.add(c.id); });
        renderTable();
      } else if ((R.matchSeq || 0) === (PR.matchSeq || 0)) {
        const to = document.querySelector(`.opp[data-pid="${who}"]`);
        if (to) fx.fly($("t-deck"), to, '<div class="card back" style="width:40px;height:56px"></div>', 380);
      }
      if (R.turnPid === cur.me) { sfx.chime(); sfx.vibrate(120); lastTickSec = null; }
    }
    return;
  }

  // someone declared: the round result appears
  const newResult = cur.results.length > prev.results.length && cur.lastResult;
  if (newResult) {
    const r = cur.lastResult;
    const row = document.querySelector(`#r-rows .rrow[data-pid="${r.declarer}"]`) || $("r-banner");
    const pts = row.querySelector(".pts");
    if (r.result === "won") {
      sfx.rightDeclare(); sfx.vibrate([80, 60, 80]);
      fx.rightDeclareFx(() => pts && fx.pop(pts));
    } else {
      sfx.wrongDeclare(); sfx.vibrate([200, 100, 200]);
      if (pts) pts.style.visibility = "hidden";
      fx.wrongDeclareFx(row, () => { if (pts) { pts.style.visibility = ""; fx.pop(pts); } });
    }
    // last round: the winner after the declare moment
    if (cur.status === "finished") {
      setTimeout(() => {
        sfx.gameWinner();
        fx.winnerFx($("r-banner"));
        const act = cur.players.filter((p) => !p.left);
        const worst = Math.max(...act.map((p) => p.total));
        const losers = act.filter((p) => p.total === worst);
        if (act.length > 2 && losers.length === 1) {
          setTimeout(() => {
            const th = [...document.querySelectorAll("#r-grid thead th")].find((t) => t.textContent === losers[0].name);
            sfx.sadTrombone();
            if (th) fx.emojiDrop(th, "🤡", 2600);
          }, 7800);
        }
      }, 4600);
    }
  }
}
voice.setOn(load(VOICE) !== "off");
