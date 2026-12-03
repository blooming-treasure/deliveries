"use strict";
// The driver's page: my deliveries, navigate, start, share my position, add photos and videos, delivered / problem.
const app = document.getElementById("app");
let data = null, busy = false, askProblem = null;
let askDone = null, askLoad = null, noteFor = null;      // which stop has its "delivered" / "not loaded" / address-note box open
let nobody = null;       // which stop has its "nobody home: what now?" box open
const noPhoto = {};      // order id -> true: the driver said no photo is possible here
const checked = {};      // order id -> which of its items the driver ticked at the address (several stops: before the photo)
const preLeft = {};      // order id -> where the driver said he is leaving it (from "nobody home")
const ups = {};          // order id -> { done, total, pct, failed } for uploads still running

// ---- No signal (2026-11-30): nothing is lost. A tap that cannot be sent (Start, Delivered, Problem) is kept on this
// phone, the page shows it as done, and it is sent by itself when the signal is back. A photo taken meanwhile waits
// on the phone too. Each tap carries its own one-time number, so sending it twice can never count twice.
let offline = false, flushing = false, kept = {};      // kept: order id -> photos waiting on this phone
const Q_KEY = "loop_driver_queue", C_KEY = "loop_driver_cache", QUEUED = ["start", "delivered", "problem"];
const queue = () => { try { return JSON.parse(store.get(Q_KEY) || "[]"); } catch (e) { return []; } };
const setQueue = q => store.set(Q_KEY, q.length ? JSON.stringify(q) : "");
function applyLocal(j) {
  const o = data && data.mine.find(x => x.id === j.o);
  if (!o) return;
  if (j.action === "start") o.status = "out"; else if (j.action === "delivered") o.status = "delivered"; else if (j.action === "problem") o.problem = "failed";
  o.waiting = true;
}
// The stops as last seen, kept on this phone only while there are stops left, so the page still shows them if it is
// opened with no signal. Tied to this sign-in; thrown away after 16 hours.
function saveCache() { store.set(C_KEY, data && data.mine.some(o => o.status !== "delivered" && o.problem !== "failed") ? JSON.stringify({ at: Date.now(), who: auth.key.slice(0, 8), data }) : ""); }
function readCache() { try { const c = JSON.parse(store.get(C_KEY) || "null"); return c && c.who === auth.key.slice(0, 8) && Date.now() - c.at < 16 * 3600e3 ? c.data : null; } catch (e) { return null; } }
const filesDb = () => new Promise((ok, bad) => { const r = indexedDB.open("loop_driver", 1); r.onupgradeneeded = () => r.result.createObjectStore("files", { autoIncrement: true }); r.onsuccess = () => ok(r.result); r.onerror = () => bad(r.error); });
async function keepFile(orderId, blob) {
  const db = await filesDb(), buf = await blob.arrayBuffer();
  await new Promise((ok, bad) => { const tx = db.transaction("files", "readwrite"); tx.objectStore("files").add({ o: orderId, buf, at: Date.now() }); tx.oncomplete = ok; tx.onerror = () => bad(tx.error); });
  kept[orderId] = (kept[orderId] || 0) + 1;
}
async function keptFiles() {
  const db = await filesDb();
  return new Promise((ok, bad) => { const out = [], c = db.transaction("files").objectStore("files").openCursor();
    c.onsuccess = () => { const cur = c.result; if (cur) { out.push({ key: cur.key, ...cur.value }); cur.continue(); } else ok(out); }; c.onerror = () => bad(c.error); });
}
async function dropFile(key) { const db = await filesDb(); await new Promise((ok, bad) => { const tx = db.transaction("files", "readwrite"); tx.objectStore("files").delete(key); tx.oncomplete = ok; tx.onerror = () => bad(tx.error); }); }
async function countKept() { const k = {}; try { for (const f of await keptFiles()) k[f.o] = (k[f.o] || 0) + 1; } catch (e) { /* no storage on this phone: nothing is kept */ } kept = k; }
const noSignal = e => e && (e.code === "offline" || /no connection/i.test(e.message || ""));
async function flush() {      // send what was kept, oldest first; stop at the first one that still has no signal
  if (flushing) return 0; flushing = true;
  let sent = 0;
  try {
    while (queue().length) {
      const j = queue()[0];
      try { await rpc("driver_action", { p_order: j.o, p_action: j.action, p_arg: j.arg }); sent++; }
      catch (e) { if (noSignal(e)) return sent; toast(`A tap saved earlier was not accepted (${e.message}). Tell the shop.`, true); }
      setQueue(queue().slice(1));
    }
    let files = [];
    try { files = await keptFiles(); } catch (e) { files = []; }
    for (const f of files) {
      try { await uploadMedia(f.o, new Blob([f.buf], { type: "image/jpeg" }), "proof", "", () => {}); sent++; }
      catch (e) { if (noSignal(e)) break; }
      await dropFile(f.key);
    }
    await countKept();
  } finally { flushing = false; }
  return sent;
}

