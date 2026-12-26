import { DurableObject } from "cloudflare:workers";
import { lowestWinners } from "../public/online-rules.js";
export { Table } from "./online.js";

const PACK_LIMITS = { 1: 6, 2: 8 }; // 7 cards each, plus a draw pile
const CODE_CHARS = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";

function randomCode(len = 5) {
  const bytes = crypto.getRandomValues(new Uint8Array(len));
  return Array.from(bytes, (b) => CODE_CHARS[b % CODE_CHARS.length]).join("");
}

function newId() {
  return crypto.randomUUID().slice(0, 8);
}

function newToken() {
  return crypto.randomUUID();
}

function json(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "content-type": "application/json" },
  });
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);

    // Create a new game room
    if (url.pathname === "/api/create" && request.method === "POST") {
      const body = await request.json().catch(() => ({}));
      for (let attempt = 0; attempt < 5; attempt++) {
        const code = randomCode();
        const stub = env.ROOMS.get(env.ROOMS.idFromName(code));
        const res = await stub.fetch("https://room/init", {
          method: "POST",
          body: JSON.stringify({ ...body, code }),
        });
        if (res.status === 409) continue; // code already used, try another
        return res;
      }
      return json({ error: "Could not create a room, please try again." }, 500);
    }

    // ---------- online game ----------
    if (url.pathname === "/api/online/create" && request.method === "POST") {
      const body = await request.json().catch(() => ({}));
      for (let attempt = 0; attempt < 5; attempt++) {
        const code = randomCode(6); // online codes have 6 characters, table-game codes 5
        const res = await env.TABLES.get(env.TABLES.idFromName(code)).fetch("https://table/init", {
          method: "POST",
          body: JSON.stringify({ ...body, code }),
        });
        if (res.status === 409) continue;
        return res;
      }
      return json({ error: "Could not create a game, please try again." }, 500);
    }
    const om = url.pathname.match(/^\/api\/online\/([A-Z0-9]{6})\/ws$/);
    if (om) return env.TABLES.get(env.TABLES.idFromName(om[1])).fetch(request);

    // Live connection to a room: /api/room/CODE/ws, card photo: /api/room/CODE/scan
    const match = url.pathname.match(/^\/api\/room\/([A-Z0-9]{4,8})\/(ws|scan)$/);
    if (match) {
      const code = match[1];
      const stub = env.ROOMS.get(env.ROOMS.idFromName(code));
      return stub.fetch(request);
    }

    if (url.pathname === "/stats") {
      const key = url.searchParams.get("key") || "";
      if (!env.STATS_KEY) return new Response("Stats are not set up yet: add a secret named STATS_KEY in Cloudflare.", { status: 503 });
      if (key !== env.STATS_KEY) return new Response("Not found", { status: 404 });
      const stub = env.STATS.get(env.STATS.idFromName("global"));
      return stub.fetch("https://stats/report");
    }

    if (url.pathname.startsWith("/api/")) {
      return json({ error: "Not found" }, 404);
    }

    return env.ASSETS.fetch(request);
  },
};

