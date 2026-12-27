// Online Declare: one Durable Object per table. The server is the dealer:
// it shuffles, deals, checks every move and only ever sends each phone its own hand.
import { DurableObject } from "cloudflare:workers";
import { classifyDiscard, handValue, cardText, sortHand, lowestWinners } from "../public/online-rules.js";

const MAX_PLAYERS = 8;
const HAND_SIZE = 7;
const SUITS = ["S", "H", "D", "C"];
const AWAY_AFTER = 3; // timeouts in a row
const AWAY_TURN_MS = 3000; // away players' turns are auto-played quickly
const NEXT_ROUND_MS = 15000;
const WEAK_AFTER_MS = 12000;

const json = (d, s = 200) => new Response(JSON.stringify(d), { status: s, headers: { "content-type": "application/json" } });
const newId = () => crypto.randomUUID().slice(0, 8);

function shuffle(a) {
  for (let i = a.length - 1; i > 0; i--) {
    const j = crypto.getRandomValues(new Uint32Array(1))[0] % (i + 1);
    [a[i], a[j]] = [a[j], a[i]];
  }
  return a;
}
function makeDeck(packs) {
  const d = [];
  let id = 0;
  for (let p = 0; p < packs; p++) for (const s of SUITS) for (let r = 1; r <= 13; r++) d.push({ id: id++, r, s });
  return shuffle(d);
}
const clampRounds = (n) => Math.min(100, Math.max(5, Math.round((parseInt(n, 10) || 10) / 5) * 5));
const clampTurn = (n) => ([15, 30, 45, 60].includes(+n) ? +n : 30);
const clampPenalty = (n) => { n = parseInt(n, 10); return Number.isFinite(n) && n >= 0 ? Math.min(1000, n) : 80; };