async function act(o, action, arg = {}) {
  if (busy) return; busy = true; render();
  const body = { nonce: nonce(), ...arg };
  try {
    await rpc("driver_action", { p_order: o.id, p_action: action, p_arg: body }); askProblem = askDone = askLoad = nobody = null; openId = null; await load();
    const next = action === "delivered" ? todo()[0] : null;      // after a stop: straight on to the next one
    if (next && next.status !== "out") { toast(`Delivered. Next: ${(next.recipient && next.recipient.name) || next.for || ordNo(next.order)}`, false, ["Start it", () => startStop(next)]); window.scrollTo(0, 0); }
    else toast(action === "delivered" && !todo().length ? "Delivered. That was the last stop." : "Saved: " + ordNo(o.order));
  }
  catch (e) {
    if (noSignal(e) && QUEUED.includes(action)) {
      if (action !== "start") body.note = [body.note, `(tapped at ${fmtTime(new Date().toISOString())} with no signal, sent later)`].filter(Boolean).join(" ");
      const j = { o: o.id, action, arg: body, at: Date.now() };
      setQueue([...queue(), j]); offline = true; applyLocal(j); saveCache(); askProblem = askDone = askLoad = nobody = null; openId = null;
      toast("No signal. Saved on this phone: it sends by itself when the signal is back.");
    } else toast("Not saved: " + e.message, true);
  }
  finally { busy = false; render(); }
}
// ---- Load-up checklist: tick each stop as it goes in the car. Kept on this phone for today only. Starting a route
// with a stop not ticked asks once, so nothing is left behind at the shop.
const dayKey = () => new Date().toLocaleDateString("en-CA");
function loadedSet() { try { const j = JSON.parse(store.get("loop_loaded") || "{}"); return new Set(j.day === dayKey() ? j.ids : []); } catch (e) { return new Set(); } }
function setLoaded(id, on) { const s = loadedSet(); if (on) s.add(id); else s.delete(id); store.set("loop_loaded", JSON.stringify({ day: dayKey(), ids: [...s] })); render(); }
const notLoaded = () => { const s = loadedSet(); return todo().filter(x => x.status !== "out" && !s.has(x.id)); };
// Start tells the customer "on its way". Two things are asked first: flowers the shop has not marked ready yet
// (2026-12-01: a test tap on an order that was not even made nearly sent that message), and stops not ticked as loaded.
function startStop(o, anyway) {
  if (!anyway && (o.status !== "ready" || (todo().length > 1 && notLoaded().length))) { openId = o.id; askLoad = o.id; render(); return; }
  act(o, "start");
}
// ---- Two small chats per stop (2026-11-30), both through the shop, never from the driver's own number:
//   "rcpt" = texts with the RECIPIENT of this delivery, sent from the shop's text number (443-594-6464);
//   "shop" = a chat with the shop that is filed inside this order, so the shop knows which delivery it is about.
const chat = { id: null, kind: "", data: null, busy: false, inp: null };
const QUICK = ["I'm outside with your flowers.", "I'm about 5 minutes away with a flower delivery for you.", "Where would you like me to leave the flowers?"];
async function loadChat(body) {
  const id = chat.id, kind = chat.kind;
  if (!id) return;
  try { const r = await rpc(kind === "rcpt" ? "driver_texts" : "driver_msg", body ? { p_order: id, p_body: body } : { p_order: id }); if (chat.id === id && chat.kind === kind) { const same = JSON.stringify(chat.data) === JSON.stringify(r); chat.data = r; if (!same || body) render(); } return r; }
  catch (e) { if (body) throw e; if (chat.id === id && !chat.data) { chat.data = { msgs: [], can: false, why: noSignal(e) ? "No signal right now. Texts and messages need signal." : e.message }; render(); } }
}
function openChat(o, kind) {
  chat.id = o.id; chat.kind = kind; chat.data = null;
  chat.inp = el("input", { class: "in", type: "text", maxlength: kind === "rcpt" ? 400 : 600, placeholder: kind === "rcpt" ? "Text to " + ((o.recipient && o.recipient.name) || "the recipient").split(" ")[0] + "…" : "Message to the shop…",
    "aria-label": kind === "rcpt" ? "Text to the recipient" : "Message to the shop", onkeydown: e => { if (e.key === "Enter") { e.preventDefault(); sendChat(); } } });
  render(); loadChat();
}
async function sendChat() {
  const v = chat.inp ? chat.inp.value.trim() : "";
  if (!v || chat.busy) return;
  chat.busy = true; render();
  try { await loadChat(v); chat.inp.value = ""; toast(chat.kind === "rcpt" ? "Text sent from the shop's number" : "Sent to the shop"); }
  catch (e) { toast(noSignal(e) ? "No signal: not sent. Try again in a moment." : "Not sent: " + e.message, true); }
  finally { chat.busy = false; render(); }
}
setInterval(() => { if (chat.id && !chat.busy && document.visibilityState === "visible") loadChat(); }, 8000);      // answers show up by themselves
function chatPanel(o) {
  const d = chat.data, rc = chat.kind === "rcpt", B = (label, fn, cls) => el("button", { class: "btn " + (cls || ""), type: "button", disabled: chat.busy, onclick: fn }, label);
  const bubble = (mine_, head, body, foot) => el("div", { class: "bub" + (mine_ ? " me" : "") }, head && el("b", {}, head), el("span", {}, body), foot && el("small", {}, foot));
  return el("div", { class: "ask" },
    el("b", {}, rc ? "Texts with " + ((o.recipient && o.recipient.name) || "the recipient") : "Chat with the shop about this delivery"),
    el("span", { class: "sub" }, rc ? "They see the shop's number (443-594-6464), not yours. The shop sees these texts too." : "The shop sees this inside this order and is alerted. Their answer shows here."),
    !d ? el("span", { class: "sub" }, "Reading…")
      : el("div", { class: "thread" }, d.msgs.length ? d.msgs.map(m => rc
          ? bubble(m.dir === "out", m.dir === "out" ? (m.by || "Shop") : "Them", m.body || (m.pics ? "[picture: ask the shop to look at it]" : ""), fmtTime(m.at) + (m.dir === "out" && m.state === "failed" ? " · NOT delivered" : m.dir === "out" && m.state === "queued" ? " · sending…" : ""))
          : bubble(m.from === "driver", m.from === "driver" ? "" : m.name + " (shop)", m.body, fmtTime(m.at)))
        : el("span", { class: "sub" }, rc ? "No texts yet." : "Nothing yet.")),
    d && rc && d.can === false ? el("span", { class: "say" }, d.why) : null,
    d && (!rc || d.can) ? [rc && el("div", { class: "row" }, QUICK.map(q => el("button", { class: "lnk", type: "button", onclick: () => { chat.inp.value = q; chat.inp.focus(); } }, q))),
      el("div", { class: "row" }, chat.inp, B("Send", sendChat, "p"))] : null,
    el("div", { class: "row" }, B("Close", () => { chat.id = null; chat.data = null; render(); })));
}
async function saveAddrNote(o, text) {
  if (busy) return; busy = true; render();
  try { await rpc("addr_note_set", { p_order: o.id, p_text: text }); noteFor = null; await load(); toast(text.trim() ? "Note saved for this address" : "Note removed"); }
  catch (e) { toast("Not saved: " + e.message, true); }
  finally { busy = false; render(); }
}

