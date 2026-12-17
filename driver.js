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
const staged = {};       // order id -> [{ file, url, video }]: photos taken at the door, shown for a check, NOT sent until he confirms
const leftAt = {};       // order id -> where he says the flowers were left (picked before the one Confirm button)
let sending = null;      // order id whose door photos are going up right now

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
    const next = action === "delivered" ? todo()[0] : null;      // after a stop: the button at the bottom goes straight on to the next one
    if (next && next.status !== "out") { toast(`Delivered. Next: ${nameOf(next)}`); window.scrollTo(0, 0); }
    else toast(action === "delivered" && !todo().length ? "Delivered. That was the last stop." : action === "start" ? "On its way: " + nameOf(o) : "Saved: " + ordNo(o.order));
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
const begun = () => !!data && data.mine.some(o => o.status === "delivered" || o.status === "out" || o.problem === "failed");
// asked once before a start: flowers the shop has not marked ready; before the route begins, any stop not ticked as
// loaded; once it has begun, only this stop itself
const mustAsk = o => o.status !== "ready" || (todo().length > 1 && (begun() ? !loadedSet().has(o.id) : notLoaded().length > 0));
function startStop(o, anyway) {
  if (!anyway && mustAsk(o)) { openId = o.id; askLoad = o.id; render(); return; }
  act(o, "start");
}
// ---- Start = ONE tap that marks the stop on its way AND opens the maps app on it (owner, 2026-12-03: "a button at
// the bottom ... that actually starts the navigation from the first delivery and maps should open up"). It is a real
// link, so the maps app opens from the tap itself; the "start" goes to the shop alongside. Only this stop's customer
// is told "on its way": each later customer hears it when the driver heads to them.
const nameOf = o => (o.recipient && o.recipient.name) || o.for || o.arrangement || "Order";
const mapsTo = o => "https://www.google.com/maps/dir/?api=1&travelmode=driving&destination=" + encodeURIComponent(where(o));
function goLink(o, label, cls, anyway) {
  if (!where(o)) return el("button", { class: "btn " + cls, type: "button", disabled: busy, onclick: () => startStop(o, anyway) }, label);
  return el("a", { class: "btn " + cls + (busy ? " off" : ""), href: mapsTo(o), target: "_blank", rel: "noopener noreferrer", onclick: e => {
    if (busy) return e.preventDefault();
    if (!anyway && mustAsk(o)) { e.preventDefault(); startStop(o); return; }
    act(o, "start");
  } }, icon("pin", 18), " " + label);
}
// The button at the bottom of the list. Before the route has begun it shows only once EVERY stop is ticked as loaded;
// after a stop is done it offers the next loaded stop.
function goBar() {
  const left = todo();
  if (!left.length || outNow().length) return null;
  const on = begun(), s = loadedSet(), wait = left.filter(o => !s.has(o.id)), target = on ? left.find(o => s.has(o.id)) : wait.length ? null : left[0];
  if (!target) return el("div", { class: "gobar hint" }, el("span", {}, left.length > 1
    ? `Tick each stop as you load it (${left.length - wait.length} of ${left.length}). The Start button shows here once the car is loaded.`
    : "Tick the stop once it is in the car. The Start button shows here."));
  return el("div", { class: "gobar" },
    goLink(target, (on ? "Next stop" : left.length > 1 ? "Start route" : "Start delivery") + " · navigate to " + nameOf(target).split(" ")[0], "p go"),
    el("small", {}, "Opens your maps app and marks this stop on its way."));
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
  const u = ups[o.id], n = picsOf(o, "proof").length;
  if (!u) return el("div", { id: "up-" + o.id, class: "up" }, [n ? `${n} delivery photo${n > 1 ? "s / videos" : " or video"} saved.` : "",
    kept[o.id] ? `${kept[o.id]} photo${kept[o.id] > 1 ? "s" : ""} waiting on this phone for signal.` : ""].filter(Boolean).join(" ") || null);
  return el("div", { id: "up-" + o.id, class: "up" }, `Sending ${Math.min(u.done + 1, u.total)} of ${u.total}. Keep this page open.`, el("div", { class: "bar2" }, el("i", { style: `width:${Math.round(u.pct * 100)}%` })));
}