export class Room extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    this.state = null;
  }

  // anonymous usage counting: numbers only, no names, codes or emails
  track(metrics) {
    try {
      const stub = this.env.STATS.get(this.env.STATS.idFromName("global"));
      this.ctx.waitUntil(
        stub.fetch("https://stats/track", { method: "POST", body: JSON.stringify(metrics) }).catch(() => {})
      );
    } catch {}
  }

  async load() {
    if (!this.state) this.state = (await this.ctx.storage.get("state")) || null;
    return this.state;
  }

  async save() {
    await this.ctx.storage.put("state", this.state);
  }

  async fetch(request) {
    const url = new URL(request.url);

    if (url.pathname === "/init") {
      const existing = await this.load();
      if (existing) return json({ error: "exists" }, 409);
      const body = await request.json();
      const rounds = clampRounds(body.rounds);
      const penalty = clampPenalty(body.penalty);
      const packs = body.packs == 1 ? 1 : 2;
      const base = {
        code: body.code,
        name: String(body.gameName || "Declare").trim().slice(0, 30) || "Declare",
        status: "lobby",
        totalRounds: rounds,
        penalty,
        packs,
        maxPlayers: PACK_LIMITS[packs],
        rounds: [],
        createdAt: Date.now(),
      };
      if (body.mode === "table") {
        // a shared screen (iPad / TV) that is not a player
        const tableToken = newToken();
        this.state = { ...base, tableToken, hostId: body.tableScores ? "table" : null, players: [] };
        await this.save();
        this.track({ games_created: 1, games_created_table: 1 });
        return json({ code: body.code, tableToken });
      }
      const hostName = String(body.hostName || "Host").trim().slice(0, 20) || "Host";
      const host = { id: newId(), token: newToken(), name: hostName };
      this.state = { ...base, hostId: host.id, players: [host] };
      await this.save();
      this.track({ games_created: 1, players_joined: 1 });
      return json({ code: body.code, playerId: host.id, token: host.token });
    }

    if (url.pathname.endsWith("/scan") && request.method === "POST") {
      const state = await this.load();
      if (!state) return json({ error: "Room not found" }, 404);
      const body = await request.json().catch(() => ({}));
      const p = state.players.find((x) => x.id === body.playerId && x.token === body.token);
      if (!p) return json({ error: "You are not in this game." }, 403);
      if (typeof body.image !== "string" || !body.image.startsWith("data:image/"))
        return json({ error: "No photo received." }, 400);
      if (body.image.length > 2_500_000) return json({ error: "Photo too large." }, 413);
      try {
        const t0 = Date.now();
        const cards = await readCards(this.env, body.image, state.packs || 1);
        this.track({ photo_scans: 1 });
        return json({ cards, ms: Date.now() - t0 });
      } catch (e) {
        return json({ error: "Could not read the cards. Try again or add them by hand." }, 502);
      }
    }

    if (request.headers.get("Upgrade") !== "websocket") {
      return new Response("Expected websocket", { status: 426 });
    }

    const state = await this.load();
    if (!state) return json({ error: "Room not found" }, 404);

    const pair = new WebSocketPair();
    const [client, server] = Object.values(pair);
    this.ctx.acceptWebSocket(server);
    server.serializeAttachment({ playerId: null });
    return new Response(null, { status: 101, webSocket: client });
  }

  async webSocketMessage(ws, raw) {
    const state = await this.load();
    let msg;
    try {
      msg = JSON.parse(raw);
    } catch {
      return;
    }
    const att = ws.deserializeAttachment() || {};
    const me = state.players.find((p) => p.id === att.playerId);
    const isHost = (me && me.id === state.hostId) || (att.table && state.hostId === "table");
    const fail = (error) => ws.send(JSON.stringify({ type: "error", error }));

    switch (msg.type) {
      case "join": {
        const name = String(msg.name || "").trim().slice(0, 20);
        if (!name) return fail("Please enter your name.");
        if (state.status === "finished") return fail("This game has finished. Ask the host for the new game's code.");
        const open = state.status === "lobby" || (state.status === "playing" && state.rounds.length === 0);
        if (!open) {
          // rounds have been played: the scanner says who they are, the host approves
          return ws.send(JSON.stringify({ type: "needApproval", players: state.players.map((p) => ({ id: p.id, name: p.name, left: !!p.left })), highest: highestTotal(state) }));
        }
        const limit = state.maxPlayers || 10;
        if (active(state).length >= limit)
          return fail(`This game is full (${limit} players max with ${state.packs === 1 ? "1 pack" : "2 packs"}).`);
        if (active(state).some((p) => p.name.toLowerCase() === name.toLowerCase()))
          return fail("That name is taken in this game, try another.");
        const p = { id: newId(), token: newToken(), name };
        state.players.push(p);
        if (!state.hostId) state.hostId = p.id; // table screen game: first player becomes host
        this.track({ players_joined: 1 });
        ws.serializeAttachment({ playerId: p.id });
        ws.send(JSON.stringify({ type: "joined", playerId: p.id, token: p.token, code: state.code }));
        break;
      }
      case "rejoin": {
        const p = state.players.find((x) => x.id === msg.playerId && x.token === msg.token && !x.left);
        if (!p) return ws.send(JSON.stringify({ type: "kicked" }));
        ws.serializeAttachment({ playerId: p.id });
        ws.send(JSON.stringify({ type: "joined", playerId: p.id, token: p.token, code: state.code }));
        ws.send(JSON.stringify({ type: "state", state: publicState(state) }));
        return;
      }
      case "table": {
        if (!state.tableToken || msg.token !== state.tableToken) return ws.send(JSON.stringify({ type: "kicked" }));
        ws.serializeAttachment({ table: true });
        ws.send(JSON.stringify({ type: "state", state: publicState(state) }));
        return;
      }
      case "watch": {
        // read-only big screen, anyone with the code
        ws.serializeAttachment({ watch: true });
        this.track({ watch_screens: 1 });
        ws.send(JSON.stringify({ type: "state", state: publicState(state) }));
        return;
      }
      case "request": {
        // asking to come back (claim = an existing player) or to join late as a new player
        if (state.status === "finished") return fail("This game has finished. Ask the host for the new game's code.");
        if (state.status === "lobby" || (state.status === "playing" && state.rounds.length === 0)) return fail("The game is open, just join.");
        state.requests = (state.requests || []).filter((r) => r.id !== att.req);
        let name, claim = null;
        if (msg.claim) {
          const p = state.players.find((x) => x.id === msg.claim);
          if (!p) return fail("Player not found.");
          claim = p.id;
          name = p.name;
        } else {
          name = String(msg.name || "").trim().slice(0, 20);
          if (!name) return fail("Please enter your name.");
          if (active(state).some((p) => p.name.toLowerCase() === name.toLowerCase()))
            return fail("That name is already in this game. If it's you, pick your name from the list.");
          if (active(state).length >= (state.maxPlayers || 10)) return fail("This game is full.");
        }
        if (state.requests.length >= 10) return fail("Too many people are waiting, try again in a minute.");
        const req = { id: newId(), claim, name, at: Date.now() };
        state.requests.push(req);
        ws.serializeAttachment({ req: req.id });
        ws.send(JSON.stringify({ type: "waiting", name }));
        break;
      }
      case "approve": {
        if (!isHost) return fail("Only the host can do that.");
        if (state.status === "finished") return fail("This game has finished.");
        const req = (state.requests || []).find((r) => r.id === msg.reqId);
        if (!req) return fail("That request has gone.");
        state.requests = state.requests.filter((r) => r.id !== req.id);
        let p;
        if (req.claim) {
          p = state.players.find((x) => x.id === req.claim);
          if (!p) return fail("Player not found.");
          if (p.left && active(state).length >= (state.maxPlayers || 10)) return fail("This game is full.");
          p.left = false;
          delete p.leftAfter;
          p.token = newToken(); // the old phone loses the seat
          for (const s of this.ctx.getWebSockets()) {
            const a = s.deserializeAttachment() || {};
            if (a.playerId === p.id) { try { s.send(JSON.stringify({ type: "kicked" })); s.close(1000, "moved"); } catch {} }
          }
        } else {
          if (active(state).length >= (state.maxPlayers || 10)) return fail("This game is full.");
          const start = Math.max(0, Math.min(5000, Math.round(Number(msg.start) || 0)));
          p = { id: newId(), token: newToken(), name: req.name, start, joinedRound: state.rounds.length + 1 };
          state.players.push(p);
          this.track({ players_joined: 1 });
        }
        for (const s of this.ctx.getWebSockets()) {
          const a = s.deserializeAttachment() || {};
          if (a.req === req.id) {
            s.serializeAttachment({ playerId: p.id });
            s.send(JSON.stringify({ type: "joined", playerId: p.id, token: p.token, code: state.code }));
          }
        }
        break;
      }
      case "deny": {
        if (!isHost) return fail("Only the host can do that.");
        const req = (state.requests || []).find((r) => r.id === msg.reqId);
        state.requests = (state.requests || []).filter((r) => r.id !== msg.reqId);
        if (req) for (const s of this.ctx.getWebSockets()) {
          const a = s.deserializeAttachment() || {};
          if (a.req === req.id) { s.serializeAttachment({}); s.send(JSON.stringify({ type: "denied" })); }
        }
        break;
      }
      case "unstart": {
        // undo an accidental Start, only before any round is scored
        if (!isHost) return fail("Only the host can do that.");
        if (state.status !== "playing" || state.rounds.length) return fail("Rounds have already been scored.");
        state.status = "lobby";
        state.pending = {};
        break;
      }
      case "tableLink": {
        // lets a player's phone reconnect a lost table screen
        if (!state.tableToken) return fail("This game has no table screen.");
        if (!me || (state.hostId !== me.id && state.hostId !== "table")) return fail("Only the host can do that.");
        return ws.send(JSON.stringify({ type: "tableLink", token: state.tableToken }));
      }
      case "start": {
        if (!isHost) return fail("Only the host can do that.");
        if (active(state).length < 2) return fail("You need at least 2 players.");
        if (!state.hostId) state.hostId = active(state)[0].id;
        state.status = "playing";
        this.track({ games_started: 1, players_in_started: active(state).length });
        break;
      }
      case "kick": {
        if (!isHost) return fail("Only the host can do that.");
        if (msg.playerId === state.hostId) return fail("The host can't remove themselves.");
        removePlayer(state, msg.playerId);
        for (const s of this.ctx.getWebSockets()) {
          const a = s.deserializeAttachment() || {};
          if (a.playerId === msg.playerId) {
            s.send(JSON.stringify({ type: "kicked" }));
            s.close(1000, "removed");
          }
        }
        break;
      }
      case "leave": {
        if (!me) return;
        removePlayer(state, me.id);
        ws.serializeAttachment({});
        try { ws.close(1000, "left"); } catch {}
        break;
      }
      case "makeHost": {
        if (!isHost) return fail("Only the host can do that.");
        if (msg.playerId === "table") {
          if (!state.tableToken) return fail("There is no table screen in this game.");
        } else if (!active(state).some((p) => p.id === msg.playerId)) return fail("Player not found.");
        state.hostId = msg.playerId;
        break;
      }
      case "saveRound": {
        if (!isHost) return fail("Only the host can enter scores.");
        if (state.status !== "playing") return fail("The game is not running.");
        const index = Number.isInteger(msg.index) ? msg.index : state.rounds.length;
        if (index < 0 || index > state.rounds.length || index >= state.totalRounds)
          return fail("Invalid round.");
        const counts = {};
        for (const [id, pend] of Object.entries(state.pending || {}))
          if (pend.round === index && Array.isArray(pend.cards) && pend.cards.length) counts[id] = pend.cards.length;
        const round = buildRound(state, msg.points, msg.declarer, counts);
        if (round.error) return fail(round.error);
        const isNew = index === state.rounds.length;
        state.rounds[index] = round;
        state.pending = {};
        if (state.rounds.length >= state.totalRounds) {
          state.status = "finished";
          // anyone still waiting to get in is told the game is over
          for (const s of this.ctx.getWebSockets()) {
            const x = s.deserializeAttachment() || {};
            if (x.req) { s.serializeAttachment({}); s.send(JSON.stringify({ type: "error", error: "This game has finished. Ask the host for the new game's code." })); }
          }
          state.requests = [];
        }
        if (isNew) this.track(state.status === "finished" ? { rounds_saved: 1, games_finished: 1 } : { rounds_saved: 1 });
        break;
      }
      case "editRound": {
        // allows fixing a round after the game finished
        if (!isHost) return fail("Only the host can enter scores.");
        const index = msg.index;
        if (!Number.isInteger(index) || index < 0 || index >= state.rounds.length) return fail("Invalid round.");
        const round = buildRound(state, msg.points, msg.declarer, state.rounds[index].cards || {});
        if (round.error) return fail(round.error);
        state.rounds[index] = round;
        break;
      }
      case "rematch": {
        if (!isHost) return fail("Only the host can do that.");
        // a fresh game: everyone back to 0, late starting scores don't carry over
        for (const p of state.players) { delete p.start; delete p.joinedRound; }
        state.requests = [];
        state.rounds = [];
        state.pending = {};
        state.status = "playing";
        this.track({ rematches: 1, games_started: 1, players_in_started: active(state).length });
        if (msg.totalRounds) state.totalRounds = clampRounds(msg.totalRounds);
        break;
      }
      case "submitPoints": {
        if (!me) return fail("Join the game first.");
        if (state.status !== "playing") return fail("The game is not running.");
        const pts = Number(msg.points);
        if (!Number.isFinite(pts) || pts < 0 || pts > 500) return fail("Invalid points.");
        const cards = Array.isArray(msg.cards) ? msg.cards.map(String).slice(0, 20) : [];
        state.pending = state.pending || {};
        state.pending[me.id] = { points: Math.round(pts), cards, round: state.rounds.length };
        break;
      }
      case "ping":
        return ws.send(JSON.stringify({ type: "pong" }));
      default:
        return;
    }

    await this.save();
    this.broadcast();
  }

  async webSocketClose(ws, code) {
    try {
      ws.close(code, "closing");
    } catch {}
    // someone waiting for approval went away: drop their request
    const a = ws.deserializeAttachment() || {};
    if (a.req) {
      const state = await this.load();
      if (state?.requests?.some((r) => r.id === a.req)) {
        state.requests = state.requests.filter((r) => r.id !== a.req);
        await this.save();
        this.broadcast();
      }
    }
  }

  broadcast() {
    const payload = JSON.stringify({ type: "state", state: publicState(this.state) });
    for (const s of this.ctx.getWebSockets()) {
      const a = s.deserializeAttachment() || {};
      if (!a.playerId && !a.table && !a.watch) continue;
      try {
        s.send(payload);
      } catch {}
    }
  }
}