export class Table extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    this.state = null;
    this.seen = new Map(); // playerId -> last message time (memory only)
    this.presenceSig = "";
  }

  track(metrics) {
    try {
      const stub = this.env.STATS.get(this.env.STATS.idFromName("global"));
      this.ctx.waitUntil(stub.fetch("https://stats/track", { method: "POST", body: JSON.stringify(metrics) }).catch(() => {}));
    } catch {}
  }

  async load() {
    if (!this.state) this.state = (await this.ctx.storage.get("state")) || null;
    return this.state;
  }
  async save() {
    await this.ctx.storage.put("state", this.state);
  }

  // ---------- http ----------
  async fetch(request) {
    const url = new URL(request.url);
    if (url.pathname === "/init") {
      if (await this.load()) return json({ error: "exists" }, 409);
      const b = await request.json();
      const name = String(b.hostName || "").trim().slice(0, 20) || "Host";
      const host = { id: newId(), token: crypto.randomUUID(), name, timeouts: 0, away: false, left: false };
      this.state = {
        code: b.code,
        name: String(b.gameName || "").trim().slice(0, 30) || "Declare Online",
        status: "lobby",
        settings: { rounds: clampRounds(b.rounds), turnSeconds: clampTurn(b.turnSeconds), penalty: clampPenalty(b.penalty) },
        hostId: host.id,
        players: [host],
        results: [],
        round: null,
        dealer: -1,
        nextRoundAt: null,
        createdAt: Date.now(),
      };
      await this.save();
      this.track({ online_created: 1 });
      return json({ code: b.code, playerId: host.id, token: host.token });
    }
    if (request.headers.get("Upgrade") !== "websocket") return new Response("Expected websocket", { status: 426 });
    if (!(await this.load())) return json({ error: "Game not found" }, 404);
    const [client, server] = Object.values(new WebSocketPair());
    this.ctx.acceptWebSocket(server);
    server.serializeAttachment({});
    return new Response(null, { status: 101, webSocket: client });
  }

  // ---------- helpers ----------
  active() {
    return this.state.players.filter((p) => !p.left);
  }
  player(id) {
    return this.state.players.find((p) => p.id === id);
  }
  connectedIds() {
    const ids = new Set();
    for (const ws of this.ctx.getWebSockets()) {
      if (ws === this.closing || ws.readyState !== 1) continue;
      const a = ws.deserializeAttachment() || {};
      if (a.pid) ids.add(a.pid);
    }
    return ids;
  }
  netOf(pid, connected) {
    if (!connected.has(pid)) return "off";
    const t = this.seen.get(pid);
    return t && Date.now() - t > WEAK_AFTER_MS ? "weak" : "on";
  }
  totals() {
    const t = {};
    for (const p of this.state.players) t[p.id] = p.start || 0;
    for (const r of this.state.results) for (const [id, v] of Object.entries(r.final)) if (id in t) t[id] += v;
    return t;
  }
  highest() {
    const t = this.totals();
    const vals = this.active().map((p) => t[p.id]);
    return vals.length ? Math.max(...vals) : 0;
  }
  turnPid() {
    const R = this.state.round;
    return R ? R.order[R.turn] : null;
  }

  // the state as one player is allowed to see it
  view(pid) {
    const s = this.state;
    const R = s.round;
    const connected = this.connectedIds();
    const totals = this.totals();
    const v = {
      code: s.code,
      name: s.name,
      status: s.status,
      settings: s.settings,
      hostId: s.hostId,
      me: pid || null,
      serverNow: Date.now(),
      nextRoundAt: s.nextRoundAt,
      players: s.players.map((p) => ({
        id: p.id,
        name: p.name,
        left: !!p.left,
        away: !!p.away,
        start: p.start || 0,
        joinedRound: p.joinedRound || 0,
        waitNext: !!p.waitNext || !!(R && !R.order.includes(p.id)),
        net: p.left ? "off" : this.netOf(p.id, connected),
        cards: R && R.hands[p.id] ? R.hands[p.id].length : 0,
        total: totals[p.id],
      })),
      results: s.results.map((r) => ({ n: r.n, declarer: r.declarer, result: r.result, raw: r.raw, final: r.final })),
      lastResult: s.status !== "playing" && s.results.length ? s.results[s.results.length - 1] : null,
      round: null,
      requests: pid && pid === s.hostId ? (s.requests || []).map((r) => ({ id: r.id, name: r.name, claim: r.claim })) : [],
      highest: s.status === "finished" ? 0 : this.highest(),
      voice: pid ? this.voiceView() : { on: false, live: [], talking: [], muted: [] },
    };
    if (R) {
      v.round = {
        n: R.n,
        packs: R.packs,
        deckCount: R.deck.length,
        open: R.open,
        openFrom: R.openFrom,
        pending: R.pending,
        matched: !!R.matched,
        matchSeq: R.matchSeq || 0,
        lastMatch: R.lastMatch || null,
        turnPid: this.turnPid(),
        phase: R.phase,
        turnEndsAt: R.turnEndsAt,
        turnsTaken: R.turnsTaken,
        declareAfter: R.order.length,
        order: R.order,
        lastAction: R.lastAction,
        hand: pid && R.hands[pid] ? sortHand(R.hands[pid]) : null,
      };
    }
    return v;
  }

  send(ws, obj) {
    try { ws.send(JSON.stringify(obj)); } catch {}
  }
  broadcast() {
    for (const ws of this.ctx.getWebSockets()) {
      if (ws === this.closing) continue;
      const a = ws.deserializeAttachment() || {};
      if (!a.pid && !a.peek) continue;
      this.send(ws, { type: "state", state: this.view(a.pid) });
    }
    this.presenceSig = this.presenceSignature();
  }
  // ---------- voice (Cloudflare Realtime). Who is sending is kept with each phone's connection. ----------
  voiceView() {
    const live = [], talking = [], muted = Object.keys(this.state.vmute || {});
    for (const w of this.ctx.getWebSockets()) {
      if (w === this.closing || w.readyState !== 1) continue;
      const a = w.deserializeAttachment() || {};
      if (!a.pid || !a.v?.live) continue;
      const k = a.v.track.slice(-8), i = live.findIndex((l) => l.pid === a.pid);
      if (i >= 0) live[i] = { pid: a.pid, k }; else live.push({ pid: a.pid, k });
      if (a.v.talk && !muted.includes(a.pid) && !talking.includes(a.pid)) talking.push(a.pid);
    }
    return { on: !!(this.env.REALTIME_APP_ID && this.env.REALTIME_APP_SECRET), live, talking, muted };
  }
  broadcastVoice() {
    const voice = this.voiceView();
    for (const w of this.ctx.getWebSockets()) if (w !== this.closing && (w.deserializeAttachment() || {}).pid) this.send(w, { type: "voice", voice });
  }
  async rtc(method, path, body) {
    const base = this.env.REALTIME_API_BASE || "https://rtc.live.cloudflare.com/v1";
    const r = await fetch(`${base}/apps/${this.env.REALTIME_APP_ID}${path}`, {
      method,
      headers: { authorization: `Bearer ${this.env.REALTIME_APP_SECRET}`, "content-type": "application/json" },
      body: body ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(10000),
    });
    const d = await r.json().catch(() => ({}));
    const bad = d.errorCode || d.tracks?.find((t) => t.errorCode)?.errorCode;
    if (!r.ok || bad) { console.log("voice", method, path.replace(/[0-9a-f]{16,}/g, "…"), r.status, bad || ""); throw new Error("voice failed"); }
    return d;
  }
  async voice(ws, me, m) {
    const reply = (o) => this.send(ws, { type: "voiceRes", rid: m.rid, ...o });
    if (!me || !this.voiceView().on) return reply({ error: "Voice is not available." });
    // a phone needs only a few calls: stop anything that loops
    const now = Date.now();
    this.voiceUse ||= new Map();
    const use = (this.voiceUse.get(me.id) || []).filter((t) => now - t < 60000);
    if (use.length > 150) return reply({ error: "Too many voice requests, wait a minute." });
    use.push(now); this.voiceUse.set(me.id, use);
    const mine = () => (ws.deserializeAttachment() || {}).v || {};
    const patch = (v) => { const a = ws.deserializeAttachment() || {}; if (a.pid === me.id) ws.serializeAttachment({ ...a, v: { ...a.v, ...v } }); };
    const sdp = typeof m.sdp === "string" && m.sdp.length < 40000 ? m.sdp : "";
    try {
      switch (m.op) {
        case "sub": {
          patch({ sub: (await this.rtc("POST", "/sessions/new")).sessionId });
          return reply({ ok: true });
        }
        case "pull": {
          const src = this.ctx.getWebSockets().map((w) => w.deserializeAttachment() || {}).find((a) => a.pid === m.pid && a.v?.live && a.v.track.slice(-8) === m.k);
          if (!src || !mine().sub) return reply({ error: "gone" });
          const d = await this.rtc("POST", `/sessions/${mine().sub}/tracks/new`, { tracks: [{ location: "remote", sessionId: src.v.pub, trackName: src.v.track }] });
          return reply({ ok: true, sdp: d.sessionDescription.sdp, mid: d.tracks[0].mid });
        }
        case "answer": {
          if (!sdp || !mine().sub) return reply({ error: "bad" });
          await this.rtc("PUT", `/sessions/${mine().sub}/renegotiate`, { sessionDescription: { type: "answer", sdp } });
          return reply({ ok: true });
        }
        case "publish": {
          if (!sdp) return reply({ error: "bad" });
          const track = "mic-" + newId();
          const { sessionId } = await this.rtc("POST", "/sessions/new");
          const d = await this.rtc("POST", `/sessions/${sessionId}/tracks/new`, { sessionDescription: { type: "offer", sdp }, tracks: [{ location: "local", mid: String(m.mid), trackName: track }] });
          patch({ pub: sessionId, track, live: false, talk: false });
          return reply({ ok: true, sdp: d.sessionDescription.sdp });
        }
        case "live":
          if (!mine().track) return reply({ error: "bad" });
          patch({ live: true });
          break;
        case "talk":
          if (m.on && this.state.vmute?.[me.id]) return reply({ error: "The host has muted you", refused: true });
          if (!!mine().talk === !!m.on) return reply({ ok: true });
          patch({ talk: !!m.on });
          break;
        case "off":
          patch({ live: false, talk: false });
          break;
        case "hostMute": {
          if (me.id !== this.state.hostId || !this.player(m.pid)) return reply({ error: "Only the host can do that.", refused: true });
          this.state.vmute ||= {};
          if (m.on) this.state.vmute[m.pid] = 1; else delete this.state.vmute[m.pid];
          await this.save();
          break;
        }
        default:
          return reply({ error: "bad" });
      }
      reply({ ok: true });
      this.broadcastVoice();
    } catch {
      reply({ error: "Voice is having trouble." });
    }
  }
  presenceSignature() {
    const c = this.connectedIds();
    return this.state.players.map((p) => p.id + this.netOf(p.id, c)).join("|");
  }
  async scheduleAlarm() {
    const s = this.state;
    let at = null;
    if (s.status === "playing" && s.round) at = s.round.turnEndsAt;
    else if (s.status === "roundover" && s.nextRoundAt) at = s.nextRoundAt;
    if (at) await this.ctx.storage.setAlarm(at);
    else await this.ctx.storage.deleteAlarm();
  }

  // ---------- game flow ----------
  deal() {
    const s = this.state;
    for (const p of s.players) delete p.waitNext;
    const act = this.active();
    s.dealer = (s.dealer + 1) % act.length;
    const order = [];
    for (let i = 1; i <= act.length; i++) order.push(act[(s.dealer + i) % act.length].id);
    const packs = act.length > 6 ? 2 : 1;
    const deck = makeDeck(packs);
    const hands = {};
    for (const id of order) hands[id] = deck.splice(0, HAND_SIZE);
    s.round = {
      n: s.results.length + 1,
      packs,
      deck,
      hands,
      open: [deck.pop()],
      openFrom: null,
      pending: [],
      pile: [],
      order,
      turn: 0,
      phase: "discard",
      turnsTaken: 0,
      turnEndsAt: 0,
      lastAction: { text: `${this.player(act[s.dealer].id).name} dealt. ${this.player(order[0]).name} starts.` },
    };
    s.status = "playing";
    s.nextRoundAt = null;
    this.startTurn();
  }

  startTurn() {
    const R = this.state.round;
    const p = this.player(this.turnPid());
    R.turnEndsAt = Date.now() + (p.away ? AWAY_TURN_MS : this.state.settings.turnSeconds * 1000);
  }

  nextTurn() {
    const R = this.state.round;
    R.turnsTaken++;
    for (let i = 0; i < R.order.length; i++) {
      R.turn = (R.turn + 1) % R.order.length;
      const q = this.player(R.order[R.turn]);
      if (!q.left && !q.waitNext) break;
    }
    R.phase = "discard";
    this.startTurn();
  }

  doDiscard(pid, ids) {
    const R = this.state.round;
    const hand = R.hands[pid];
    const pickIds = [...new Set(ids)];
    const cards = pickIds.map((id) => hand.find((c) => c.id === id));
    if (!cards.length || cards.some((c) => !c)) return "Those cards are not in your hand.";
    const k = classifyDiscard(cards);
    if (!k.ok) return k.reason;
    R.hands[pid] = hand.filter((c) => !pickIds.includes(c.id));
    R.pending = cards;
    R.phase = "pick";
    // house rule: throwing the same rank as an open card means you don't have to pick
    // only when the open cards are a single card or a set of one rank, never a sequence
    const openSameRank = R.open.length > 0 && R.open.every((c) => c.r === R.open[0].r);
    R.matched = (k.kind === "single" || k.kind === "set") && openSameRank && R.open[0].r === cards[0].r;
    R.lastAction = { pid, text: `${this.player(pid).name} discarded ${cards.map(cardText).join(" ")}` };
    // a match ends the turn straight away, no pick
    if (R.matched) {
      R.matchSeq = (R.matchSeq || 0) + 1;
      R.lastMatch = { pid, cards };
      this.doSkip(pid);
    }
    return null;
  }

  doPick(pid, from, cardId) {
    const R = this.state.round;
    let card;
    if (from === "open") {
      card = R.open.find((c) => c.id === cardId);
      if (!card) return "That card is no longer available.";
      R.open = R.open.filter((c) => c.id !== cardId);
    } else {
      if (!R.deck.length) {
        R.deck = shuffle(R.pile);
        R.pile = [];
      }
      if (!R.deck.length) {
        // nothing left anywhere: take from the open cards instead
        if (!R.open.length) return "No cards left to pick.";
        card = R.open.pop();
      } else card = R.deck.pop();
    }
    R.hands[pid].push(card);
    R.pile.push(...R.open);
    R.open = R.pending;
    R.openFrom = pid;
    R.pending = [];
    R.matched = false;
    const name = this.player(pid).name;
    R.lastAction = {
      pid,
      text: `${R.lastAction?.pid === pid ? R.lastAction.text + ", " : name + " "}picked ${from === "open" ? cardText(card) : "from the deck"}`,
    };
    this.nextTurn();
    return null;
  }

  // end the turn without picking (only after a matching discard)
  doSkip(pid) {
    const R = this.state.round;
    if (!R.matched) return "You need to pick a card.";
    R.pile.push(...R.open);
    R.open = R.pending;
    R.openFrom = pid;
    R.pending = [];
    R.matched = false;
    R.lastAction = { pid, text: `${R.lastAction.text}, matched the open card, no pick` };
    this.nextTurn();
    return null;
  }

  doDeclare(pid) {
    const s = this.state;
    const R = s.round;
    if (R.turnsTaken < R.order.length) return "You can declare once everyone has had a turn.";
    const raw = {};
    for (const id of R.order) { const q = this.player(id); if (!q.left && !q.waitNext) raw[id] = handValue(R.hands[id]); }
    const others = Object.entries(raw).filter(([id]) => id !== pid).map(([, v]) => v);
    const won = raw[pid] <= Math.min(...others);
    const final = { ...raw, [pid]: won ? 0 : s.settings.penalty };
    const hands = {};
    for (const id of Object.keys(raw)) hands[id] = sortHand(R.hands[id]);
    let lowest = [];
    if (!won) {
      const counts = {};
      for (const id of Object.keys(raw)) counts[id] = R.hands[id].length;
      lowest = lowestWinners(raw, pid, counts);
      for (const id of lowest) final[id] = 0;
    }
    s.results.push({ n: R.n, declarer: pid, result: won ? "won" : "wrong", raw, final, hands, lowest });
    s.round = null;
    if (s.results.length >= s.settings.rounds) {
      s.status = "finished";
      s.nextRoundAt = null;
      this.track({ online_rounds: 1, online_finished: 1 });
    } else {
      s.status = "roundover";
      s.nextRoundAt = Date.now() + NEXT_ROUND_MS;
      this.track({ online_rounds: 1 });
    }
    return null;
  }

  // a timed-out (or away) player: throw the highest card, draw from the deck
  autoPlay() {
    const R = this.state.round;
    const pid = this.turnPid();
    const p = this.player(pid);
    if (!p.away) {
      p.timeouts = (p.timeouts || 0) + 1;
      if (p.timeouts >= AWAY_AFTER) p.away = true;
    }
    // no cards left (matched them all away): 0 points is always lowest, so declare for them
    if (R.phase === "discard" && !R.hands[pid].length) {
      if (this.doDeclare(pid)) this.nextTurn(); // too early to declare: just pass
      return;
    }
    if (R.phase === "discard") {
      const hand = R.hands[pid];
      const top = hand.reduce((a, c) => (c.r > a.r ? c : a), hand[0]);
      this.doDiscard(pid, [top.id]);
    }
    if (R.phase === "pick") {
      if (R.matched) this.doSkip(pid);
      else this.doPick(pid, "deck");
    }
    R.lastAction = { pid, text: `${p.name} ran out of time: ${R.lastAction.text.replace(p.name + " ", "")}` };
  }

  removePlayer(pid) {
    const s = this.state;
    const p = this.player(pid);
    if (!p) return;
    if (s.status === "lobby") s.players = s.players.filter((x) => x.id !== pid);
    else {
      p.left = true;
      const R = s.round;
      if (R && R.hands[pid]) {
        R.pile.push(...R.hands[pid]);
        R.hands[pid] = [];
        if (this.turnPid() === pid) {
          if (R.phase === "pick") { R.pile.push(...R.open); R.open = R.pending; R.openFrom = pid; R.pending = []; }
          this.nextTurn();
          R.turnsTaken--; // a skipped turn does not count
        }
      }
    }
    if (s.hostId === pid) s.hostId = this.active()[0]?.id || null;
    if (s.status !== "lobby" && s.status !== "finished" && this.active().length < 2) {
      s.status = "finished";
      s.round = null;
      s.nextRoundAt = null;
    }
  }

  // ---------- messages ----------
  async webSocketMessage(ws, raw) {
    const s = await this.load();
    let m;
    try { m = JSON.parse(raw); } catch { return; }
    const a = ws.deserializeAttachment() || {};
    const me = a.pid ? this.player(a.pid) : null;
    const fail = (error) => this.send(ws, { type: "error", error });
    if (me) this.seen.set(me.id, Date.now());

    const mine = () => s.status === "playing" && s.round && this.turnPid() === me?.id;
    const acted = () => { me.timeouts = 0; me.away = false; };

    switch (m.type) {
      case "ping": {
        this.send(ws, { type: "pong", serverNow: Date.now() });
        if (this.presenceSignature() !== this.presenceSig) this.broadcast();
        return;
      }
      case "voice":
        return this.voice(ws, me, m);
      case "peek": {
        ws.serializeAttachment({ peek: true });
        this.send(ws, { type: "state", state: this.view(null) });
        return;
      }
      case "join": {
        const name = String(m.name || "").trim().slice(0, 20);
        if (!name) return fail("Please enter your name.");
        if (s.status !== "lobby") {
          // after Start: say who you are, the host approves (new players join from the next deal)
          return this.send(ws, { type: "needApproval", players: s.players.map((p) => ({ id: p.id, name: p.name, left: !!p.left })), highest: this.highest() });
        }
        if (this.active().length >= MAX_PLAYERS) return fail("This table is full (8 players max).");
        if (this.active().some((p) => p.name.toLowerCase() === name.toLowerCase())) return fail("That name is taken at this table, try another.");
        const p = { id: newId(), token: crypto.randomUUID(), name, timeouts: 0, away: false, left: false };
        s.players.push(p);
        if (!s.hostId) s.hostId = p.id;
        ws.serializeAttachment({ pid: p.id });
        this.seen.set(p.id, Date.now());
        this.send(ws, { type: "joined", playerId: p.id, token: p.token, code: s.code });
        break;
      }
      case "rejoin": {
        const p = s.players.find((x) => x.id === m.playerId && x.token === m.token && !x.left);
        if (!p) return this.send(ws, { type: "kicked" });
        ws.serializeAttachment({ pid: p.id });
        this.seen.set(p.id, Date.now());
        this.send(ws, { type: "joined", playerId: p.id, token: p.token, code: s.code });
        this.broadcast(); // everyone sees them back online
        return;
      }
      case "request": {
        if (s.status === "lobby") return fail("The game is open, just join.");
        s.requests = (s.requests || []).filter((r) => r.id !== a.req);
        let name, claim = null;
        if (m.claim) {
          const p = this.player(m.claim);
          if (!p) return fail("Player not found.");
          claim = p.id;
          name = p.name;
        } else {
          name = String(m.name || "").trim().slice(0, 20);
          if (!name) return fail("Please enter your name.");
          if (this.active().some((p) => p.name.toLowerCase() === name.toLowerCase()))
            return fail("That name is already at this table. If it's you, pick your name from the list.");
          if (this.active().length >= MAX_PLAYERS) return fail("This table is full (8 players max).");
        }
        if (s.requests.length >= 10) return fail("Too many people are waiting, try again in a minute.");
        const req = { id: newId(), claim, name, at: Date.now() };
        s.requests.push(req);
        ws.serializeAttachment({ req: req.id });
        this.send(ws, { type: "waiting", name });
        break;
      }
      case "approve": {
        if (!me || me.id !== s.hostId) return fail("Only the host can do that.");
        const req = (s.requests || []).find((r) => r.id === m.reqId);
        if (!req) return fail("That request has gone.");
        s.requests = s.requests.filter((r) => r.id !== req.id);
        let p;
        if (req.claim) {
          p = this.player(req.claim);
          if (!p) return fail("Player not found.");
          if (p.left) {
            if (this.active().length >= MAX_PLAYERS) return fail("This table is full (8 players max).");
            p.left = false;
            // their cards went back in the pile: they sit out until the next deal
            if (s.round && s.round.order.includes(p.id)) p.waitNext = true;
          }
          p.timeouts = 0;
          p.away = false;
          p.token = crypto.randomUUID(); // the old phone loses the seat
          for (const w of this.ctx.getWebSockets()) {
            const x = w.deserializeAttachment() || {};
            if (x.pid === p.id) { this.send(w, { type: "kicked" }); w.serializeAttachment({}); try { w.close(1000, "moved"); } catch {} }
          }
        } else {
          if (this.active().length >= MAX_PLAYERS) return fail("This table is full (8 players max).");
          // between games (finished) there is nothing to catch up on: start at 0
          const between = s.status === "finished";
          const start = between ? 0 : Math.max(0, Math.min(5000, Math.round(Number(m.start) || 0)));
          p = { id: newId(), token: crypto.randomUUID(), name: req.name, timeouts: 0, away: false, left: false, start };
          if (!between) p.joinedRound = (s.round?.n || s.results.length) + 1;
          s.players.push(p);
        }
        for (const w of this.ctx.getWebSockets()) {
          const x = w.deserializeAttachment() || {};
          if (x.req === req.id) {
            w.serializeAttachment({ pid: p.id });
            this.seen.set(p.id, Date.now());
            this.send(w, { type: "joined", playerId: p.id, token: p.token, code: s.code });
          }
        }
        break;
      }
      case "deny": {
        if (!me || me.id !== s.hostId) return fail("Only the host can do that.");
        const req = (s.requests || []).find((r) => r.id === m.reqId);
        s.requests = (s.requests || []).filter((r) => r.id !== m.reqId);
        if (req) for (const w of this.ctx.getWebSockets()) {
          const x = w.deserializeAttachment() || {};
          if (x.req === req.id) { w.serializeAttachment({}); this.send(w, { type: "denied" }); }
        }
        break;
      }
      case "unstart": {
        // undo an accidental Start while round 1 is still being played
        if (!me || me.id !== s.hostId) return fail("Only the host can do that.");
        if (s.status !== "playing" || s.results.length) return fail("A round has already finished.");
        s.round = null;
        s.status = "lobby";
        s.dealer = -1;
        s.nextRoundAt = null;
        for (const p of s.players) delete p.waitNext;
        break;
      }
      case "start": {
        if (!me || me.id !== s.hostId) return fail("Only the host can start.");
        if (s.status !== "lobby") return;
        if (this.active().length < 2) return fail("You need at least 2 players.");
        this.deal();
        this.track({ online_started: 1, online_players: this.active().length });
        break;
      }
      case "discard": {
        if (!mine()) return fail("It's not your turn.");
        if (s.round.phase !== "discard") return fail("Pick a card first.");
        const err = this.doDiscard(me.id, Array.isArray(m.ids) ? m.ids : []);
        if (err) return fail(err);
        acted();
        break;
      }
      case "pick": {
        if (!mine()) return fail("It's not your turn.");
        if (s.round.phase !== "pick") return fail("Discard first, then pick.");
        const err = this.doPick(me.id, m.from === "open" ? "open" : "deck", m.cardId);
        if (err) return fail(err);
        acted();
        break;
      }
      case "skip": {
        if (!mine()) return fail("It's not your turn.");
        if (s.round.phase !== "pick") return fail("Discard first.");
        const err = this.doSkip(me.id);
        if (err) return fail(err);
        acted();
        break;
      }
      case "declare": {
        if (!mine()) return fail("You can only declare on your turn.");
        if (s.round.phase !== "discard") return fail("Declare at the start of your turn, before discarding.");
        const err = this.doDeclare(me.id);
        if (err) return fail(err);
        acted();
        break;
      }
      case "next": {
        if (!me || me.id !== s.hostId) return fail("Only the host can do that.");
        if (s.status !== "roundover") return;
        this.deal();
        break;
      }
      case "rematch": {
        if (!me || me.id !== s.hostId) return fail("Only the host can do that.");
        if (s.status !== "finished") return;
        if (this.active().length < 2) return fail("You need at least 2 players.");
        // a fresh game: everyone back to 0, late starting scores don't carry over
        for (const p of s.players) { delete p.start; delete p.joinedRound; delete p.waitNext; }
        s.requests = [];
        s.results = [];
        s.dealer = -1;
        this.deal();
        this.track({ online_started: 1, online_players: this.active().length });
        break;
      }
      case "kick": {
        if (!me || me.id !== s.hostId) return fail("Only the host can do that.");
        if (m.playerId === me.id) return;
        this.removePlayer(m.playerId);
        for (const w of this.ctx.getWebSockets()) {
          const x = w.deserializeAttachment() || {};
          if (x.pid === m.playerId) { this.send(w, { type: "kicked" }); try { w.close(1000, "removed"); } catch {} }
        }
        break;
      }
      case "makeHost": {
        if (!me || me.id !== s.hostId) return fail("Only the host can do that.");
        const p = this.player(m.playerId);
        if (!p || p.left) return fail("Player not found.");
        s.hostId = p.id;
        break;
      }
      case "leave": {
        if (!me) return;
        this.removePlayer(me.id);
        ws.serializeAttachment({});
        try { ws.close(1000, "left"); } catch {}
        break;
      }
      default:
        return;
    }
    await this.save();
    await this.scheduleAlarm();
    this.broadcast();
  }

  async webSocketClose(ws, code) {
    this.closing = ws;
    try { ws.close(code, "closing"); } catch {}
    const s = await this.load();
    if (s) {
      const a = ws.deserializeAttachment() || {};
      if (a.req && s.requests?.some((r) => r.id === a.req)) {
        s.requests = s.requests.filter((r) => r.id !== a.req);
        await this.save();
      }
      this.broadcast();
    }
    this.closing = null;
  }
  async webSocketError() {
    if (await this.load()) this.broadcast();
  }

  async alarm() {
    const s = await this.load();
    if (!s) return;
    const now = Date.now();
    if (s.status === "playing" && s.round && now >= s.round.turnEndsAt - 250) this.autoPlay();
    else if (s.status === "roundover" && s.nextRoundAt && now >= s.nextRoundAt - 250) {
      if (this.active().length >= 2) this.deal();
    }
    await this.save();
    await this.scheduleAlarm();
    this.broadcast();
  }
}
