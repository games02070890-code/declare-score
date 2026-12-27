// Hold-to-talk voice for the online table. Audio goes through Cloudflare Realtime (nothing is recorded).
// Each phone has up to two connections: one to listen to everyone, and one to send, made on the first hold.
// Between holds a silent track is sent instead of the mic, because an empty track is dropped after 30 seconds.
const ICE = [{ urls: "stun:stun.cloudflare.com:3478" }];
const wait = (ms) => new Promise((r) => setTimeout(r, ms));

export function createVoice({ call, onChange, onProblem }) {
  let on = false, me = null, view = { on: false, live: [], talking: [], muted: [] };
  let gen = 0; // goes up on every reset, so late answers from an old connection are ignored
  let recv = null, recvReady = null, queue = Promise.resolve();
  let pub = null, pubReady = null, wantPub = false;
  let mic = null, micReady = null, micTimer = null, maxTimer = null, offTimer = null;
  let holding = false, status = "idle"; // idle | connecting | talking
  const subs = new Map(); // pid -> { k, track }
  const mids = new Map(); // receiving line -> pid
  const quiet = new Set(); // players muted only on this phone
  let ctx = null, silent = null;
  // one speaker per other player: browsers play only the first voice of a combined stream
  const outs = Array.from({ length: 7 }, () => { const el = new Audio(); el.autoplay = true; el.setAttribute("playsinline", ""); return { el, pid: null, track: null }; });

  function silentTrack() {
    if (!silent) {
      ctx = new (window.AudioContext || window.webkitAudioContext)();
      const osc = ctx.createOscillator(), g = ctx.createGain(), dest = ctx.createMediaStreamDestination();
      g.gain.value = 0; osc.connect(g).connect(dest); osc.start();
      silent = dest.stream.getAudioTracks()[0];
    }
    return silent;
  }
  // phones only allow sound after a tap: call this on any tap
  function unlock() {
    if (!on || !view.on) return;
    silentTrack();
    if (ctx.state !== "running") ctx.resume().catch(() => {});
    for (const o of outs) {
      if (!o.el.srcObject) o.el.srcObject = new MediaStream([silent]);
      if (o.el.paused) o.el.play().catch(() => {});
    }
  }
  function refreshOutput() {
    for (const o of outs) {
      const t = o.pid && subs.get(o.pid)?.track;
      if (o.pid && t !== o.track) { o.pid = null; o.track = null; o.el.srcObject = silent ? new MediaStream([silent]) : null; if (silent) o.el.play().catch(() => {}); }
    }
    for (const [pid, sub] of subs) {
      if (!sub.track || outs.some((o) => o.pid === pid)) continue;
      const o = outs.find((x) => !x.pid);
      if (!o) break;
      o.pid = pid; o.track = sub.track;
      o.el.srcObject = new MediaStream([sub.track]);
      o.el.play().catch(() => {});
    }
    gate();
  }
  // a player is only heard while they hold the button and nobody has muted them
  function gate() {
    for (const [pid, s] of subs) if (s.track) s.track.enabled = view.talking.includes(pid) && !quiet.has(pid) && !view.muted.includes(pid);
  }
  function gathered(pc) {
    if (pc.iceGatheringState === "complete") return Promise.resolve();
    return Promise.race([wait(1500), new Promise((r) => pc.addEventListener("icegatheringstatechange", () => pc.iceGatheringState === "complete" && r()))]);
  }
  function connected(pc, ms = 10000) {
    return new Promise((res, rej) => {
      const t = setTimeout(() => rej(new Error("timeout")), ms);
      const check = () => {
        if (pc.connectionState === "connected") { clearTimeout(t); res(); }
        else if (pc.connectionState === "failed" || pc.connectionState === "closed") { clearTimeout(t); rej(new Error("failed")); }
      };
      pc.addEventListener("connectionstatechange", check); check();
    });
  }

  // ---------- listening ----------
  function ensureRecv() {
    if (recvReady) return recvReady;
    const pc = (recv = new RTCPeerConnection({ iceServers: ICE, bundlePolicy: "max-bundle" }));
    pc.ontrack = (e) => {
      const s = subs.get(mids.get(e.transceiver.mid));
      if (s && pc === recv) { s.track = e.track; refreshOutput(); }
    };
    pc.onconnectionstatechange = () => { if (pc === recv && pc.connectionState === "failed") { dropRecv(); setTimeout(sync, 1500); } };
    recvReady = call("sub").catch((e) => { if (pc === recv) dropRecv(); throw e; });
    return recvReady;
  }
  function dropRecv() {
    try { recv?.close(); } catch {}
    recv = null; recvReady = null; subs.clear(); mids.clear(); queue = Promise.resolve(); refreshOutput();
  }
  async function pull(pid, k, g, tries = 0) {
    const current = () => g === gen && on && subs.get(pid)?.k === k;
    if (!current()) return;
    try {
      await ensureRecv();
      const pc = recv;
      const r = await call("pull", { pid, k });
      if (!current() || pc !== recv) return;
      mids.set(r.mid, pid);
      await pc.setRemoteDescription({ type: "offer", sdp: r.sdp });
      await pc.setLocalDescription(await pc.createAnswer());
      await gathered(pc);
      await call("answer", { sdp: pc.localDescription.sdp });
    } catch (err) {
      if (current() && tries < 5) setTimeout(() => { if (current()) enqueue(pid, k, g, tries + 1); }, 700 * (tries + 1));
    }
  }
  // changes to one connection must finish one at a time
  const enqueue = (pid, k, g, tries) => { queue = queue.then(() => pull(pid, k, g, tries)); };
  function sync() {
    if (!on || !view.on || !me) return;
    const live = view.live.filter((l) => l.pid !== me);
    let removed = false;
    for (const pid of [...subs.keys()]) if (!live.some((l) => l.pid === pid)) { subs.delete(pid); removed = true; }
    if (removed) refreshOutput();
    for (const l of live) if (subs.get(l.pid)?.k !== l.k) { subs.set(l.pid, { k: l.k, track: null }); enqueue(l.pid, l.k, gen); }
    if (wantPub && !pubReady) ensurePub().catch(() => {});
    gate();
  }

  // ---------- talking ----------
  function ensurePub() {
    if (pubReady) return pubReady;
    wantPub = true;
    const pc = new RTCPeerConnection({ iceServers: ICE, bundlePolicy: "max-bundle" });
    const tr = pc.addTransceiver(silentTrack(), { direction: "sendonly" });
    pub = { pc, sender: tr.sender };
    pubReady = (async () => {
      await pc.setLocalDescription(await pc.createOffer());
      await gathered(pc);
      const r = await call("publish", { sdp: pc.localDescription.sdp, mid: tr.mid });
      await pc.setRemoteDescription({ type: "answer", sdp: r.sdp });
      await connected(pc);
      await call("live");
      pc.addEventListener("connectionstatechange", () => { if (pub?.pc === pc && pc.connectionState === "failed") { dropPub(); setTimeout(sync, 1500); } });
    })().catch((e) => { if (pub?.pc === pc) dropPub(); throw e; });
    return pubReady;
  }
  function dropPub() { try { pub?.pc.close(); } catch {} pub = null; pubReady = null; }
  function getMic() {
    clearTimeout(micTimer);
    if (mic && mic.readyState === "live") return Promise.resolve(mic);
    if (!micReady) {
      micReady = (navigator.mediaDevices?.getUserMedia
        ? navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true } })
        : Promise.reject(Object.assign(new Error(), { name: "NoMic" }))
      ).then((s) => (mic = s.getAudioTracks()[0])).finally(() => (micReady = null));
    }
    return micReady;
  }
  function freeMic() { clearTimeout(micTimer); try { mic?.stop(); } catch {} mic = null; }
  const setStatus = (s) => { if (status !== s) { status = s; onChange(); } };

  async function hold() {
    if (holding || !on || !view.on) return;
    if (view.muted.includes(me)) return onProblem("The host has muted you");
    holding = true;
    unlock();
    clearTimeout(offTimer);
    setStatus("connecting");
    const firstTime = !mic && !wantPub, t0 = Date.now();
    try {
      const [track] = await Promise.all([getMic(), ensurePub()]);
      if (!holding) { // let go while the phone was asking for permission
        idleMic();
        if (firstTime && Date.now() - t0 > 600) onProblem("Mic is ready. Hold the button and talk.");
        return;
      }
      await pub.sender.replaceTrack(track);
      if (!holding) return stopSending();
      await call("talk", { on: true });
      if (!holding) return stopSending();
      setStatus("talking");
      maxTimer = setTimeout(release, 60000); // never leave a mic open by accident
    } catch (e) {
      holding = false;
      stopSending();
      onProblem(e.name === "NotAllowedError" ? "Microphone is blocked. Allow it for declareclub.com in your phone's browser settings."
        : e.name === "NoMic" || e.name === "NotFoundError" ? "No microphone here. Try opening the game in Safari or Chrome."
        : e.name === "Refused" ? e.message : "Couldn't connect voice. Check your internet and try again.");
    }
  }
  function release() {
    if (!holding) return;
    holding = false;
    const was = status === "talking";
    setStatus("idle");
    offTimer = setTimeout(stopSending, was ? 250 : 0); // a moment longer, so the last word isn't cut
  }
  function stopSending() {
    clearTimeout(maxTimer); clearTimeout(offTimer);
    pub?.sender.replaceTrack(silentTrack()).catch(() => {});
    call("talk", { on: false }).catch(() => {});
    setStatus("idle");
    idleMic();
  }
  // switch the phone's mic fully off when it hasn't been used for a bit
  function idleMic() { clearTimeout(micTimer); micTimer = setTimeout(() => { if (!holding) freeMic(); }, 15000); }

  function reset() {
    gen++;
    holding = false; clearTimeout(maxTimer); clearTimeout(offTimer);
    dropRecv(); dropPub(); freeMic();
    status = "idle";
  }
  return {
    update(v, myId) { view = v || { on: false, live: [], talking: [], muted: [] }; me = myId; if (holding && view.muted.includes(me)) { release(); onProblem("The host has muted you"); } sync(); onChange(); },
    setOn(x) { if (x === on) return; on = x; if (on) sync(); else { wantPub = false; reset(); call("off").catch(() => {}); } onChange(); },
    reset, hold, release, unlock, resync: () => { reset(); sync(); },
    toggleQuiet(pid) { quiet.has(pid) ? quiet.delete(pid) : quiet.add(pid); gate(); onChange(); },
    isQuiet: (pid) => quiet.has(pid),
    get on() { return on && view.on; }, get available() { return view.on; }, get status() { return status; },
    talking: () => view.talking.filter((p) => p !== me && !quiet.has(p) && !view.muted.includes(p)),
    hostMuted: (pid) => view.muted.includes(pid),
    async heard() { const o = {}; if (recv) for (const t of recv.getTransceivers()) (await t.receiver.getStats()).forEach((s) => { if (s.type === "inbound-rtp") o[mids.get(t.mid)] = s.totalAudioEnergy; }); return o; },
  };
}
