import { DurableObject } from "cloudflare:workers";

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

    // Live connection to a room: /api/room/CODE/ws, card photo: /api/room/CODE/scan
    const match = url.pathname.match(/^\/api\/room\/([A-Z0-9]{4,8})\/(ws|scan)$/);
    if (match) {
      const code = match[1];
      const stub = env.ROOMS.get(env.ROOMS.idFromName(code));
      return stub.fetch(request);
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
        return json({ code: body.code, tableToken });
      }
      const hostName = String(body.hostName || "Host").trim().slice(0, 20) || "Host";
      const host = { id: newId(), token: newToken(), name: hostName };
      this.state = { ...base, hostId: host.id, players: [host] };
      await this.save();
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
        const cards = await readCards(this.env, body.image);
        return json({ cards });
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
        if (state.status !== "lobby") return fail("This game has already started.");
        const limit = state.maxPlayers || 10;
        if (active(state).length >= limit)
          return fail(`This game is full (${limit} players max with ${state.packs === 1 ? "1 pack" : "2 packs"}).`);
        if (active(state).some((p) => p.name.toLowerCase() === name.toLowerCase()))
          return fail("That name is taken in this game, try another.");
        const p = { id: newId(), token: newToken(), name };
        state.players.push(p);
        if (!state.hostId) state.hostId = p.id; // table screen game: first player becomes host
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
        ws.send(JSON.stringify({ type: "state", state: publicState(state) }));
        return;
      }
      case "start": {
        if (!isHost) return fail("Only the host can do that.");
        if (active(state).length < 2) return fail("You need at least 2 players.");
        if (!state.hostId) state.hostId = active(state)[0].id;
        state.status = "playing";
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
        const round = buildRound(state, msg.points, msg.declarer);
        if (round.error) return fail(round.error);
        state.rounds[index] = round;
        state.pending = {};
        if (state.rounds.length >= state.totalRounds) state.status = "finished";
        break;
      }
      case "editRound": {
        // allows fixing a round after the game finished
        if (!isHost) return fail("Only the host can enter scores.");
        const index = msg.index;
        if (!Number.isInteger(index) || index < 0 || index >= state.rounds.length) return fail("Invalid round.");
        const round = buildRound(state, msg.points, msg.declarer);
        if (round.error) return fail(round.error);
        state.rounds[index] = round;
        break;
      }
      case "rematch": {
        if (!isHost) return fail("Only the host can do that.");
        state.rounds = [];
        state.pending = {};
        state.status = "playing";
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
function buildRound(state, points, declarer) {
  const raw = {};
  for (const p of active(state)) {
    const v = Number(points?.[p.id]);
    if (!Number.isFinite(v) || v < 0) return { error: `Enter points for ${p.name}.` };
    raw[p.id] = Math.round(v);
  }
  const final = { ...raw };
  let result = null;
  if (declarer && raw[declarer] !== undefined) {
    const others = active(state).filter((p) => p.id !== declarer).map((p) => raw[p.id]);
    const lowestOther = Math.min(...others);
    if (raw[declarer] < lowestOther) {
      final[declarer] = 0;
      result = "won";
    } else {
      final[declarer] = state.penalty;
      result = "wrong";
    }
  }
  return { raw, final, declarer: declarer || null, result, at: Date.now() };
}

function publicState(state) {
  const totals = {};
  const all = {};
  for (const p of state.players) all[p.id] = 0;
  for (const r of state.rounds) {
    for (const [id, v] of Object.entries(r.final)) if (id in all) all[id] += v;
  }
  for (const p of active(state)) totals[p.id] = all[p.id];
  const leftPlayers = state.players
    .filter((p) => p.left)
    .map((p) => ({ id: p.id, name: p.name, total: all[p.id], rounds: p.leftAfter || 0 }));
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
    players: active(state).map((p) => ({ id: p.id, name: p.name })),
    rounds: state.rounds,
    pending: state.pending || {},
    totals,
    leftPlayers,
  };
}

// ---------- card photo reading (Cloudflare Workers AI) ----------
const RANK_VALUES = { A: 1, J: 11, Q: 12, K: 13 };
for (let n = 2; n <= 10; n++) RANK_VALUES[String(n)] = n;

const CARD_PROMPT = `This photo shows playing cards from a card game, held in a hand or laid on a table.
List every card you can see. For each card give only its rank: A, 2, 3, 4, 5, 6, 7, 8, 9, 10, J, Q or K. Ignore suits.
Count each physical card once, even if it overlaps another card. Do not include the backs of cards.
Reply with JSON only, in exactly this form: {"cards": ["A", "7", "K"]}`;

async function readCards(env, dataUrl) {
  const result = await env.AI.run("@cf/meta/llama-4-scout-17b-16e-instruct", {
    messages: [
      {
        role: "user",
        content: [
          { type: "text", text: CARD_PROMPT },
          { type: "image_url", image_url: { url: dataUrl } },
        ],
      },
    ],
    max_tokens: 200,
    temperature: 0,
  });
  return parseCards(result?.response ?? result);
}

export function parseCards(answer) {
  let list = null;
  if (answer && typeof answer === "object" && Array.isArray(answer.cards)) list = answer.cards;
  else {
    const text = String(answer ?? "");
    const m = text.match(/\{[\s\S]*\}/);
    if (m) {
      try {
        const obj = JSON.parse(m[0]);
        if (Array.isArray(obj.cards)) list = obj.cards;
      } catch {}
    }
    if (!list) list = text.match(/\b(10|[2-9]|[AJQK])\b/gi) || [];
  }
  const out = [];
  for (let c of list) {
    c = String(c).trim().toUpperCase();
    if (c === "ACE") c = "A";
    else if (c === "JACK") c = "J";
    else if (c === "QUEEN") c = "Q";
    else if (c === "KING") c = "K";
    else c = c.replace(/[^0-9AJQK]/g, "");
    if (c === "1") c = "A";
    if (c in RANK_VALUES) out.push(c);
  }
  return out.slice(0, 20);
}