// ---- At the door (owner, 2026-12-03, from a mockup he approved): the driver opens the stop and sees the photo the
// SHOP took of this arrangement, ticks what goes to this door, takes his photo (camera or library), and the photo
// comes up beside the shop's so he can check it is the right order. Nothing is sent until he presses the one Confirm
// button, so a wrong or blurred photo is simply retaken and never reaches the shop or the customer.
const notTip = i => i && i.name && !/^(tip|gratuity)$/i.test(String(i.name).trim());      // a website tip is a line on the order: money, not an item to carry
const itemsOf = o => { const t = (o.items || []).filter(notTip).map(i => (Number(i.qty) > 1 ? i.qty + " × " : "") + i.name); return t.length ? t : [o.arrangement || "The arrangement"]; };
const picsOf = (o, kind) => (o.pics || []).filter(p => p.kind === kind && p.state !== "archived");
const shopPics = o => picsOf(o, "bloom").filter(p => p.type === "photo");
const PLACES = [["Handed to them", "Recipient"], ["At the door", "At the door"], ["Front desk", "Front desk"], ["Flower room", "Flower room"], ["Neighbor", "Neighbor"], ["Lobby / office", "Lobby"]];
function pic(m, label, cls) {      // one stored photo; a tap shows it full size
  const b = el("button", { class: "shot " + (cls || ""), type: "button", "aria-label": label + ". Open it full size", onclick: () => viewMedia(m) });
  if (m.type === "video") b.append(el("span", { class: "ph" }, "Video saved"));
  else mediaUrl(m.path).then(u => b.prepend(el("img", { src: u, alt: "" }))).catch(() => b.append(el("span", { class: "ph" }, "Photo did not load")));
  return b;
}
function fresh(s, label, cls) {    // a photo or video just taken, still only on this phone
  const b = el("button", { class: "shot " + (cls || ""), type: "button", "aria-label": label + ". Open it full size", onclick: () => {
    const box = el("div", { class: "lightbox", role: "dialog", "aria-modal": "true", "aria-label": "Your photo", onclick: e => e.target === box && box.remove() },
      s.video ? el("video", { src: s.url, controls: true, playsinline: true }) : el("img", { src: s.url, alt: "" }),
      el("div", { class: "bar" }, el("button", { class: "btn", type: "button", onclick: () => box.remove() }, "Close")));
    document.body.append(box);
  } });
  b.append(s.video ? el("video", { src: s.url, muted: true, playsinline: true, preload: "metadata" }) : el("img", { src: s.url, alt: "" }));
  return b;
}
function dropStaged(id) { for (const s of staged[id] || []) URL.revokeObjectURL(s.url); delete staged[id]; }
function stageFiles(o, inputId, replace) {
  const input = document.getElementById(inputId);
  input.onchange = () => {
    const files = [...input.files].slice(0, 6); input.value = "";
    if (!files.length) return;
    if (replace) dropStaged(o.id);      // only once a new one is in hand: cancelling the camera keeps the old photo
    const list = staged[o.id] || (staged[o.id] = []);
    for (const f of files) if (list.length < 6) list.push({ file: f, url: URL.createObjectURL(f), video: (f.type || "").startsWith("video/") });
    delete noPhoto[o.id]; render();
    const c = document.querySelector(".cmp"); if (c) c.scrollIntoView({ block: "center" });      // straight to the two photos side by side
  };
  input.click();
}
async function confirmDelivered(o) {
  const place = leftAt[o.id], list = staged[o.id] || [];
  if (busy || sending || !place) return;
  const hadPhoto = picsOf(o, "proof").length + list.length + (kept[o.id] || 0) > 0;
  const u = ups[o.id] = { done: 0, total: list.length, pct: 0, failed: 0 };
  sending = o.id; render();
  try {
    while (list.length) {
      const s = list[0];
      try { await uploadMedia(o.id, s.file, "proof", "", p => { u.pct = p; paint(o.id); }); }
      catch (e) {
        // no signal: a photo is shrunk and kept on this phone and goes up by itself later (a video is too big to keep)
        if (!noSignal(e) || s.video) { toast(noSignal(e) ? "No signal: a video cannot be kept for later. Retake it as a photo." : "The photo was not saved: " + e.message, true); return; }
        await keepFile(o.id, await shrink(s.file)); offline = true;
      }
      URL.revokeObjectURL(s.url); list.shift(); u.done++; u.pct = 0; paint(o.id);
    }
  } catch (e) { toast("The photo was not saved: " + e.message, true); return; }
  finally { sending = null; delete ups[o.id]; if (!list.length) delete staged[o.id]; render(); }
  const extra = [preLeft[o.id] && "nobody home", !hadPhoto && "no photo possible", "items checked"].filter(Boolean);
  await act(o, "delivered", { note: "Left with: " + place + " (" + extra.join(", ") + ")" });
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
// The stop he is driving to: one big card, so it cannot be missed (the rest stay slim rows).
function bigStop(o, i) {
  const r = o.recipient, here = near(o), name = nameOf(o);
  return el("div", { class: "stop big" + (here ? " here" : "") },
    el("button", { class: "bigtap", type: "button", "aria-label": `Stop ${i + 1}, ${name}. ${here ? "You are here" : "On your way"}. Open`, onclick: () => openStop(o) },
      el("i", {}, (here ? "You're here" : "On your way") + ` · stop ${i + 1} of ${data.mine.length}` + (!here && o.eta ? " · about " + fmtTime(o.eta) : "")),
      el("b", {}, name), el("small", {}, r ? [r.address, r.city].filter(Boolean).join(", ") : [o.city, o.zip].filter(Boolean).join(" ")),
      (o.due_window || o.tone === "quiet") && el("small", {}, [o.due_window, o.tone === "quiet" && "Sympathy"].filter(Boolean).join(" · ")),
      o.chat && o.chat.shop > 0 && el("i", { class: "m" }, "New message from the shop"), o.waiting && el("i", { class: "m" }, "Saved on this phone, waiting for signal")),
    el("div", { class: "row" }, where(o) && el("a", { class: "btn", href: mapsTo(o), target: "_blank", rel: "noopener noreferrer" }, icon("pin", 18), " Maps"),
      el("button", { class: "btn p", type: "button", onclick: () => openStop(o) }, "I'm here")));
}
function stopRow(o, i) {
  const r = o.recipient, done = o.status === "delivered", failed = o.problem === "failed", out = o.status === "out";
  if (out && !failed) return bigStop(o, i);
  const left = todo(), next = left[0] === o, here = near(o);
  const name = nameOf(o);
  const line = done ? "Delivered" : failed ? "Not delivered" : [r ? [r.address, r.city].filter(Boolean).join(", ") : [o.city, o.zip].filter(Boolean).join(" "), o.due_window].filter(Boolean).join(" · ");
  const tag = done || failed ? "" : here ? "You're here · tap to open" : out ? "On your way" + (o.eta ? " · about " + fmtTime(o.eta) : "")
    : (next ? "Next stop" : "") + (o.status !== "ready" ? (next ? " · " : "") + stage(o).toLowerCase() : "");
  return el("div", { class: "stop" + (done ? " done" : failed ? " bad" : here ? " here" : next || out ? " next" : "") },
    el("button", { class: "sm", type: "button", "aria-label": `Stop ${i + 1}, ${name}. ${tag || line}. Open`, onclick: () => openStop(o) },
      el("span", { class: "num" }, done ? icon("check", 15) : failed ? "!" : String(i + 1)),
      el("span", { class: "sw" }, el("b", {}, name), el("small", {}, line), tag && el("i", {}, tag),
        o.again && !done && el("i", { class: "m" }, "Second delivery"), o.chat && o.chat.shop > 0 && el("i", { class: "m" }, "New message from the shop"), o.waiting && el("i", { class: "m" }, "Saved on this phone, waiting for signal"))),
    !done && !failed && !out
      ? el("label", { class: "ld" }, el("input", { type: "checkbox", checked: loadedSet().has(o.id), "aria-label": "Loaded in the car: " + name, onchange: e => setLoaded(o.id, e.target.checked) }), el("small", {}, "Loaded"))
      : el("span", { class: "chev", "aria-hidden": "true" }, "›"));
}
function mine(o) {
  const r = o.recipient, lock = busy || sending != null, B = (label, fn, cls, off) => el("button", { class: "btn " + (cls || ""), type: "button", disabled: lock || !!off, onclick: fn }, label);
  const full = where(o), name = nameOf(o);
  const done = o.status === "delivered", out = o.status === "out", failed = o.problem === "failed";
  const left = todo(), next = left[0] === o, many = left.length > 1;
  const list = itemsOf(o), ticks = checked[o.id] || (checked[o.id] = new Set()), itemsOk = list.every((_, i) => ticks.has(i));
  const shop = shopPics(o), proofs = picsOf(o, "proof"), mineNew = staged[o.id] || [], shots = proofs.length + mineNew.length + (kept[o.id] || 0);
  const atDoor = out && !failed && askProblem !== o.id;
  const check = atDoor && itemsOk && (shots > 0 || !!noPhoto[o.id]);      // his photo beside the shop's, then the one Confirm button
  if (check && !leftAt[o.id] && preLeft[o.id]) leftAt[o.id] = preLeft[o.id];
  const problemLink = () => el("button", { class: "lnk d", type: "button", disabled: lock, onclick: () => { askDone = null; delete preLeft[o.id]; askProblem = o.id; render(); } }, "Problem with this stop");
  const nextUp = left.find(x => x !== o);
  return el("div", { class: "tk det" + (done ? " done" : "") },
    // The photo the SHOP took of this arrangement comes first: it is what he matches the flowers in his hand against.
    !check && !done && (shop.length
      ? el("div", { class: "hero" }, pic(shop[shop.length - 1], "The arrangement, photographed at the shop"), el("span", { class: "cap" }, "Taken at the shop" + (shop.length > 1 ? ` · ${shop.length} photos` : "")),
          shop.length > 1 && el("div", { class: "thumbs" }, shop.slice(0, -1).map(m => pic(m, "Another photo from the shop", "sm"))))
      : el("p", { class: "sub nopic" }, "The shop has not added a photo of this arrangement.")),
    // the person first, in bold, then the address (owner, 2026-12-01)
    el("div", { class: "top" }, el("b", { class: "who" }, name),
      el("span", { class: "pill" + (failed ? " w" : near(o) ? " here" : out ? " now" : "") }, done ? "Delivered" : failed ? "Not delivered" : near(o) ? "You're here" : out ? "On your way" : stage(o))),
    !done && r && full && el("p", { class: "addr" }, full),
    el("p", { class: "sub" }, [ordNo(o.order), o.due_window, o.tone === "quiet" && "Sympathy", o.waiting && "saved on this phone, waiting for signal"].filter(Boolean).join(" · ")),
    done && el("p", { class: "sub" }, list.join(", ")),
    !done && o.eta && left.some(x => x.status === "out") && el("p", { class: "sub" }, (out ? "Arriving about " : "You should reach it about ") + fmtTime(o.eta)),
    !done && o.addr_note && noteFor !== o.id && el("p", { class: "say" }, "Note for this address: " + o.addr_note),
    !done && r && noteFor !== o.id && el("button", { class: "lnk", type: "button", onclick: () => { noteFor = o.id; render(); } }, o.addr_note ? "Change the address note" : "Add a note for this address (gate code, which door)"),
    !done && noteFor === o.id && el("div", { class: "row" }, el("input", { class: "in", id: "an-" + o.id, type: "text", maxlength: 300, value: o.addr_note || "", placeholder: "Gate code, which door, where to park", "aria-label": "Note for this address" }),
      B("Save", () => saveAddrNote(o, document.getElementById("an-" + o.id).value), "p"), B("Back", () => { noteFor = null; render(); })),
    !done && !r && el("p", { class: "sub" }, "For " + (o.for || "the recipient") + ". The address is on the ticket."),
    !done && o.again && el("p", { class: "say" }, el("b", {}, "Second delivery of this order. "), [o.again.why, o.again.note].filter(Boolean).join(": ")),
    !done && o.instructions && el("p", { class: "say" }, o.instructions),
    !done && el("div", { class: "acts4" },
      r && r.phone && el("a", { class: "ab", href: "tel:" + r.phone, "aria-label": "Call the recipient" }, icon("phone", 19), "Call"),
      r && r.phone && el("button", { class: "ab", type: "button", disabled: lock, "aria-label": "Text the recipient", onclick: () => openChat(o, "rcpt") }, icon("chat", 19), "Text them"),
      el("button", { class: "ab" + (o.chat && o.chat.shop > 0 ? " new" : ""), type: "button", disabled: lock, "aria-label": "Message the shop about this delivery", onclick: () => openChat(o, "shop") }, icon("messages", 19),
        o.chat && o.chat.shop > 0 ? `Shop (${o.chat.shop} new)` : "Text shop"),
      r && full && el("a", { class: "ab", href: mapsTo(o), target: "_blank", rel: "noopener noreferrer", "aria-label": "Open this address in the maps app" }, icon("pin", 19), "Maps")),
    chat.id === o.id && chatPanel(o),

    // ---- still at the shop or in the car: what is in the order, the loaded tick, and Start (which opens the maps app)
    !done && !out && el("div", { class: "ask" }, el("b", {}, "In this order"), el("ul", { class: "items" }, list.map(x => el("li", {}, x)))),
    !done && !out && el("label", { class: "tick" }, el("input", { type: "checkbox", checked: loadedSet().has(o.id), onchange: e => setLoaded(o.id, e.target.checked) }), " Loaded in the car"),
    // the customer is told "on its way" at this tap, so on a route only the next stop offers it as the main button
    !done && !out && askLoad !== o.id && el("div", { class: "row" }, goLink(o, many && !next && !failed ? "Start this one now instead" : "Start · navigate here", many && !next ? "" : "p")),
    !done && !out && askLoad === o.id && el("div", { class: "ask" },
      o.status !== "ready" && el("b", {}, "The shop has not marked this order ready yet. Starting tells the customer the flowers are on their way."),
      todo().length > 1 && notLoaded().length ? [el("b", {}, `${notLoaded().length} stop${notLoaded().length === 1 ? " is" : "s are"} not ticked as loaded:`),
        el("span", {}, notLoaded().map(nameOf).join(", "))] : null,
      el("div", { class: "row" }, goLink(o, "Start anyway", "p", true), B("Back", () => { askLoad = null; render(); }))),
    out && !failed && !driverApp() && shareLine(),

    // ---- at the door, 1: tick what goes to this door, then the photo (camera or library)
    atDoor && !check && el("div", { class: "ask" },
      el("b", {}, "What goes to this door"),
      list.map((x, i) => el("label", { class: "tick" }, el("input", { type: "checkbox", checked: ticks.has(i), onchange: e => { if (e.target.checked) ticks.add(i); else ticks.delete(i); render(); } }), " " + x)),
      el("small", { class: "sub" }, itemsOk ? "Now a photo of the flowers where you are leaving them." : "Tick each item as you take it out. The photo comes next."),
      el("div", { class: "row" }, B([icon("camera"), " Camera"], () => stageFiles(o, "cam"), "p", !itemsOk), B("Library", () => stageFiles(o, "lib"), "", !itemsOk)),
      itemsOk && el("button", { class: "lnk", type: "button", onclick: () => { noPhoto[o.id] = true; render(); } }, "No photo possible here"),
      problemLink()),

    // ---- at the door, 2: check his photo against the shop's, say where it was left, one Confirm
    check && el("div", { class: "ask" },
      el("b", {}, shots ? "Does your photo match the shop's?" : "No photo. Check the order, then confirm."),
      el("div", { class: "cmp" },
        el("div", {}, shop.length ? pic(shop[shop.length - 1], "The shop's photo") : el("div", { class: "shot none" }, "No shop photo"), el("span", { class: "cap" }, "At the shop")),
        el("div", {}, mineNew.length ? fresh(mineNew[mineNew.length - 1], "Your photo") : proofs.length ? pic(proofs[proofs.length - 1], "Your photo")
            : el("div", { class: "shot none" }, kept[o.id] ? "Kept on this phone (no signal)" : "No photo"),
          el("span", { class: "cap" }, "Your photo" + (shots > 1 ? ` · ${shots} in all` : "")))),
      proofs.length + mineNew.length > 1 && el("div", { class: "thumbs" }, [...proofs.map(m => pic(m, "A photo you sent earlier", "sm")), ...mineNew.map(s => fresh(s, "A photo you just took", "sm"))].slice(0, -1)),
      el("div", { class: "row" }, mineNew.length ? B([icon("camera"), " Retake"], () => stageFiles(o, "cam", true)) : null,
        B(shots ? "Add another" : [icon("camera"), " Take a photo"], () => stageFiles(o, "cam"), shots ? "" : "p")),
      el("button", { class: "lnk", type: "button", disabled: lock, onclick: () => stageFiles(o, "lib") }, "Add one from the phone's library"),
      el("b", {}, "Where did you leave the flowers?"),
      el("div", { class: "chips" }, PLACES.map(([label_, x]) => el("button", { class: "chip" + (leftAt[o.id] === x ? " on" : ""), type: "button", "aria-pressed": String(leftAt[o.id] === x), disabled: lock,
        onclick: () => { leftAt[o.id] = x; render(); } }, label_))),
      sending === o.id && mineNew.length ? upLine(o) : null,
      B(sending === o.id ? "Sending…" : "Looks right · confirm delivered", () => confirmDelivered(o), "p go", !leftAt[o.id]),
      el("small", { class: "sub" }, !leftAt[o.id] ? "Pick where you left them, then confirm." : nextUp ? "Next: " + nameOf(nextUp) + ". Its button shows right after." : "This is your last stop."),
      problemLink()),

    out && askProblem === o.id && nobody !== o.id && el("div", { class: "row" },
      B("Nobody home", () => { nobody = o.id; render(); }, "d"), ["Wrong address", "Refused", "Other"].map(x => B(x, () => act(o, "problem", { reason: x }), "d")), B("Back", () => { askProblem = null; askDone = o.id; render(); })),
    // Nobody home: try the phone first; if it can be left safely it is still a delivery (photo first, as always);
    // only "bringing it back" tells the customer and the shop that it could not be delivered.
    out && askProblem === o.id && nobody === o.id && el("div", { class: "ask" }, el("b", {}, "Nobody home. What now?"),
      el("div", { class: "row" }, r && r.phone && el("a", { class: "btn p", href: "tel:" + r.phone }, icon("phone"), " Call them first"), el("a", { class: "btn", href: "tel:+14439305040" }, icon("phone"), " Call the shop")),
      el("div", { class: "row" }, [["Leave with a neighbor", "Neighbor"], ["Leave at the door, out of sight", "At the door"], ["Leave at the front desk / office", "Front desk"]]
        .map(([label_, x]) => B(label_, () => { preLeft[o.id] = leftAt[o.id] = x; nobody = askProblem = null; askDone = o.id; render(); }))),
      el("div", { class: "row" }, B("Bringing it back to the shop", () => act(o, "problem", { reason: "Nobody home", note: "Bringing it back to the shop" }), "d"), B("Back", () => { nobody = null; render(); }))),

    // ---- delivered: what was photographed, and room to add more
    done && (shop.length || proofs.length) ? el("div", { class: "thumbs" }, [...shop.slice(-1).map(m => pic(m, "The shop's photo", "sm")), ...proofs.map(m => pic(m, "A delivery photo", "sm"))]) : null,
    done && el("div", { class: "row" }, B([icon("camera"), " Add a photo"], () => addFiles(o, document.getElementById("cam"))), B("From my phone", () => addFiles(o, document.getElementById("lib")))),
    done && upLine(o));
}
function open(o) {
  const name = o.for || o.arrangement || "Order";
  return el("div", { class: "stop" },
    el("span", { class: "sm" }, el("span", { class: "num" }, "+"),
      el("span", { class: "sw" }, el("b", {}, name), el("small", {}, [o.again && "Second delivery", [o.city, o.zip].filter(Boolean).join(" "), o.due_window, stage(o)].filter(Boolean).join(" · ")))),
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
  if (Object.keys(staged).length) return toast("Confirm or retake the photo you just took first: a refresh would lose it.", true);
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
  const bar = cur ? null : goBar();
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
      left.some(x => x.status !== "out") ? el("span", { class: "sub" }, `Loaded ${left.filter(x => x.status !== "out").length - notLoaded().length} of ${left.filter(x => x.status !== "out").length}`) : null),
    routeLink(),
    ...(data.mine.length ? data.mine.map(stopRow) : [el("div", { class: "empty" }, "Nothing assigned to you right now.")]),
    el("h2", {}, "Waiting for a driver today"),
    ...(data.open.length ? data.open.map(open) : [el("div", { class: "empty" }, "No deliveries waiting.")]),
    data.day && (data.day.stops || data.day.miles > 0) ? el("p", { class: "sub day" }, `Today: ${data.day.stops} delivered` + (data.day.miles > 0 ? ` · about ${data.day.miles} miles` : "")) : null,
    bar);
  document.body.classList.toggle("bar", !!bar);      // room under the list for the button, and the notices sit above it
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
  if (!data || busy || sending != null || askProblem != null || askDone != null || askLoad != null || noteFor != null || Object.keys(staged).length) return;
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