// ---- Photos and videos: as many as needed, before or after "Delivered". Photos are shrunk on the phone; videos go
// up as they are and the shop PC compresses them. Everything is filed under the order for good.
function addFiles(o, input) {
  input.onchange = async () => {
    const files = [...input.files]; input.value = "";
    if (!files.length) return;
    const u = ups[o.id] = ups[o.id] || { done: 0, total: 0, pct: 0, failed: 0 };
    u.total += files.length; render();
    for (const f of files) {
      try { await uploadMedia(o.id, f, "proof", "", p => { u.pct = p; paint(o.id); }); }
      catch (e) {
        // no signal: a photo is shrunk and kept on this phone, and goes up by itself later (a video is too big to keep)
        let saved = false;
        if (noSignal(e) && !(f.type || "").startsWith("video/")) { try { await keepFile(o.id, await shrink(f)); saved = true; offline = true; } catch (e2) { saved = false; } }
        if (saved) toast("No signal. The photo is kept on this phone and sent when the signal is back.");
        else { u.failed++; toast(noSignal(e) && (f.type || "").startsWith("video/") ? "No signal: a video cannot be kept for later. Take a photo instead." : e.message, true); }
      }
      u.done++; u.pct = 0; paint(o.id);
    }
    if (u.done >= u.total) { toast(u.failed ? `${u.total - u.failed} saved, ${u.failed} failed` : u.total > 1 ? `${u.total} files saved` : "Saved", !!u.failed); delete ups[o.id]; await load(); render(); }
  };
  input.click();
}
function paint(id) { const n = document.getElementById("up-" + id); if (n) n.replaceWith(upLine({ id })); }
function upLine(o) {
  const u = ups[o.id];
  if (!u) return el("div", { id: "up-" + o.id, class: "up" }, [o.media ? `${o.media} photo${o.media > 1 ? "s / videos" : " or video"} saved for this delivery.` : "",
    kept[o.id] ? `${kept[o.id]} photo${kept[o.id] > 1 ? "s" : ""} waiting on this phone for signal.` : ""].filter(Boolean).join(" ") || null);
  return el("div", { id: "up-" + o.id, class: "up" }, `Sending ${Math.min(u.done + 1, u.total)} of ${u.total}. Keep this page open.`, el("div", { class: "bar2" }, el("i", { style: `width:${Math.round(u.pct * 100)}%` })));
}