function highestTotal(state) {
  const t = {};
  for (const p of active(state)) t[p.id] = p.start || 0;
  for (const r of state.rounds) for (const [id, v] of Object.entries(r.final)) if (id in t) t[id] += v;
  const vals = Object.values(t);
  return vals.length ? Math.max(...vals) : 0;
}

function active(state) {
  return state.players.filter((p) => !p.left);
}

// remove a player: gone completely before the game starts, hidden from then on (past rounds keep their history)
function removePlayer(state, id) {
  const p = state.players.find((x) => x.id === id);
  if (!p) return;
  if (state.status === "lobby") state.players = state.players.filter((x) => x.id !== id);
  else {
    p.left = true;
    p.leftAfter = state.rounds.length; // rounds they played
  }
  if (state.pending) delete state.pending[id];
  if (state.hostId === id) {
    const next = active(state)[0];
    state.hostId = state.tableToken ? "table" : next ? next.id : null;
  }
}

function clampRounds(n) {
  n = parseInt(n, 10);
  if (!Number.isFinite(n) || n < 5) n = 5;
  n = Math.min(100, Math.round(n / 5) * 5);
  return n;
}

function clampPenalty(n) {
  n = parseInt(n, 10);
  if (!Number.isFinite(n) || n < 0) n = 80;
  return Math.min(1000, n);
}

