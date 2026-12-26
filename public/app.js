(() => {
  const $ = (id) => document.getElementById(id);
  const STORE = "declare.session";
  const NAME = "declare.name";
  const RECENT = "declare.recent"; // games this device was in, so a closed tab can find its way back

  let session = load(STORE); // { code, playerId, token }
  let state = null;
  let ws = null;
  let retry = 0;
  let pendingJoin = null; // { code, name }
  let editIndex = null; // round index being edited
  let showTable = false;

  function load(k) {
    try { return JSON.parse(localStorage.getItem(k)); } catch { return null; }
  }
  function store(k, v) {
    try { v == null ? localStorage.removeItem(k) : localStorage.setItem(k, JSON.stringify(v)); } catch {}
  }

  // ---------- recent games ----------
  const RECENT_MS = 2 * 86400 * 1000;
  const kindOf = (x) => (x.table ? "table" : x.watch ? "watch" : "player");
  function recentList() {
    const l = load(RECENT);
    return Array.isArray(l) ? l.filter((r) => r && r.code && Date.now() - (r.at || 0) < RECENT_MS) : [];
  }
  function remember(sess, name) {
    if (!sess?.code) return;
    const l = recentList().filter((r) => !(r.code === sess.code && kindOf(r) === kindOf(sess)));
    l.unshift({ ...sess, name: name || "Declare", at: Date.now() });
    store(RECENT, l.slice(0, 6));
  }
  function forget(sess) {
    if (!sess?.code) return;
    store(RECENT, recentList().filter((r) => !(r.code === sess.code && kindOf(r) === kindOf(sess))));
  }
  function renderRecent() {
    const l = recentList().filter((r) => !(session && r.code === session.code && kindOf(r) === kindOf(session) && state));
    const box = $("recent");
    box.classList.toggle("hidden", !l.length);
    if (!l.length) return;
    const label = (r) => (r.table ? "Back to scoreboard" : r.watch ? "Back to scoreboard (watch)" : "Back to game");
    box.innerHTML = `<p class="muted small">Your recent games</p>` + l.map((r, i) =>
      `<button class="btn" data-recent="${i}"><span>${label(r)}: ${esc(r.name)}</span><small>${esc(r.code)}</small></button>`).join("");
    box.querySelectorAll("[data-recent]").forEach((b) => (b.onclick = () => {
      const r = l[Number(b.dataset.recent)];
      const { name, at, ...sess } = r;
      session = sess;
      store(STORE, session);
      connect();
    }));
  }

  // keep the game in the address bar, so a refresh or a reopened tab comes back to it
  function syncUrl() {
    if (!session?.code) return;
    let url = "/";
    if (session.table) url = `/?screen=${session.code}#${session.tableToken}`;
    else if (session.watch) url = `/?watch=${session.code}`;
    else if (session.playerId) url = `/?join=${session.code}`;
    if (location.pathname + location.search + location.hash !== url) {
      try { history.replaceState(null, "", url); } catch {}
    }
  }

  // ---------- screens ----------
  const screens = ["home", "offline", "setup", "join", "lobby", "game", "display"];
  function show(name) {
    for (const s of screens) $("screen-" + s).classList.toggle("hidden", s !== name);
    window.scrollTo(0, 0);
  }
  document.querySelectorAll("[data-go]").forEach((b) =>
    b.addEventListener("click", () => show(b.dataset.go))
  );

  function toast(text) {
    const t = $("toast");
    t.textContent = text;
    t.classList.remove("hidden");
    clearTimeout(toast.timer);
    toast.timer = setTimeout(() => t.classList.add("hidden"), 3000);
  }

  let setupMode = "player";
  function openSetup(mode) {
    setupMode = mode;
    const table = mode === "table";
    $("setup-title").textContent = table ? "Big screen mode" : "New game";
    $("setup-table-note").classList.toggle("hidden", !table);
    $("setup-name-wrap").classList.toggle("hidden", table);
    $("setup-scorer-wrap").classList.toggle("hidden", !table);
    updateScorerHint();
    show("setup");
  }
  function updateScorerHint() {
    const table = setupMode === "table";
    const onScreen = $("setup-scorer").value === "table";
    $("setup-scorer-hint").classList.toggle("hidden", !table);
    $("setup-scorer-hint").textContent = onScreen
      ? "This screen will show the score boxes next to the scoreboard. Players can still count their cards on their phones and send the totals here."
      : "The first player to join will type in the scores on their phone. You can hand this over to anyone later from Menu.";
  }
  $("setup-scorer").addEventListener("change", updateScorerHint);
  $("btn-new-game").addEventListener("click", () => openSetup("player"));
  $("btn-new-table").addEventListener("click", () => openSetup("table"));

  const savedName = load(NAME) || "";
  $("setup-name").value = savedName;
  $("join-name").value = savedName;

  // ---------- create ----------
  $("btn-create").addEventListener("click", async () => {
    const table = setupMode === "table";
    const hostName = $("setup-name").value.trim();
    if (!table && !hostName) return toast("Enter your name");
    if (!table) store(NAME, hostName);
    $("btn-create").disabled = true;
    try {
      const res = await fetch("/api/create", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          hostName,
          gameName: $("setup-game").value.trim(),
          rounds: $("setup-rounds").value,
          penalty: $("setup-penalty").value,
          packs: $("setup-packs").value,
          mode: table ? "table" : "player",
          tableScores: $("setup-scorer").value === "table",
        }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || "Could not create game");
      if (table && !data.tableToken) throw new Error("The app is still updating. Wait a minute, then reload the page and try again.");
      session = table
        ? { code: data.code, table: true, tableToken: data.tableToken }
        : { code: data.code, playerId: data.playerId, token: data.token };
      store(STORE, session);
      connect();
    } catch (e) {
      toast(e.message);
    } finally {
      $("btn-create").disabled = false;
    }
  });

  // ---------- join ----------
  $("join-code").addEventListener("input", (e) => {
    e.target.value = e.target.value.toUpperCase().replace(/[^A-Z0-9]/g, "");
  });
  // join button: show it's working, and keep any failure on screen
  let joinTimer = null;
  function joinBusy(on) {
    const b = $("btn-join");
    b.disabled = on;
    b.textContent = on ? "Connecting…" : "Join";
    clearTimeout(joinTimer);
    if (on) {
      $("join-msg").classList.add("hidden");
      joinTimer = setTimeout(() => joinFailed("Couldn't reach the game. Check your internet and tap Join again."), 12000);
    }
  }
  function joinFailed(text) {
    if (pendingJoin && ws) { ws.onclose = null; try { ws.close(); } catch {} ws = null; }
    pendingJoin = null;
    joinBusy(false);
    $("pick").classList.add("hidden");
    $("join-msg").textContent = text;
    $("join-msg").classList.remove("hidden");
  }

  $("btn-join").addEventListener("click", () => {
    if ($("btn-join").disabled) return;
    const code = $("join-code").value.trim().toUpperCase();
    const name = $("join-name").value.trim();
    if (code.length === 6) { location.href = `/online?join=${code}`; return; } // online games have 6-character codes
    if (code.length < 4) return toast("Enter the game code");
    if (!name) return toast("Enter your name");
    store(NAME, name);
    session = null;
    store(STORE, null);
    pendingJoin = { code, name };
    joinBusy(true);
    connect(code);
  });

  // ---------- rejoin ----------
  // the recent games list replaces the single "Rejoin last table game" button
  try { if (JSON.parse(localStorage.getItem("declare.online"))) $("btn-rejoin-online").classList.remove("hidden"); } catch {}
  document.querySelector(".mode-card.online")?.addEventListener("click", (e) => {
    e.preventDefault();
    const href = e.currentTarget.getAttribute("href");
    import("/sfx.js?v=7").then((sfx) => { sfx.unlock(); sfx.shuffle(6); }).catch(() => {});
    setTimeout(() => { location.href = href; }, 120);
  });
  $("btn-rejoin-online").addEventListener("click", () => { location.href = "/online"; });
  $("btn-rejoin").addEventListener("click", () => connect());

  document.querySelectorAll(".btn-leave").forEach((b) =>
    b.addEventListener("click", () => {
      if (!confirmLeave()) return;
      leave();
    })
  );
  function confirmLeave() {
    if (isScreen()) return window.confirm("Close the scoreboard on this screen? The game carries on for the players.");
    if (state && amHost() && state.status !== "finished") {
      const next = state.hasTable ? "the table screen" : (state.players.find((p) => p.id !== session.playerId)?.name || "another player");
      return window.confirm(`Leave this game? You are entering the scores, so that job will pass to ${next}.`);
    }
    return window.confirm("Leave this game? Your name will be removed from the players list.");
  }
  function leave() {
    if (session?.playerId && ws && ws.readyState === 1) ws.send(JSON.stringify({ type: "leave" }));
    forget(session);
    try { history.replaceState(null, "", "/"); } catch {}
    session = null;
    state = null;
    store(STORE, null);
    if (ws) { ws.onclose = null; ws.close(); ws = null; }
    $("sheet").classList.add("hidden");
    $("conn").classList.add("hidden");
    $("btn-rejoin").classList.add("hidden");
    releaseWake();
    show("home");
    renderRecent();
  }

  // ---------- connection ----------
  let watchdog = null;
  function connect(codeOverride) {
    const code = codeOverride || session?.code;
    if (!code) return;
    clearTimeout(watchdog);
    const hadState = !!state;
    watchdog = setTimeout(() => {
      if (!state && !hadState) toast("Still connecting… if this keeps happening, reload the page.");
    }, 7000);
    if (ws) { ws.onclose = null; ws.close(); }
    const proto = location.protocol === "https:" ? "wss" : "ws";
    ws = new WebSocket(`${proto}://${location.host}/api/room/${code}/ws`);

    ws.onopen = () => {
      retry = 0;
      $("conn").classList.add("hidden");
      if (pendingJoin) {
        ws.send(JSON.stringify({ type: "join", name: pendingJoin.name }));
      } else if (session?.table) {
        ws.send(JSON.stringify({ type: "table", token: session.tableToken }));
      } else if (session?.watch) {
        ws.send(JSON.stringify({ type: "watch" }));
      } else if (session) {
        ws.send(JSON.stringify({ type: "rejoin", playerId: session.playerId, token: session.token }));
      }
    };

    ws.onmessage = (ev) => {
      lastHeard = Date.now();
      const msg = JSON.parse(ev.data);
      if (msg.type === "joined") {
        session = { code: msg.code, playerId: msg.playerId, token: msg.token };
        store(STORE, session);
        pendingJoin = null;
        joinBusy(false);
        $("join-msg").classList.add("hidden");
        $("pick").classList.add("hidden");
      } else if (msg.type === "state") {
        state = msg.state;
        if (session) { remember(session, state.name); syncUrl(); }
        render();
      } else if (msg.type === "needApproval") {
        showPick(msg);
      } else if (msg.type === "waiting") {
        $("pick-choose").classList.add("hidden");
        $("pick-wait").classList.remove("hidden");
        $("pick-wait-text").textContent = `${msg.name}, the host has been asked to let you in. Keep this page open.`;
      } else if (msg.type === "denied") {
        show("join");
        joinFailed("The host didn't let you in.");
      } else if (msg.type === "tableLink") {
        const url = `${location.origin}/?screen=${state.code}#${msg.token}`;
        $("sheet-table-qr").innerHTML = qrSvg(url, 4);
        $("sheet-table-qr").classList.remove("hidden");
        $("btn-table-link").classList.add("hidden");
      } else if (msg.type === "error") {
        // e.g. name taken while choosing: stay on the sheet and try again
        if (pendingJoin && pendingJoin.asked && $("pick-wait").classList.contains("hidden")) toast(msg.error);
        else if (pendingJoin) joinFailed(msg.error);
        else toast(msg.error);
      } else if (msg.type === "kicked") {
        const wasPlayer = session && session.playerId ? session.code : null;
        toast(session?.table ? "This screen was disconnected from the game" : "You are no longer in this game");
        leave();
        if (wasPlayer) {
          // e.g. an old saved seat that was removed: offer to join this game again
          $("join-code").value = wasPlayer;
          show("join");
        }
      }
    };

    ws.onclose = (ev) => {
      if (pendingJoin) {
        joinFailed(pendingJoin.asked ? "Connection lost. Check your internet and tap Join again." : "Couldn't reach the game. Check the code and your internet, then tap Join again.");
        return;
      }
      if (!session) return;
      $("conn").classList.remove("hidden");
      retry = Math.min(retry + 1, 6);
      setTimeout(() => connect(), 500 * retry);
    };
  }

  function send(obj) {
    if (ws && ws.readyState === 1) ws.send(JSON.stringify(obj));
    else toast("Not connected, trying again…");
  }

  // keep the connection alive. iPads and iPhones can leave a dead connection looking "open"
  // after sleep or a network switch, so the screen silently stops updating. If the server
  // hasn't answered for 25 seconds, reconnect.
  let lastHeard = Date.now();
  setInterval(() => {
    if (!session || !ws || document.visibilityState !== "visible") return;
    if (ws.readyState === 1) ws.send('{"type":"ping"}');
    if (ws.readyState <= 1 && Date.now() - lastHeard > 25000) { lastHeard = Date.now(); connect(); }
  }, 10000);
  const wakeUp = () => {
    if (!session || document.visibilityState !== "visible") return;
    // coming back from the background: don't trust the old connection
    if (!ws || ws.readyState > 1 || Date.now() - lastHeard > 12000) { lastHeard = Date.now(); connect(); }
    else if (ws.readyState === 1) ws.send('{"type":"ping"}');
  };
  document.addEventListener("visibilitychange", wakeUp);
  window.addEventListener("pageshow", wakeUp);
  window.addEventListener("online", () => { if (session) { lastHeard = Date.now(); connect(); } });

  // ---------- late joining / coming back ----------
  function showPick(msg) {
    if (!pendingJoin) return;
    pendingJoin.asked = true;
    joinBusy(false);
    // close the keyboard so it can't hide the sheet
    if (document.activeElement && document.activeElement.blur) document.activeElement.blur();
    $("pick-choose").classList.remove("hidden");
    $("pick-wait").classList.add("hidden");
    $("pick-name").value = pendingJoin.name || "";
    const ul = $("pick-list");
    ul.innerHTML = "";
    for (const p of msg.players) {
      const li = document.createElement("li");
      li.innerHTML = `<span>${esc(p.name)}${p.left ? ' <span class="muted small">left</span>' : ""}</span>`;
      const b = document.createElement("button");
      b.className = "btn small";
      b.textContent = "That's me";
      b.onclick = () => ws && ws.send(JSON.stringify({ type: "request", claim: p.id }));
      li.appendChild(b);
      ul.appendChild(li);
    }
    $("pick").classList.remove("hidden");
  }
  $("btn-pick-new").addEventListener("click", () => {
    const name = $("pick-name").value.trim();
    if (!name) return toast("Enter your name");
    store(NAME, name);
    if (ws) ws.send(JSON.stringify({ type: "request", name }));
  });
  $("btn-pick-cancel").addEventListener("click", () => {
    $("pick").classList.add("hidden");
    pendingJoin = null;
    joinBusy(false);
    if (ws) { ws.onclose = null; ws.close(); ws = null; }
  });

  let apReq = null;
  function renderApprovals() {
    const req = amHost() ? (state.requests || [])[0] : null;
    $("approve").classList.toggle("hidden", !req);
    if (!req) { apReq = null; return; }
    if (apReq === req.id) return; // keep what the host typed
    apReq = req.id;
    const back = !!req.claim;
    const wasLeft = back && !state.players.some((p) => p.id === req.claim);
    $("ap-title").textContent = back ? `${req.name} wants to come back` : `${req.name} wants to join`;
    $("ap-text").textContent = back
      ? (wasLeft ? "They left earlier. Their scores so far are kept." : "They are reconnecting from a new phone or browser. The old one will be signed out.")
      : `They join from round ${state.rounds.length + 1}. Missed rounds are blank.`;
    $("ap-start-wrap").classList.toggle("hidden", back);
    $("ap-start-hint").classList.toggle("hidden", back);
    $("ap-start").value = state.highest || 0;
    $("ap-start-hint").textContent = `Filled in with the highest total in the game (${state.highest || 0}). Lower it to help them catch up.`;
  }
  $("btn-ap-yes").addEventListener("click", () => {
    if (!apReq) return;
    send({ type: "approve", reqId: apReq, start: Number($("ap-start").value) || 0 });
    $("approve").classList.add("hidden");
  });
  $("btn-ap-no").addEventListener("click", () => {
    if (!apReq) return;
    send({ type: "deny", reqId: apReq });
    $("approve").classList.add("hidden");
  });
  $("btn-unstart").addEventListener("click", () => {
    if (confirm("Go back to the waiting room so more players can join? No rounds have been scored yet.")) send({ type: "unstart" });
  });
  $("btn-table-link").addEventListener("click", () => send({ type: "tableLink" }));

  // ---------- render ----------
  const nameOf = (id) => id === "table" ? "Table screen" : state.players.find((p) => p.id === id)?.name || "?";
  const amHost = () => !!(state && session && (
    (session.playerId && state.hostId === session.playerId) || (session.table && state.hostId === "table")));
  const isScreen = () => !!(session && (session.table || session.watch));

  function joinUrl() {
    return `${location.origin}/?join=${state.code}`;
  }
  function qrSvg(text, cell) {
    const qr = qrcode(0, "M");
    qr.addData(text);
    qr.make();
    return qr.createSvgTag({ cellSize: cell, margin: 2, scalable: true });
  }

  function render() {
    if (!state) return;
    setTimeout(refreshInstall, 0);
    if (isScreen()) keepAwake();
    if (isScreen() && !amHost()) renderDisplay();
    else if (state.status === "lobby") renderLobby();
    else renderGame();
    renderSheet();
    renderApprovals();
  }

  function renderLobby() {
    show("lobby");
    $("lobby-game").textContent = state.name;
    $("lobby-code").textContent = state.code;
    if ($("lobby-qr").dataset.code !== state.code) {
      $("lobby-qr").innerHTML = qrSvg(joinUrl(), 6);
      $("lobby-qr").dataset.code = state.code;
    }
    $("lobby-count").textContent = `${state.players.length} / ${state.maxPlayers}`;
    const ul = $("lobby-players");
    ul.innerHTML = "";
    for (const p of state.players) {
      const li = document.createElement("li");
      li.innerHTML = `<span>${esc(p.name)}${p.id === state.hostId ? ' <em class="tag">host</em>' : ""}${p.id === session.playerId ? ' <em class="tag me">you</em>' : ""}</span>`;
      if (amHost() && p.id !== state.hostId) {
        const b = document.createElement("button");
        b.className = "btn ghost small";
        b.textContent = "Remove";
        b.onclick = () => { if (confirm(`Remove ${p.name}?`)) send({ type: "kick", playerId: p.id }); };
        li.appendChild(b);
      }
      ul.appendChild(li);
    }
    $("btn-start").classList.toggle("hidden", !amHost());
    $("lobby-wait").classList.toggle("hidden", amHost());
  }

  $("btn-start").addEventListener("click", () => send({ type: "start" }));

  function renderGame() {
    show("game");
    const done = state.rounds.length;
    const finished = state.status === "finished";
    $("game-title").textContent = state.name;
    $("game-sub").textContent = finished
      ? `Finished · ${state.totalRounds} rounds · code ${state.code}`
      : `Round ${Math.min(done + 1, state.totalRounds)} of ${state.totalRounds} · code ${state.code}${amHost() ? " · you are host" : " · host: " + nameOf(state.hostId)}`;

    // entry panel (host only)
    const showEntry = amHost() && (!finished || editIndex !== null);
    $("panel-entry").classList.toggle("hidden", !showEntry);
    document.querySelector(".game-grid").classList.toggle("with-entry", showEntry);
    if (showEntry) renderEntry();
    $("btn-unstart").classList.toggle("hidden", !(amHost() && state.status === "playing" && done === 0));

    // count my cards (everyone, while playing)
    $("panel-mine").classList.toggle("hidden", finished || !session.playerId);
    const mine = state.pending?.[session.playerId];
    $("mine-status").classList.toggle("hidden", !mine);
    if (mine) $("mine-status").textContent = `Sent to host: ${mine.points} points (${mine.cards.length} cards)`;

    // scoreboard
    const ranked = [...state.players].sort((a, b) => state.totals[a.id] - state.totals[b.id]);
    const best = ranked.length ? state.totals[ranked[0].id] : 0;
    const board = $("board");
    board.innerHTML = "";
    ranked.forEach((p) => {
      const li = document.createElement("li");
      const lead = state.totals[p.id] === best && done > 0;
      li.className = lead ? "lead" : "";
      li.innerHTML = `<span class="pname">${esc(p.name)}${p.id === session.playerId ? ' <em class="tag me">you</em>' : ""}</span><span class="pts">${state.totals[p.id]}</span>`;
      board.appendChild(li);
    });

    const lefts = state.leftPlayers || [];
    $("left-wrap").classList.toggle("hidden", !lefts.length);
    $("left-list").innerHTML = lefts.map((p) =>
      `<li><span>${esc(p.name)} <span class="muted small">after ${p.rounds} round${p.rounds === 1 ? "" : "s"}</span></span><span class="pts">${p.total}</span></li>`).join("");

    const w = $("winner");
    if (finished) {
      const winners = ranked.filter((p) => state.totals[p.id] === best).map((p) => p.name);
      w.innerHTML = `<div class="small muted">Winner${winners.length > 1 ? "s" : ""}</div><div class="wname">${esc(winners.join(" & "))}</div><div class="small muted">${best} points</div>`;
      w.classList.remove("hidden");
    } else w.classList.add("hidden");

    $("finish-actions").classList.toggle("hidden", !finished);
    $("btn-rematch").classList.toggle("hidden", !amHost());

    $("table-wrap").classList.toggle("hidden", !showTable);
    $("btn-toggle-table").textContent = showTable ? "Hide round by round" : "Show round by round";
    if (showTable) renderTable();
  }

  function renderEntry() {
    const finished = state.status === "finished";
    const idx = editIndex !== null ? editIndex : state.rounds.length;
    const existing = state.rounds[idx];
    $("entry-title").textContent = editIndex !== null ? `Editing round ${idx + 1}` : `Round ${idx + 1}`;

    const sel = $("entry-declarer");
    const key = state.players.map((p) => p.id).join(",") + "|" + idx;
    if (sel.dataset.key !== key) {
      sel.innerHTML = `<option value="">Nobody</option>` +
        state.players.map((p) => `<option value="${p.id}">${esc(p.name)}</option>`).join("");
      sel.value = existing?.declarer || "";
      const rows = $("entry-rows");
      rows.innerHTML = "";
      for (const p of state.players) {
        const row = document.createElement("label");
        row.className = "row";
        const v = existing ? existing.raw[p.id] : "";
        row.innerHTML = `<span>${esc(p.name)}</span><input type="number" inputmode="numeric" pattern="[0-9]*" min="0" data-pid="${p.id}" value="${v}" placeholder="–" />`;
        row.querySelector("input").addEventListener("input", (e) => { e.target.dataset.auto = "0"; });
        rows.appendChild(row);
      }
      sel.dataset.key = key;
    }
    if (editIndex === null) {
      document.querySelectorAll("#entry-rows input").forEach((inp) => {
        const pend = state.pending?.[inp.dataset.pid];
        const label = inp.parentElement.querySelector("span");
        const name = state.players.find((p) => p.id === inp.dataset.pid)?.name || "";
        if (pend && (inp.value === "" || inp.dataset.auto === "1")) {
          inp.value = pend.points;
          inp.dataset.auto = "1";
          label.innerHTML = `${esc(name)}<span class="sent">sent by player</span>`;
        }
      });
    }
    $("btn-save-round").textContent = editIndex !== null ? "Save changes" : "Save round";
    $("btn-edit-last").textContent = editIndex !== null ? "Cancel edit" : "Edit last round";
    $("btn-edit-last").classList.toggle("hidden", editIndex === null && state.rounds.length === 0);
  }

  $("btn-save-round").addEventListener("click", () => {
    const points = {};
    let missing = null;
    document.querySelectorAll("#entry-rows input").forEach((i) => {
      if (i.value === "" && !missing) missing = i;
      points[i.dataset.pid] = i.value === "" ? NaN : Number(i.value);
    });
    if (missing) { missing.focus(); return toast("Enter points for every player (0 is fine)"); }
    const declarer = $("entry-declarer").value || null;
    if (editIndex !== null) {
      send({ type: state.status === "finished" ? "editRound" : "saveRound", index: editIndex, points, declarer });
      editIndex = null;
    } else {
      send({ type: "saveRound", points, declarer });
    }
    $("entry-declarer").dataset.key = ""; // reset form for next round
  });

  $("btn-edit-last").addEventListener("click", () => {
    if (editIndex !== null) editIndex = null;
    else if (state.rounds.length) editIndex = state.rounds.length - 1;
    $("entry-declarer").dataset.key = "";
    render();
  });

  $("btn-toggle-table").addEventListener("click", () => { showTable = !showTable; render(); });

  function renderTable() {
    const lefts = state.leftPlayers || [];
    const ps = [...state.players, ...lefts];
    const totalOf = (p) => (p.id in state.totals ? state.totals[p.id] : p.total);
    let html = `<table><thead><tr><th>#</th>${ps.map((p) => `<th class="${p.rounds !== undefined ? "gone" : ""}">${esc(p.name)}</th>`).join("")}</tr></thead><tbody>`;
    if (ps.some((p) => p.joinedRound)) html += `<tr class="start-row"><td>Start</td>${ps.map((p) => `<td>${p.joinedRound ? `${p.start || 0}<small class="joined">joined R${p.joinedRound}</small>` : ""}</td>`).join("")}</tr>`;
    state.rounds.forEach((r, i) => {
      html += `<tr><td>${i + 1}</td>${ps.map((p) => {
        let cls = "";
        if (r.declarer === p.id) cls = r.result === "won" ? "decl-ok" : "decl-bad";
        if (p.rounds !== undefined) cls += " gone";
        return `<td class="${cls}">${r.final[p.id] ?? "–"}</td>`;
      }).join("")}</tr>`;
    });
    html += `</tbody><tfoot><tr><td>Σ</td>${ps.map((p) => `<td class="${p.rounds !== undefined ? "gone" : ""}">${totalOf(p)}</td>`).join("")}</tr></tfoot></table>`;
    html += `<p class="small muted">Green: declared and lowest (0). Red: wrong declare (${state.penalty} penalty), and the lowest other player scores 0.</p>`;
    $("table-wrap").innerHTML = html;
  }

  $("btn-rematch").addEventListener("click", () => {
    if (confirm("Start a new game with the same players?")) send({ type: "rematch" });
  });

  $("btn-share").addEventListener("click", async () => {
    const ranked = [...state.players].sort((a, b) => state.totals[a.id] - state.totals[b.id]);
    const text = `${state.name}, ${state.totalRounds} rounds\n` +
      ranked.map((p, i) => `${i + 1}. ${p.name}: ${state.totals[p.id]}`).join("\n");
    try {
      if (navigator.share) await navigator.share({ text });
      else { await navigator.clipboard.writeText(text); toast("Results copied"); }
    } catch {}
  });

  // ---------- menu sheet ----------
  $("btn-menu").addEventListener("click", () => $("sheet").classList.remove("hidden"));
  $("btn-sheet-close").addEventListener("click", () => $("sheet").classList.add("hidden"));
  $("sheet").addEventListener("click", (e) => { if (e.target.id === "sheet") $("sheet").classList.add("hidden"); });

  function watchUrl() { return `${location.origin}/?watch=${state.code}`; }
  $("btn-copy-watch").addEventListener("click", async () => {
    try { await navigator.clipboard.writeText(watchUrl()); toast("Link copied"); } catch { toast(watchUrl()); }
  });
  function renderSheet() {
    $("sheet-code").textContent = state.code;
    $("sheet-watch-link").textContent = watchUrl();
    if ($("sheet-qr").dataset.code !== state.code) {
      $("sheet-qr").innerHTML = qrSvg(joinUrl(), 4);
      $("sheet-qr").dataset.code = state.code;
    }
    $("sheet-host").classList.toggle("hidden", !amHost());
    const canTable = state.hasTable && session?.playerId && (amHost() || state.hostId === "table");
    $("sheet-table").classList.toggle("hidden", !canTable);
    if ($("sheet").classList.contains("hidden")) { $("sheet-table-qr").classList.add("hidden"); $("btn-table-link").classList.remove("hidden"); }
    const ul = $("sheet-players");
    ul.innerHTML = "";
    const candidates = [...state.players];
    if (state.hasTable && state.hostId !== "table") candidates.push({ id: "table", name: "Table screen" });
    for (const p of candidates) {
      if (p.id === state.hostId) continue;
      const li = document.createElement("li");
      li.innerHTML = `<span>${esc(p.name)}</span>`;
      const b = document.createElement("button");
      b.className = "btn small";
      b.textContent = "Make host";
      b.onclick = () => {
        if (confirm(`Make ${p.name} the host? Only they will be able to enter scores.`)) {
          send({ type: "makeHost", playerId: p.id });
          $("sheet").classList.add("hidden");
        }
      };
      li.appendChild(b);
      if (p.id !== "table") {
        const r = document.createElement("button");
        r.className = "btn ghost small";
        r.textContent = "Remove";
        r.onclick = () => {
          if (confirm(`Remove ${p.name} from the game?`)) { send({ type: "kick", playerId: p.id }); $("sheet").classList.add("hidden"); }
        };
        li.appendChild(r);
      }
      ul.appendChild(li);
    }
  }

  // ---------- card counter ----------
  const RANKS = ["A","2","3","4","5","6","7","8","9","10","J","Q","K"];
  const VAL = { A: 1, J: 11, Q: 12, K: 13 };
  for (let n = 2; n <= 10; n++) VAL[String(n)] = n;
  let cards = [];

  // simple face-card icons (drawn with the current text colour)
  const FACE = {
    J: '<svg viewBox="0 0 40 52" aria-hidden="true"><text x="2.5" y="11" font-size="11" font-weight="800" font-family="-apple-system,Segoe UI,Roboto,Arial,sans-serif" fill="currentColor">J</text><path d="M5 52c0-11 6.5-17 15-17s15 6 15 17z" fill="currentColor"/><rect x="17" y="29" width="6" height="7" fill="currentColor"/><path d="M13 35.5h14l-2 3H15z" fill="var(--face-bg)"/><circle cx="20" cy="24" r="7" fill="currentColor"/><ellipse cx="20" cy="24.5" rx="4.4" ry="5" fill="var(--face-bg)"/><path d="M10 17.5c0-5 4.5-7.5 10-7.5s10 2.5 10 7.5z" fill="currentColor"/><rect x="8.5" y="16.5" width="23" height="3" rx="1.5" fill="currentColor"/><path d="M27 12c2-4.5 5.5-6.5 9.5-6.5-1.5 4-4.5 6.5-8.5 8z" fill="currentColor"/></svg>',
    Q: '<svg viewBox="0 0 40 52" aria-hidden="true"><text x="2.5" y="11" font-size="11" font-weight="800" font-family="-apple-system,Segoe UI,Roboto,Arial,sans-serif" fill="currentColor">Q</text><path d="M11.5 23c0-7 3.8-10 8.5-10s8.5 3 8.5 10l2.5 15H9z" fill="currentColor"/><path d="M5 52c0-11 6.5-17 15-17s15 6 15 17z" fill="currentColor"/><path d="M15 35.5l5 7 5-7" stroke="var(--face-bg)" stroke-width="1.6" fill="none"/><ellipse cx="20" cy="23.5" rx="4.4" ry="5.3" fill="var(--face-bg)"/><path d="M14.5 14l1-5.5 2.4 3 2.1-4.5 2.1 4.5 2.4-3 1 5.5z" fill="currentColor"/><circle cx="20" cy="6" r="1.3" fill="currentColor"/></svg>',
    K: '<svg viewBox="0 0 40 52" aria-hidden="true"><text x="2.5" y="11" font-size="11" font-weight="800" font-family="-apple-system,Segoe UI,Roboto,Arial,sans-serif" fill="currentColor">K</text><path d="M12.5 16.5V9l3.8 3.4L20 7l3.7 5.4L27.5 9v7.5z" fill="currentColor"/><path d="M5 52c0-11 6.5-17 15-17s15 6 15 17z" fill="currentColor"/><path d="M20 36v16" stroke="var(--face-bg)" stroke-width="1.6"/><circle cx="20" cy="23" r="7" fill="currentColor"/><ellipse cx="20" cy="23.5" rx="4.4" ry="5" fill="var(--face-bg)"/><path d="M14.5 25c1 6 3 9.5 5.5 10.5 2.5-1 4.5-4.5 5.5-10.5-1.8 2-3.6 2.8-5.5 2.8s-3.7-.8-5.5-2.8z" fill="currentColor"/><path d="M17.5 25.6q2.5-1.3 5 0" stroke="var(--face-bg)" stroke-width="1" fill="none"/></svg>',
  };
  const cardFace = (r) => FACE[r] || r;

  $("keypad").innerHTML = RANKS.map((r) => `<button data-r="${r}" aria-label="${r}" class="${FACE[r] ? "face" : ""}">${cardFace(r)}</button>`).join("");
  $("keypad").addEventListener("click", (e) => {
    const r = e.target.closest("[data-r]")?.dataset.r;
    if (r) { cards.push(r); drawCards(); }
  });
  $("chips").addEventListener("click", (e) => {
    const i = e.target.closest("[data-i]")?.dataset.i;
    if (i !== undefined) { cards.splice(Number(i), 1); drawCards(); }
  });
  function drawCards() {
    $("chips").innerHTML = cards.map((c, i) => `<button class="chip ${FACE[c] ? "face" : ""}" data-i="${i}" aria-label="${c}">${cardFace(c)}</button>`).join("");
    $("counter-total").textContent = cards.reduce((t, c) => t + VAL[c], 0);
  }
  $("btn-count").addEventListener("click", () => {
    cards = [];
    $("btn-send-points").textContent = amHost() ? "Fill in my score" : "Send to host";
    drawCards();
    $("photo-status").classList.add("hidden");
    $("counter").classList.remove("hidden");
  });
  $("btn-counter-close").addEventListener("click", () => $("counter").classList.add("hidden"));

  $("photo-input").addEventListener("change", async (e) => {
    const file = e.target.files?.[0];
    e.target.value = "";
    if (!file) return;
    const st = $("photo-status");
    st.textContent = "Reading your cards…";
    st.classList.remove("hidden");
    try {
      const image = await shrink(file, 1600);
      const res = await fetch(`/api/room/${session.code}/scan`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ playerId: session.playerId, token: session.token, image }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || "Could not read the cards");
      cards = data.cards;
      drawCards();
      const secs = data.ms ? ` (read in ${(data.ms / 1000).toFixed(1)} s)` : "";
      st.textContent = cards.length
        ? `Found ${cards.length} cards${secs}. Check them before sending.`
        : "No cards found. Try a clearer photo or add them below.";
    } catch (err) {
      st.textContent = err.message;
    }
  });

  function shrink(file, max) {
    return new Promise((resolve, reject) => {
      const img = new Image();
      img.onload = () => {
        const k = Math.min(1, max / Math.max(img.width, img.height));
        const c = document.createElement("canvas");
        c.width = Math.round(img.width * k);
        c.height = Math.round(img.height * k);
        c.getContext("2d").drawImage(img, 0, 0, c.width, c.height);
        URL.revokeObjectURL(img.src);
        resolve(c.toDataURL("image/jpeg", 0.8));
      };
      img.onerror = () => reject(new Error("Could not open the photo"));
      img.src = URL.createObjectURL(file);
    });
  }

  $("btn-send-points").addEventListener("click", () => {
    if (!cards.length && !confirm("No cards added. Send 0 points?")) return;
    const points = cards.reduce((t, c) => t + VAL[c], 0);
    send({ type: "submitPoints", points, cards });
    $("counter").classList.add("hidden");
    toast(amHost() ? `Your score: ${points}` : `Sent ${points} points to the host`);
  });

  // ---------- table screen (iPad / TV) ----------
  $("d-menu").addEventListener("click", () => $("sheet").classList.remove("hidden"));

  function renderDisplay() {
    show("display");
    const done = state.rounds.length;
    const finished = state.status === "finished";
    $("d-title").textContent = state.name;
    $("d-sub").textContent = state.status === "lobby"
      ? `${state.players.length} of ${state.maxPlayers} players · ${state.totalRounds} rounds · ${state.packs === 1 ? "1 pack" : "2 packs"}`
      : finished ? `Final · ${state.totalRounds} rounds`
      : `Round ${Math.min(done + 1, state.totalRounds)} of ${state.totalRounds} · scores by ${nameOf(state.hostId)}`;

    const main = $("d-main"), side = $("d-side");
    const qr = `<div class="qr">${qrSvg(joinUrl(), 6)}</div>`;
    if (state.status === "lobby") {
      main.innerHTML = `<div class="d-hero">${qr}<div class="d-code">${state.code}</div><p class="muted">Scan with your phone camera to join</p></div>`;
      side.innerHTML = `<h3>Players</h3>` + (state.players.length
        ? `<div class="d-chips">${state.players.map((p) => `<span>${esc(p.name)}${p.id === state.hostId ? " ★" : ""}</span>`).join("")}</div>`
        : `<p class="muted">Waiting for players…</p>`) +
        `<p class="muted small">${state.hostId ? `★ ${esc(nameOf(state.hostId))} starts the game and enters scores` : "The first player to join will enter scores"}</p>`;
      side.className = "disp-side";
      return;
    }
    const ranked = [...state.players].sort((a, b) => state.totals[a.id] - state.totals[b.id]);
    const best = ranked.length ? state.totals[ranked[0].id] : 0;
    const last = state.rounds[done - 1];
    // positions, ties share a place
    const place = {};
    ranked.forEach((p, i) => {
      place[p.id] = i > 0 && state.totals[p.id] === state.totals[ranked[i - 1].id] ? place[ranked[i - 1].id] : i + 1;
    });
    const ord = (n) => n + (n % 10 === 1 && n % 100 !== 11 ? "st" : n % 10 === 2 && n % 100 !== 12 ? "nd" : n % 10 === 3 && n % 100 !== 13 ? "rd" : "th");
    let html = "";
    if (finished) {
      const winners = ranked.filter((p) => state.totals[p.id] === best).map((p) => p.name);
      html += `<div class="d-winner"><div class="muted">Winner${winners.length > 1 ? "s" : ""}</div><div class="wname">${esc(winners.join(" & "))}</div><div class="muted">${best} points</div></div>`;
    }
    const lefts = state.leftPlayers || [];
    const cols = [...state.players.map((p) => ({ ...p, total: state.totals[p.id] })), ...lefts.map((p) => ({ ...p, gone: true }))];
    html += `<div class="grid-wrap"><table class="sg"><thead><tr><th class="rl">Round</th>` +
      cols.map((p) => `<th class="${p.gone ? "gone" : ""}">${esc(p.name)}</th>`).join("") + `</tr></thead><tbody>`;
    if (cols.some((p) => p.joinedRound)) html += `<tr class="start-row"><th>Start</th>` + cols.map((p) => `<td>${p.joinedRound ? `${p.start || 0}<small class="joined">joined R${p.joinedRound}</small>` : ""}</td>`).join("") + `</tr>`;
    for (let i = 0; i < state.totalRounds; i++) {
      const r = state.rounds[i];
      const rowCls = r ? "" : i === done && !finished ? "now" : "later";
      html += `<tr class="${rowCls}"><th>Round ${i + 1}</th>` + cols.map((p) => {
        if (!r) return `<td class="${p.gone ? "gone" : ""}">${rowCls === "now" ? "–" : ""}</td>`;
        const v = r.final[p.id];
        let cls = p.gone ? "gone" : "";
        let tag = "";
        if (r.declarer === p.id) { cls += r.result === "won" ? " ok" : " bad"; tag = `<span class="dtag">D</span>`; }
        return `<td class="${cls}">${v ?? "–"}${tag}</td>`;
      }).join("") + `</tr>`;
    }
    html += `</tbody><tfoot><tr><th>Total</th>` + cols.map((p) => p.gone
      ? `<td class="gone">${p.total}<span class="rank">left</span></td>`
      : `<td class="${done && state.totals[p.id] === best ? "lead" : ""}">${p.total}${done ? `<span class="rank">${ord(place[p.id])}</span>` : ""}</td>`).join("") +
      `</tr></tfoot></table></div>`;
    main.innerHTML = html;
    let lastTxt = "No rounds played yet.";
    if (last) {
      lastTxt = `<b>Round ${done}</b><br>` + (last.declarer
        ? `${esc(nameOf(last.declarer))} declared, ${last.result === "won" ? "lowest, scores 0" : `not lowest, ${state.penalty} penalty${last.lowest?.length ? `. ${last.lowest.map((id) => esc(nameOf(id))).join(" & ")} lowest, scores 0` : ""}`}`
        : "Nobody declared");
    }
    side.className = "disp-side small-side";
    side.innerHTML = `${qr}<div class="d-code" style="font-size:28px">${state.code}</div><p class="muted small" style="margin:0">Scan to rejoin</p><div class="d-last">${lastTxt}</div>`;
  }

  // keep an iPad / TV awake while it shows the scoreboard
  let wake = null;
  async function keepAwake() {
    try { if (!wake && "wakeLock" in navigator && document.visibilityState === "visible") { wake = await navigator.wakeLock.request("screen"); wake.addEventListener("release", () => (wake = null)); } } catch {}
  }
  function releaseWake() { try { wake?.release(); } catch {} wake = null; }
  document.addEventListener("visibilitychange", () => { if (document.visibilityState === "visible" && isScreen()) keepAwake(); });

  // ---------- add to home screen ----------
  const ua = navigator.userAgent;
  const isIOS = /iPad|iPhone|iPod/.test(ua) || (navigator.platform === "MacIntel" && navigator.maxTouchPoints > 1);
  const isAndroid = /Android/.test(ua);
  const isStandalone = () => matchMedia("(display-mode: standalone)").matches || navigator.standalone === true;
  // in-app browsers (WhatsApp, Instagram, Facebook...) cannot add to the home screen
  const inApp = /FBAN|FBAV|Instagram|WhatsApp|Line\/|Snapchat|; wv\)/.test(ua) ||
    (isIOS && !/Safari\//.test(ua) && !/CriOS|FxiOS|EdgiOS/.test(ua));
  let deferredPrompt = null;
  const INSTALL_DISMISS = "declare.installDismissed";

  if ("serviceWorker" in navigator) navigator.serviceWorker.register("/sw.js").catch(() => {});
  window.addEventListener("beforeinstallprompt", (e) => { e.preventDefault(); deferredPrompt = e; refreshInstall(); });
  window.addEventListener("appinstalled", () => { deferredPrompt = null; refreshInstall(); toast("Declare is on your Home Screen"); });

  const canOffer = () => !isStandalone() && (isIOS || isAndroid || deferredPrompt);
  function recentlyDismissed() {
    const t = load(INSTALL_DISMISS);
    return t && Date.now() - t < 7 * 86400 * 1000;
  }
  function refreshInstall() {
    $("btn-install").classList.toggle("hidden", !canOffer());
    document.querySelectorAll(".install-card").forEach((c) => {
      const moment = c.dataset.moment;
      const due = canOffer() && !recentlyDismissed() && state && session?.playerId &&
        ((moment === "joined" && state.status === "lobby") || (moment === "finished" && state.status === "finished"));
      c.classList.toggle("hidden", !due);
      if (due && !c.dataset.ready) {
        c.innerHTML = `<img src="/apple-touch-icon.png" alt=""><div class="ic-text"><b>Add Declare to your Home Screen</b><small>One tap to play next time. No download.</small></div><button class="btn small primary ic-add">Add</button><button class="ic-x" aria-label="Not now">×</button>`;
        c.querySelector(".ic-add").onclick = startInstall;
        c.querySelector(".ic-x").onclick = () => { store(INSTALL_DISMISS, Date.now()); refreshInstall(); };
        c.dataset.ready = "1";
      }
    });
  }
  const SHARE_ICON = '<svg viewBox="0 0 24 24"><path d="M12 3v12M8 7l4-4 4 4" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"/><path d="M6 11H5a1 1 0 0 0-1 1v8a1 1 0 0 0 1 1h14a1 1 0 0 0 1-1v-8a1 1 0 0 0-1-1h-1" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"/></svg>';
  const PLUS_ICON = '<svg viewBox="0 0 24 24"><rect x="3" y="3" width="18" height="18" rx="4" fill="none" stroke="currentColor" stroke-width="2"/><path d="M12 8v8M8 12h8" stroke="currentColor" stroke-width="2" stroke-linecap="round"/></svg>';
  async function startInstall() {
    if (deferredPrompt) {
      deferredPrompt.prompt();
      try { await deferredPrompt.userChoice; } catch {}
      deferredPrompt = null;
      refreshInstall();
      return;
    }
    let steps, sub = "No download, no app store. It opens full screen like an app.", copy = false;
    if (inApp) {
      sub = "This page is open inside another app, which cannot add it to your Home Screen.";
      steps = isIOS
        ? ["Tap Copy link below", "Open <b>Safari</b> and paste the link", "Tap Share " + SHARE_ICON + " then <b>Add to Home Screen</b>"]
        : ["Tap the ⋮ menu at the top and choose <b>Open in Chrome</b>", "In Chrome, tap ⋮ then <b>Add to Home screen</b>"];
      copy = isIOS;
    } else if (isIOS) {
      steps = ["Tap the Share button " + SHARE_ICON + " in Safari's toolbar", "Scroll down and tap <b>Add to Home Screen</b> " + PLUS_ICON, "Tap <b>Add</b> at the top right"];
    } else {
      steps = ["Tap your browser's ⋮ menu", "Tap <b>Add to Home screen</b> or <b>Install app</b>", "Confirm with <b>Add</b> or <b>Install</b>"];
    }
    $("ig-sub").textContent = sub;
    $("ig-steps").innerHTML = steps.map((x) => `<li><span>${x}</span></li>`).join("");
    $("ig-copy").classList.toggle("hidden", !copy);
    $("install-sheet").classList.remove("hidden");
  }
  $("btn-install").addEventListener("click", startInstall);
  $("ig-close").addEventListener("click", () => $("install-sheet").classList.add("hidden"));
  $("install-sheet").addEventListener("click", (e) => { if (e.target.id === "install-sheet") $("install-sheet").classList.add("hidden"); });
  $("ig-copy").addEventListener("click", async () => {
    try { await navigator.clipboard.writeText(location.origin + "/"); toast("Link copied"); } catch { toast(location.origin); }
  });

  function esc(s) {
    return String(s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
  }

  // ---------- start ----------
  const params = new URLSearchParams(location.search);
  const clean = (c) => (c || "").toUpperCase().replace(/[^A-Z0-9]/g, "");
  const joinCode = clean(params.get("join"));
  const watchCode = clean(params.get("watch"));
  const screenCode = clean(params.get("screen"));
  const screenToken = decodeURIComponent(location.hash.slice(1));
  if (screenCode && screenToken) {
    // table screen link (also what a reconnect QR opens)
    session = { code: screenCode, table: true, tableToken: screenToken };
    store(STORE, session);
    connect();
  } else if (watchCode) {
    session = { code: watchCode, watch: true };
    store(STORE, session);
    connect();
  } else if (joinCode) {
    const mine = recentList().find((r) => r.code === joinCode && r.playerId);
    if (session && session.code === joinCode) connect();
    else if (mine) { const { name, at, ...sess } = mine; session = sess; store(STORE, session); connect(); }
    else {
      history.replaceState(null, "", "/");
      $("join-code").value = joinCode.toUpperCase();
      show("join");
      (savedName ? $("btn-join") : $("join-name")).focus();
    }
  } else if (session) {
    connect();
  }
  renderRecent();
  refreshInstall();
})();