// ---- Location sharing: only while one of MY deliveries is on its way, only while this page is open on screen.
// The customer's tracking page shows the position with the time it was last seen; the shop sees the route.
let geoWatch = null, geo = "idle", lastSent = 0, wake = null, shareOff = store.get("loop_driver_share") === "off";
const outNow = () => data ? data.mine.filter(o => o.status === "out" && o.problem !== "failed") : [];
function onPos(p) {
  const was = geo; geo = "on"; me = { lat: p.coords.latitude, lng: p.coords.longitude, at: Date.now() };
  if (was !== "on") render();
  if (p.coords.accuracy > 500 || Date.now() - lastSent < 20000) return;
  lastSent = Date.now();
  for (const o of outNow()) rpc("driver_action", { p_order: o.id, p_action: "position", p_arg: { lat: p.coords.latitude, lng: p.coords.longitude } }).catch(() => {});
}
function onPosErr(e) { geo = e.code === 1 ? "denied" : "weak"; render(); }
// Inside the BT Driver iPhone app (ios/BTDriver) the APP follows the phone, so the position keeps coming while the
// maps app is on screen: the page only tells it which deliveries are on their way, and the app tells the page what
// the location is doing (window.btDriverState). In a browser the page does it itself, only while it is on screen.
const driverApp = () => { try { return window.webkit.messageHandlers.btDriver || null; } catch (e) { return null; } };
window.btDriverState = s => { if (["asking", "on", "weak", "denied", "idle"].includes(s) && s !== geo) { geo = s; render(); } };
async function syncGeo() {
  const app = driverApp();
  if (app) {
    // On duty = there are stops left on my route. The shop's owner sees where I am for that time (and only then);
    // a customer still sees me only while THEIR delivery is on its way.
    const duty = !shareOff && todo().length > 0, ids = shareOff ? [] : outNow().map(o => o.id), sig = duty + "|" + ids.join(",") + "|" + auth.key;
    if (sig !== syncGeo.sent) { syncGeo.sent = sig; if (duty && geo === "idle") geo = "asking"; if (!duty) geo = "idle"; app.postMessage({ duty, out: ids, k: auth.key, d: auth.device }); }
    return;
  }
  const want = outNow().length > 0 && !shareOff && "geolocation" in navigator && document.visibilityState === "visible";
  if (want && geoWatch == null) {
    geo = "asking";
    geoWatch = navigator.geolocation.watchPosition(onPos, onPosErr, { enableHighAccuracy: true, maximumAge: 10000, timeout: 30000 });
    try { if (navigator.wakeLock) wake = await navigator.wakeLock.request("screen"); } catch (e) {}   // keep the screen on while sharing
  } else if (!want && geoWatch != null) {
    navigator.geolocation.clearWatch(geoWatch); geoWatch = null; lastSent = 0; geo = "idle";
    try { if (wake) wake.release(); } catch (e) {} wake = null;
  }
}
function setShare(on) { shareOff = !on; store.set("loop_driver_share", on ? "on" : "off"); syncGeo(); render(); }
// The shop's owner is told ONE WORD about this phone's location sharing (never a position): on, asking, weak, denied,
// off or idle. So a phone that is not sharing shows up in the Orders app instead of going unnoticed (2026-12-01: a
// delivery was driven with no route recorded and nobody could tell why). Sent on a change, and every 5 minutes
// while this page is on screen.
function tellGeo(again) {
  if (!data || offline) return;
  const state = shareOff ? "off" : !driverApp() && !("geolocation" in navigator) ? "denied" : geo, stops = todo().length, sig = state + "|" + stops;
  if (!again && sig === tellGeo.sent) return;
  tellGeo.sent = sig;
  rpc("driver_geo", { p_state: state, p_app: !!driverApp(), p_stops: stops }).catch(() => { tellGeo.sent = ""; });
}
setInterval(() => { if (document.visibilityState === "visible") tellGeo(true); }, 300000);
function shareLine() {
  const app = !!driverApp();
  if (!app && !("geolocation" in navigator)) return null;
  const link = (label, fn) => el("button", { type: "button", onclick: fn }, label);
  if (shareOff) return el("div", { class: "share off" }, el("span", {}, "Location sharing is off. The customer sees \"on its way\" with no map."), link("Turn on", () => setShare(true)));
  if (geo === "denied") return el("div", { class: "share off" }, el("span", {}, app ? "Location is switched off for BT Driver. Turn it on in the phone's Settings > BT Driver > Location to show the customer a map."
    : "This phone is blocking location for this page. Allow it in the browser's site settings to show the customer a map."));
  if (geo === "weak") return el("div", { class: "share off" }, el("span", {}, "Can't get a location fix right now. Still trying."), link("Stop", () => setShare(false)));
  return el("div", { class: "share" }, el("span", {}, geo !== "on" ? "Getting your location…" : app ? "The shop can see where you are while you have stops left, also behind your maps app. A customer sees you only while their delivery is on its way."
    : "The customer and the shop can see where you are while this page is open."), link("Stop sharing", () => setShare(false)));
}

const stage = o => o.status === "ready" ? "Ready to load" : o.status === "preparing" ? "Being made" : "Not started yet";
// The route (2026-11-30): the shop sends the stops in driving order. `todo` = the stops still to do, in that order.
const where = o => o.recipient ? [o.recipient.address, o.recipient.city, o.recipient.state, o.recipient.zip].filter(Boolean).join(", ") : "";
const todo = () => data ? data.mine.filter(o => o.status !== "delivered" && o.problem !== "failed") : [];
function routeLink() {      // every stop left, in order, as one trip in Google Maps (it takes up to 9 stops before the last)
  const xs = todo().map(where).filter(Boolean).slice(0, 10);
  if (xs.length < 2) return null;
  const url = "https://www.google.com/maps/dir/?api=1&travelmode=driving&destination=" + encodeURIComponent(xs[xs.length - 1]) + "&waypoints=" + xs.slice(0, -1).map(encodeURIComponent).join("%7C");
  return el("a", { class: "rlink", href: url, target: "_blank", rel: "noopener noreferrer" }, icon("pin", 16), ` Whole route in Google Maps (${xs.length} stops)`);
}
// ---- The route as a short list (owner, 2026-12-01: "i dont want one pill to cover almost half the screen"). Each
// stop is ONE slim row, in route order; finished stops fade. The stop this phone has reached is highlighted. A tap on
// a row opens that stop, and only there do its buttons show (stopRow = the row, mine = the opened stop).
// `me` = where this phone was last seen: the page's own reading in a browser, else what the app sent to the shop.
let openId = null, me = null;
const HERE_MILES = 0.12;      // about two hundred yards
const milesTo = (a, b) => { const t = x => x * Math.PI / 180, h = Math.sin(t(b.lat - a.lat) / 2) ** 2 + Math.cos(t(a.lat)) * Math.cos(t(b.lat)) * Math.sin(t(b.lng - a.lng) / 2) ** 2; return 2 * 3958.8 * Math.asin(Math.sqrt(h)); };
const near = o => { const r = o.recipient; return !!(me && Date.now() - me.at < 180000 && r && r.lat != null && r.lng != null && o.status !== "delivered" && o.problem !== "failed"
  && milesTo(me, { lat: Number(r.lat), lng: Number(r.lng) }) <= HERE_MILES); };