// points: { playerId: number } card points each player held this round
// declarer: playerId of the person who declared (optional)
function buildRound(state, points, declarer, counts = {}) {
  const raw = {};
  for (const p of active(state)) {
    const v = Number(points?.[p.id]);
    if (!Number.isFinite(v) || v < 0) return { error: `Enter points for ${p.name}.` };
    raw[p.id] = Math.round(v);
  }
  const final = { ...raw };
  let result = null;
  let lowest = [];
  if (declarer && raw[declarer] !== undefined) {
    const others = active(state).filter((p) => p.id !== declarer).map((p) => raw[p.id]);
    const lowestOther = Math.min(...others);
    if (raw[declarer] <= lowestOther) { // a tie goes to the declarer
      final[declarer] = 0;
      result = "won";
    } else {
      final[declarer] = state.penalty;
      result = "wrong";
      // the lowest of the others scores 0 (fewer cards breaks a tie when known)
      lowest = lowestWinners(raw, declarer, counts);
      for (const id of lowest) final[id] = 0;
    }
  }
  return { raw, final, declarer: declarer || null, result, lowest, cards: counts, at: Date.now() };
}

function publicState(state) {
  const totals = {};
  const all = {};
  for (const p of state.players) all[p.id] = p.start || 0;
  for (const r of state.rounds) {
    for (const [id, v] of Object.entries(r.final)) if (id in all) all[id] += v;
  }
  for (const p of active(state)) totals[p.id] = all[p.id];
  const leftPlayers = state.players
    .filter((p) => p.left)
    .map((p) => ({ id: p.id, name: p.name, total: all[p.id], rounds: p.leftAfter || 0, start: p.start || 0, joinedRound: p.joinedRound || 0 }));
  return {
    code: state.code,
    name: state.name,
    status: state.status,
    totalRounds: state.totalRounds,
    penalty: state.penalty,
    hostId: state.hostId,
    packs: state.packs || 2,
    maxPlayers: state.maxPlayers || 10,
    hasTable: !!state.tableToken,
    players: active(state).map((p) => ({ id: p.id, name: p.name, start: p.start || 0, joinedRound: p.joinedRound || 0 })),
    requests: (state.requests || []).map((r) => ({ id: r.id, name: r.name, claim: r.claim })),
    highest: highestTotal(state),
    rounds: state.rounds,
    pending: state.pending || {},
    totals,
    leftPlayers,
  };
}