const nearSig = () => todo().filter(near).map(o => o.id).join(",");
async function whereAmI() {
  if (!data || offline || !todo().length) return;
  try { const p = await rpc("driver_where"); if (p && p.lat != null) me = { lat: Number(p.lat), lng: Number(p.lng), at: new Date(p.at).getTime() }; } catch (e) { /* the list works without it */ }
}
setInterval(async () => {
  if (!data || openId || busy || document.visibilityState !== "visible" || !todo().length) return;
  const was = nearSig(); await whereAmI();
  if (nearSig() !== was && !openId && !busy) render();
}, 15000);
function openStop(o) {
  openId = o.id; askProblem = askLoad = nobody = noteFor = null; chat.id = null; chat.data = null;
  askDone = o.status === "out" && o.problem !== "failed" ? o.id : null;      // on its way: straight to "right order?" and the photo
  render(); window.scrollTo(0, 0);
}
// One step back, for the swipe from the left edge in the app: a photo -> the stop; a box inside a stop (problem,
// nobody home, address note, "not loaded", a chat) -> the stop itself; an opened stop -> all stops.
function goBack() {
  const m = document.querySelector(".lightbox");
  if (m) return m.remove();
  if (busy || !openId) return;
  if (nobody != null) { nobody = null; return render(); }
  if (chat.id || askProblem != null || noteFor != null || askLoad != null) { chat.id = null; chat.data = null; askProblem = askLoad = noteFor = null; return render(); }
  closeStop();
}
function closeStop() { openId = null; askProblem = askDone = askLoad = nobody = noteFor = null; chat.id = null; chat.data = null; render(); }
function stopRow(o, i) {
  const r = o.recipient, done = o.status === "delivered", failed = o.problem === "failed", out = o.status === "out";
  const left = todo(), next = left[0] === o, here = near(o), many = left.length > 1;
  const name = (r && r.name) || o.for || o.arrangement || "Order";
  const line = done ? "Delivered" : failed ? "Not delivered" : [r ? [r.address, r.city].filter(Boolean).join(", ") : [o.city, o.zip].filter(Boolean).join(" "), o.due_window].filter(Boolean).join(" · ");
  const tag = done || failed ? "" : here ? "You're here · tap to open" : out ? "On your way" + (o.eta ? " · about " + fmtTime(o.eta) : "")
    : (next ? "Next stop" : "") + (o.status !== "ready" ? (next ? " · " : "") + stage(o).toLowerCase() : "");
  return el("div", { class: "stop" + (done ? " done" : failed ? " bad" : here ? " here" : next || out ? " next" : "") },
    el("button", { class: "sm", type: "button", "aria-label": `Stop ${i + 1}, ${name}. ${tag || line}. Open`, onclick: () => openStop(o) },
      el("span", { class: "num" }, done ? icon("check", 15) : failed ? "!" : String(i + 1)),
      el("span", { class: "sw" }, el("b", {}, name), el("small", {}, line), tag && el("i", {}, tag),
        o.chat && o.chat.shop > 0 && el("i", { class: "m" }, "New message from the shop"), o.waiting && el("i", { class: "m" }, "Saved on this phone, waiting for signal"))),
    !done && !failed && !out && many
      ? el("label", { class: "ld" }, el("input", { type: "checkbox", checked: loadedSet().has(o.id), "aria-label": "Loaded in the car: " + name, onchange: e => setLoaded(o.id, e.target.checked) }), el("small", {}, "Loaded"))
      : el("span", { class: "chev", "aria-hidden": "true" }, "›"));
}
function mine(o) {
  const r = o.recipient, B = (label, fn, cls) => el("button", { class: "btn " + (cls || ""), type: "button", disabled: busy, onclick: fn }, label);
  const full = where(o);
  const done = o.status === "delivered", out = o.status === "out", failed = o.problem === "failed";
  const left = todo(), at = left.indexOf(o), next = at === 0, many = left.length > 1;
  const things = (o.items || []).filter(i => i && i.name).map(i => (Number(i.qty) > 1 ? i.qty + " × " : "") + i.name);
  // Several stops in the car (owner, 2026-12-01): at the address the driver first ticks every item of THIS order,
  // and only then can take the delivery photo. It is the moment a wrong arrangement gets handed over.
  const multi = data.mine.filter(x => x.problem !== "failed").length > 1;
  const list = things.length ? things : [o.arrangement || "The arrangement"];
  const ticks = checked[o.id] || (checked[o.id] = new Set());
  const itemsOk = !multi || list.every((_, i) => ticks.has(i));
  const files = el("div", { class: "row" }, B([icon("camera"), " Photo / video"], () => addFiles(o, document.getElementById("cam"))), B("From my phone", () => addFiles(o, document.getElementById("lib"))));
  return el("div", { class: "tk det" + (done ? " done" : "") },
    // the person first, in bold, then the address (owner, 2026-12-01); what to take comes after
    el("div", { class: "top" }, el("b", { class: "who" }, (r && r.name) || o.for || o.arrangement || "Order"),
      el("span", { class: "pill" + (failed ? " w" : near(o) ? " here" : out ? " now" : "") }, done ? "Delivered" : failed ? "Not delivered" : near(o) ? "You're here" : out ? "On your way" : stage(o))),
    !done && r && full && el("p", { class: "addr" }, full),
    el("p", { class: "sub" }, [ordNo(o.order), o.due_window, o.tone === "quiet" && "Sympathy", o.waiting && "saved on this phone, waiting for signal"].filter(Boolean).join(" · ")),
    (things.length || o.arrangement) && ((r && r.name) || o.for) && el("p", { class: "sub" }, (done ? "" : "Take: ") + (things.length ? things.join(", ") : o.arrangement)),
    !done && !out && many && el("label", { class: "tick" }, el("input", { type: "checkbox", checked: loadedSet().has(o.id), onchange: e => setLoaded(o.id, e.target.checked) }), " Loaded in the car"),
    !done && o.eta && left.some(x => x.status === "out") && el("p", { class: "sub" }, (out ? "Arriving about " : "You should reach it about ") + fmtTime(o.eta)),
    !done && o.addr_note && noteFor !== o.id && el("p", { class: "say" }, "Note for this address: " + o.addr_note),
    !done && r && noteFor !== o.id && el("button", { class: "lnk", type: "button", onclick: () => { noteFor = o.id; render(); } }, o.addr_note ? "Change the address note" : "Add a note for this address (gate code, which door)"),
    !done && noteFor === o.id && el("div", { class: "row" }, el("input", { class: "in", id: "an-" + o.id, type: "text", maxlength: 300, value: o.addr_note || "", placeholder: "Gate code, which door, where to park", "aria-label": "Note for this address" }),
      B("Save", () => saveAddrNote(o, document.getElementById("an-" + o.id).value), "p"), B("Back", () => { noteFor = null; render(); })),
    !done && !r && el("p", { class: "sub" }, "For " + (o.for || "the recipient") + ". The address is on the ticket."),
    !done && o.instructions && el("p", { class: "say" }, o.instructions),
    !done && el("div", { class: "acts4" },
      r && el("a", { class: "ab", href: "https://www.google.com/maps/dir/?api=1&destination=" + encodeURIComponent(full), target: "_blank", rel: "noopener noreferrer", "aria-label": "Navigate to this address" }, icon("pin", 19), "Go"),
      r && r.phone && el("a", { class: "ab", href: "tel:" + r.phone, "aria-label": "Call the recipient" }, icon("phone", 19), "Call"),
      r && r.phone && el("button", { class: "ab", type: "button", disabled: busy, "aria-label": "Text the recipient", onclick: () => openChat(o, "rcpt") }, icon("chat", 19), "Text"),
      el("button", { class: "ab" + (o.chat && o.chat.shop > 0 ? " new" : ""), type: "button", disabled: busy, "aria-label": "Message the shop about this delivery", onclick: () => openChat(o, "shop") }, icon("messages", 19),
        o.chat && o.chat.shop > 0 ? `Shop (${o.chat.shop} new)` : "Shop")),
    chat.id === o.id && chatPanel(o),
    // the customer is told "on its way" at this tap, so on a route only the next stop offers it as the main button
    !done && !out && askLoad !== o.id && el("div", { class: "row" }, B(many && !next && !failed ? "Start this one now instead" : "Start delivery", () => startStop(o), many && !next ? "" : "p")),
    !done && !out && askLoad === o.id && el("div", { class: "ask" },
      o.status !== "ready" && el("b", {}, "The shop has not marked this order ready yet. Starting tells the customer the flowers are on their way."),
      todo().length > 1 && notLoaded().length ? [el("b", {}, `${notLoaded().length} stop${notLoaded().length === 1 ? " is" : "s are"} not ticked as loaded:`),
        el("span", {}, notLoaded().map(x => (x.recipient && x.recipient.name) || x.for || ordNo(x.order)).join(", "))] : null,
      el("div", { class: "row" }, B("Start anyway", () => startStop(o, true), "p"), B("Back", () => { askLoad = null; render(); }))),
    out && !failed && !driverApp() && shareLine(),
    (done || out && itemsOk) && askDone !== o.id && files, (out || done) && upLine(o),
    out && askProblem !== o.id && askDone !== o.id && el("div", { class: "row" }, B(multi && !itemsOk ? "I'm at the address" : "Delivered", () => { askDone = o.id; render(); }, "p"), B("Problem", () => { askProblem = o.id; render(); }, "d")),
    // Delivered = the door photo first, then who has the flowers. Two taps at the door, and there is always proof.
    out && askDone === o.id && !itemsOk && el("div", { class: "ask" },
      el("b", {}, "Right order? Tick each item as you take it out" + ((r && r.name) || o.for ? " for " + ((r && r.name) || o.for) : "") + "."),
      list.map((x, i) => el("label", { class: "tick" }, el("input", { type: "checkbox", checked: ticks.has(i), onchange: e => { if (e.target.checked) ticks.add(i); else ticks.delete(i); render(); } }), " " + x)),
      el("small", { class: "sub" }, "The photo comes next, once every item is ticked."),
      el("button", { class: "lnk d", type: "button", onclick: () => { askDone = null; delete preLeft[o.id]; askProblem = o.id; render(); } }, "Problem with this stop")),
    out && askDone === o.id && itemsOk && el("div", { class: "ask" },
      (o.media > 0 || ups[o.id] || kept[o.id]) ? el("b", {}, ups[o.id] ? "Sending the photo…" : (kept[o.id] && !(o.media > 0) ? "Photo kept on this phone (no signal). " : "Photo saved. ") + "Where did you leave the flowers?")
        : noPhoto[o.id] ? el("b", {}, "No photo. Where did you leave the flowers?")
        : [el("b", {}, "First, the photo at the door"), el("div", { class: "row" }, B([icon("camera"), " Take the photo"], () => addFiles(o, document.getElementById("cam")), "p"), B("From my phone", () => addFiles(o, document.getElementById("lib"))),
            B("No photo possible", () => { noPhoto[o.id] = true; render(); }))],
      (o.media > 0 || kept[o.id] || noPhoto[o.id]) && !ups[o.id] && el("div", { class: "row" },
        [["Handed to them", "Recipient"], ["At the door", "At the door"], ["Front desk", "Front desk"], ["Flower room", "Flower room"], ["Neighbor", "Neighbor"], ["Lobby / office", "Lobby"]]
          .map(([label_, x]) => B(label_, () => act(o, "delivered", { note: "Left with: " + x + ([preLeft[o.id] && "nobody home", noPhoto[o.id] && !(o.media > 0) && !kept[o.id] && "no photo possible", multi && "items checked"].filter(Boolean).length
            ? " (" + [preLeft[o.id] && "nobody home", noPhoto[o.id] && !(o.media > 0) && !kept[o.id] && "no photo possible", multi && "items checked"].filter(Boolean).join(", ") + ")" : "") }), !preLeft[o.id] || preLeft[o.id] === x ? "p" : ""))),
      el("button", { class: "lnk d", type: "button", onclick: () => { askDone = null; delete preLeft[o.id]; askProblem = o.id; render(); } }, "Problem with this stop")),
    out && askProblem === o.id && nobody !== o.id && el("div", { class: "row" },
      B("Nobody home", () => { nobody = o.id; render(); }, "d"), ["Wrong address", "Refused", "Other"].map(x => B(x, () => act(o, "problem", { reason: x }), "d")), B("Back", () => { askProblem = null; render(); })),
    // Nobody home: try the phone first; if it can be left safely it is still a delivery (photo first, as always);
    // only "bringing it back" tells the customer and the shop that it could not be delivered.
    out && askProblem === o.id && nobody === o.id && el("div", { class: "ask" }, el("b", {}, "Nobody home. What now?"),
      el("div", { class: "row" }, r && r.phone && el("a", { class: "btn p", href: "tel:" + r.phone }, icon("phone"), " Call them first"), el("a", { class: "btn", href: "tel:+14439305040" }, icon("phone"), " Call the shop")),
      el("div", { class: "row" }, [["Leave with a neighbor", "Neighbor"], ["Leave at the door, out of sight", "At the door"], ["Leave at the front desk / office", "Front desk"]]
        .map(([label_, x]) => B(label_, () => { preLeft[o.id] = x; nobody = askProblem = null; askDone = o.id; render(); }))),
      el("div", { class: "row" }, B("Bringing it back to the shop", () => act(o, "problem", { reason: "Nobody home", note: "Bringing it back to the shop" }), "d"), B("Back", () => { nobody = null; render(); }))));
}
function open(o) {
  const name = o.for || o.arrangement || "Order";
  return el("div", { class: "stop" },
    el("span", { class: "sm" }, el("span", { class: "num" }, "+"),
      el("span", { class: "sw" }, el("b", {}, name), el("small", {}, [[o.city, o.zip].filter(Boolean).join(" "), o.due_window, stage(o)].filter(Boolean).join(" · ")))),
    el("button", { class: "btn s", type: "button", disabled: busy, "aria-label": "Take this delivery: " + name, onclick: () => act(o, "claim") }, "Take"));
}