// ---------- card photo reading (Cloudflare Workers AI) ----------
const RANK_VALUES = { A: 1, J: 11, Q: 12, K: 13 };
for (let n = 2; n <= 10; n++) RANK_VALUES[String(n)] = n;

const CARD_PROMPT = `This photo shows a player's playing cards, fanned in a hand or spread on a table.
Each physical card has its rank and suit printed in TWO corners (top-left and bottom-right). Those two corners belong to the SAME card, so count every card only once.
Work card by card from left to right. For each card write its rank and suit, for example "7S" (seven of spades), "10H", "QD", "AC".
Ranks: A 2 3 4 5 6 7 8 9 10 J Q K. Suits: S spades, H hearts, D diamonds, C clubs.
Only list cards whose face you can actually see. Ignore card backs, the table and anything else. Do not guess hidden cards.
Reply with JSON only, exactly in this form: {"count": 3, "cards": ["7S", "10H", "QD"]}`;

const VISION_MODELS = ["@cf/qwen/qwen3.8-27b", "@cf/meta/llama-4-scout-17b-16e-instruct"];

async function readCards(env, dataUrl, packs = 1) {
  // try the stronger model first, fall back to the older one if it fails or finds nothing
  for (const model of VISION_MODELS) {
    try {
      const opts = {
        messages: [{ role: "user", content: [{ type: "text", text: CARD_PROMPT }, { type: "image_url", image_url: { url: dataUrl } }] }],
        max_tokens: model.includes("qwen") ? 1500 : 300,
        temperature: 0,
      };
      if (model.includes("qwen")) opts.reasoning_effort = "low";
      const result = await env.AI.run(model, opts);
      const answer = result?.choices?.[0]?.message?.content ?? result?.response ?? result;
      const cards = parseCards(answer, packs);
      if (cards.length) return cards;
    } catch (e) {
      console.log("card reader failed", model, String(e));
    }
  }
  return [];
}