function note(title, text, again, code) {
  app.replaceChildren(el("div", { class: "center" }, el("h1", {}, title), el("p", {}, text), code && codeBox(() => start())));
  clearTimeout(note.t); if (again) note.t = setTimeout(start, 8000);
}
// ---- Refresh (owner, 2026-12-01): updates to this page reach the phone without a cable. The button fetches the
// page's own files again, past the copy the phone keeps for a few minutes, and reloads. Taps and photos waiting for a
// signal are kept on the phone, so they survive it. A red dot shows when a newer version has been published.
const APPV = { mine: null, told: false, fresh: false };
const appFiles = () => [location.href.split("#")[0], "lib.js", "driver.js"].map(u => new URL(u, location.href).href);
async function refreshApp() {
  if (Object.keys(ups).length) return toast("A photo is still being sent. Try again in a moment.", true);
  const b = document.getElementById("refresh");
  if (b) { b.disabled = true; b.classList.add("spin"); }
  try { await Promise.all(appFiles().map(u => fetch(u, { cache: "reload" }))); } catch (e) { /* no signal: a plain reload is all that can be done */ }
  location.reload();
}
async function appVersion(how) {       // a short fingerprint of driver.js: the kept copy ("force-cache") or the published one ("no-store")
  const r = await fetch(new URL("driver.js", location.href), { method: how === "no-store" ? "HEAD" : "GET", cache: how });
  return r.ok ? r.headers.get("etag") || r.headers.get("last-modified") || "" : "";
}
async function appCheck() {
  try {
    if (APPV.mine == null) APPV.mine = await appVersion("force-cache");
    const now = await appVersion("no-store");
    if (!now || !APPV.mine || now === APPV.mine || APPV.fresh) return;
    APPV.fresh = true;
    const b = document.getElementById("refresh");
    if (b) { b.classList.add("new"); b.title = "A newer version is ready. Tap to refresh."; }
    if (!APPV.told) { APPV.told = true; toast("A newer version of the app is ready.", false, ["Refresh", refreshApp]); }
  } catch (e) { /* no signal, or the host hides these headers: the button still works */ }
}
setTimeout(appCheck, 8000);
setInterval(() => { if (document.visibilityState === "visible") appCheck(); }, 300000);
document.addEventListener("visibilitychange", () => { if (document.visibilityState === "visible") appCheck(); });
function render() {
  if (!data) return;
  const typing = chat.inp && document.activeElement === chat.inp;      // a redraw must not take the keyboard away
  setTimeout(() => { if (typing && chat.id && chat.inp.isConnected) chat.inp.focus(); }, 0);
  const cur = openId ? data.mine.find(o => o.id === openId) : null;
  if (openId && !cur) openId = null;
  const left = todo(), refreshBtn = el("button", { id: "refresh", class: "rbtn" + (APPV.fresh ? " new" : ""), type: "button", title: APPV.fresh ? "A newer version is ready. Tap to refresh." : "Get the latest version of this app", onclick: refreshApp }, icon("refresh", 16), " Refresh");
  const waitLine = offline || queue().length || Object.keys(kept).length ? el("div", { class: "share off" }, el("span", {}, (offline ? "No signal. Keep working: taps and photos are saved on this phone and sent when the signal is back."
      : "Sending what was saved on this phone…") + ((queue().length || Object.keys(kept).length) ? ` Waiting: ${queue().length + Object.values(kept).reduce((a, b) => a + b, 0)}.` : ""))) : null;
  if (cur) app.replaceChildren(
    el("div", { class: "hd" }, el("button", { class: "bk", type: "button", onclick: closeStop }, "‹ All stops"),
      el("span", { class: "sub" }, data.mine.length > 1 ? `Stop ${data.mine.indexOf(cur) + 1} of ${data.mine.length}` : ""), refreshBtn),
    waitLine, mine(cur));
  else app.replaceChildren(
    el("div", { class: "hd" }, el("h1", {}, "Hi " + data.me.name.split(" ")[0]), refreshBtn),
    waitLine,
    driverApp() && left.length ? shareLine() : null,      // in the app: shared for the whole route, said once at the top
    el("div", { class: "hd2" }, el("h2", {}, left.length > 1 ? `Your route: ${left.length} stops left` : left.length ? "Your delivery" : "Your deliveries"),
      left.length > 1 && notLoaded().length < left.filter(x => x.status !== "out").length ? el("span", { class: "sub" }, `Loaded ${left.filter(x => x.status !== "out").length - notLoaded().length} of ${left.filter(x => x.status !== "out").length}`) : null),
    routeLink(),
    ...(data.mine.length ? data.mine.map(stopRow) : [el("div", { class: "empty" }, "Nothing assigned to you right now.")]),
    el("h2", {}, "Waiting for a driver today"),
    ...(data.open.length ? data.open.map(open) : [el("div", { class: "empty" }, "No deliveries waiting.")]),
    data.day && (data.day.stops || data.day.miles > 0) ? el("p", { class: "sub day" }, `Today: ${data.day.stops} delivered` + (data.day.miles > 0 ? ` · about ${data.day.miles} miles` : "")) : null);
  syncGeo();
  tellGeo();
}
async function load() {
  try { data = await rpc("driver_view"); offline = false; queue().forEach(applyLocal); saveCache(); if (!me || Date.now() - me.at > 15000) whereAmI().then(() => { if (nearSig() && !openId && !busy) render(); }); }
  catch (e) {
    if (e.code === "LP403") { data = null; start(); }
    else if (e.code === "42501") { data = null; note("This link cannot open the driver page", "Ask the shop for a driver link."); }
    else if (noSignal(e)) offline = true;      // keep showing what this phone has
  }
}
// Redraw only when something changed: rebuilding the page under a finger can swallow a tap.
const refresh = async () => {
  if (!data || busy || askProblem != null || askDone != null || askLoad != null || noteFor != null) return;
  const before = JSON.stringify(data), was = offline + "|" + queue().length + "|" + JSON.stringify(kept);
  const sent = queue().length || Object.keys(kept).length ? await flush() : 0;
  await load();
  if (sent) toast(`Signal is back: ${sent} saved ${sent === 1 ? "item was" : "items were"} sent.`);
  if (JSON.stringify(data) !== before || was !== offline + "|" + queue().length + "|" + JSON.stringify(kept)) render();
};
window.addEventListener("online", () => refresh());
setInterval(() => { if (offline || queue().length || Object.keys(kept).length) refresh(); }, 10000);      // waiting for signal: look more often
document.addEventListener("visibilitychange", () => { if (document.visibilityState === "visible") refresh(); else syncGeo(); });   // back from the maps app
async function start() {
  if (!readLink(true)) return note("Deliveries", "Type the access code the shop gave you. It works once; after that this phone stays signed in.", false, true);
  const s = await hello();
  if (s === "pending") return note("Waiting for the shop", `This phone (“${deviceLabel()}”) needs the owner's OK once. Ask the shop to approve it; this page opens by itself after that.`, true);
  if (s === "blocked") return note("This phone has been blocked", "Ask the shop if you think this is a mistake.");
  if (s === "gone") return note("This sign-in is no longer active", "Ask the shop for a new access code and type it here.", false, true);
  await countKept();
  if (s === "offline") {
    const c = readCache();      // opened with no signal: show the stops this phone already has, and keep trying
    if (!c) return note("No connection", "Trying again in a few seconds…", true);
    data = c; offline = true; queue().forEach(applyLocal); render();
    return;
  }
  await load(); render();
  if (queue().length || Object.keys(kept).length) refresh();
}
// The page's own files are kept by the browser so it still opens with no signal (network first: an update is never
// held back). Not inside the iPhone app's web view, which has no such keeper.
if ("serviceWorker" in navigator && location.protocol === "https:") navigator.serviceWorker.register("sw.js").catch(() => {});
setInterval(refresh, 30000);
swipeBack(goBack);
start();