export function parseCards(answer, packs = 1) {
  let list = null;
  if (answer && typeof answer === "object" && Array.isArray(answer.cards)) list = answer.cards;
  else {
    const text = String(answer ?? "").replace(/<think>[\s\S]*?<\/think>/g, "");
    const all = [...text.matchAll(/\{[^{}]*"cards"[^{}]*\}/g)];
    for (const m of all.reverse()) {
      try {
        const obj = JSON.parse(m[0]);
        if (Array.isArray(obj.cards)) { list = obj.cards; break; }
      } catch {}
    }
    if (!list) list = text.match(/\b(10|[2-9]|[AJQK])\b/gi) || [];
  }
  const out = [];
  const seen = {};
  for (let c of list) {
    c = String(c).trim().toUpperCase().replace("♠", "S").replace("♥", "H").replace("♦", "D").replace("♣", "C");
    c = c.replace(/^ACE/, "A").replace(/^JACK/, "J").replace(/^QUEEN/, "Q").replace(/^KING/, "K");
    const m = c.match(/^(10|[2-9]|1|[AJQK])\s*(?:OF\s*)?([SHDC])?/);
    if (!m) continue;
    const rank = m[1] === "1" ? "A" : m[1];
    if (!(rank in RANK_VALUES)) continue;
    // the same card (rank + suit) can appear at most once per pack: drop repeats from double-read corners
    if (m[2]) {
      const key = rank + m[2];
      seen[key] = (seen[key] || 0) + 1;
      if (seen[key] > packs) continue;
    }
    out.push(rank);
  }
  return out.slice(0, 20);
}

// ---------- anonymous usage stats (one shared counter store) ----------
const METRICS = [
  ["games_created", "Games created"],
  ["games_created_table", "Big screen games"],
  ["games_started", "Games started"],
  ["games_finished", "Games finished"],
  ["players_joined", "Players joined"],
  ["rounds_saved", "Rounds played"],
  ["photo_scans", "Card photos read"],
  ["watch_screens", "Extra screens opened"],
  ["rematches", "Rematches"],
  ["online_created", "Online games created"],
  ["online_started", "Online games started"],
  ["online_rounds", "Online rounds played"],
  ["online_finished", "Online games finished"],
];

function istDay(offsetDays = 0) {
  const d = new Date(Date.now() + 5.5 * 3600 * 1000 - offsetDays * 86400 * 1000);
  return d.toISOString().slice(0, 10);
}

export class Stats extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    this.ctx.storage.sql.exec(
      "CREATE TABLE IF NOT EXISTS daily (day TEXT NOT NULL, metric TEXT NOT NULL, n INTEGER NOT NULL DEFAULT 0, PRIMARY KEY (day, metric))"
    );
  }

  async fetch(request) {
    const url = new URL(request.url);
    if (url.pathname === "/track" && request.method === "POST") {
      const metrics = await request.json().catch(() => ({}));
      const day = istDay();
      for (const [m, n] of Object.entries(metrics)) {
        if (!METRICS.some(([k]) => k === m) && m !== "players_in_started" && m !== "online_players") continue;
        const v = Math.max(0, Math.min(1000, Number(n) || 0));
        if (!v) continue;
        this.ctx.storage.sql.exec(
          "INSERT INTO daily (day, metric, n) VALUES (?, ?, ?) ON CONFLICT(day, metric) DO UPDATE SET n = n + excluded.n",
          day, m, v
        );
      }
      return new Response("ok");
    }
    if (url.pathname === "/report") return new Response(this.report(), { headers: { "content-type": "text/html; charset=utf-8" } });
    return new Response("Not found", { status: 404 });
  }

  sum(metric, fromDay) {
    const row = fromDay
      ? this.ctx.storage.sql.exec("SELECT COALESCE(SUM(n),0) AS n FROM daily WHERE metric = ? AND day >= ?", metric, fromDay).one()
      : this.ctx.storage.sql.exec("SELECT COALESCE(SUM(n),0) AS n FROM daily WHERE metric = ?", metric).one();
    return row.n;
  }

  report() {
    const ranges = [["Today", istDay(0)], ["Last 7 days", istDay(6)], ["Last 30 days", istDay(29)], ["All time", null]];
    const avg = (from) => {
      const g = this.sum("games_started", from);
      return g ? (this.sum("players_in_started", from) / g).toFixed(1) : "–";
    };
    let summary = `<table><thead><tr><th></th>${ranges.map(([l]) => `<th>${l}</th>`).join("")}</tr></thead><tbody>`;
    for (const [m, label] of METRICS) {
      summary += `<tr><th>${label}</th>${ranges.map(([, f]) => `<td>${this.sum(m, f)}</td>`).join("")}</tr>`;
    }
    summary += `<tr><th>Average players per game</th>${ranges.map(([, f]) => `<td>${avg(f)}</td>`).join("")}</tr></tbody></table>`;

    const days = [];
    for (let i = 0; i < 14; i++) days.push(istDay(i));
    const show = ["games_created", "games_started", "games_finished", "players_joined", "rounds_saved", "photo_scans"];
    const byDay = {};
    for (const r of this.ctx.storage.sql.exec("SELECT day, metric, n FROM daily WHERE day >= ?", days[13]).toArray()) {
      (byDay[r.day] ||= {})[r.metric] = r.n;
    }
    let daily = `<table><thead><tr><th>Day</th>${show.map((m) => `<th>${METRICS.find(([k]) => k === m)[1]}</th>`).join("")}</tr></thead><tbody>`;
    for (const d of days) daily += `<tr><th>${d}</th>${show.map((m) => `<td>${byDay[d]?.[m] || 0}</td>`).join("")}</tr>`;
    daily += `</tbody></table>`;

    return `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><meta name="robots" content="noindex">
<title>Declare usage</title><style>
:root{color-scheme:light dark}body{font-family:-apple-system,BlinkMacSystemFont,Segoe UI,Roboto,Arial,sans-serif;margin:0;padding:24px;max-width:960px;margin:auto}
h1{margin:0 0 4px}p{color:#888;margin:0 0 20px}h2{margin:28px 0 8px;font-size:18px}
.wrap{overflow-x:auto}table{border-collapse:collapse;width:100%;font-variant-numeric:tabular-nums}
th,td{padding:8px 10px;border-bottom:1px solid rgba(128,128,128,.25);text-align:right;white-space:nowrap}th:first-child{text-align:left}thead th{font-size:13px;color:#888}
</style></head><body><h1>Declare usage</h1><p>Anonymous counts only. Days are India time. Updated ${new Date().toISOString().slice(0, 16).replace("T", " ")} UTC.</p>
<h2>Summary</h2><div class="wrap">${summary}</div><h2>Last 14 days</h2><div class="wrap">${daily}</div></body></html>`;
  }
}
