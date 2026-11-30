"use strict";
// The driver's page: my deliveries, navigate, start, share my position, add photos and videos, delivered / problem.
const app = document.getElementById("app");
let data = null, busy = false, askProblem = null;
let askDone = null, askLoad = null, noteFor = null;      // which stop has its "delivered" / "not loaded" / address-note box open
const noPhoto = {};      // order id -> true: the driver said no photo is possible here
const ups = {};          // order id -> { done, total, pct, failed } for uploads still running

async function act(o, action, arg = {}) {
  if (busy) return; busy = true; render();
  try {
    await rpc("driver_action", { p_order: o.id, p_action: action, p_arg: { nonce: nonce(), ...arg } }); askProblem = askDone = askLoad = null; await load();
    const next = action === "delivered" ? todo()[0] : null;      // after a stop: straight on to the next one
    if (next && next.status !== "out") { toast(`Delivered. Next: ${(next.recipient && next.recipient.name) || next.for || next.order}`, false, ["Start it", () => startStop(next)]); window.scrollTo(0, 0); }
    else toast(action === "delivered" && !todo().length ? "Delivered. That was the last stop." : "Saved: " + o.order);
  }
  catch (e) { toast("Not saved: " + e.message, true); }
  finally { busy = false; render(); }
}
// ---- Load-up checklist: tick each stop as it goes in the car. Kept on this phone for today only. Starting a route
// with a stop not ticked asks once, so nothing is left behind at the shop.
const dayKey = () => new Date().toLocaleDateString("en-CA");
function loadedSet() { try { const j = JSON.parse(store.get("loop_loaded") || "{}"); return new Set(j.day === dayKey() ? j.ids : []); } catch (e) { return new Set(); } }
function setLoaded(id, on) { const s = loadedSet(); if (on) s.add(id); else s.delete(id); store.set("loop_loaded", JSON.stringify({ day: dayKey(), ids: [...s] })); render(); }
const notLoaded = () => { const s = loadedSet(); return todo().filter(x => x.status !== "out" && !s.has(x.id)); };
function startStop(o, anyway) {
  if (!anyway && todo().length > 1 && notLoaded().length) { askLoad = o.id; render(); return; }
  act(o, "start");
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
      catch (e) { u.failed++; toast(e.message, true); }
      u.done++; u.pct = 0; paint(o.id);
    }
    if (u.done >= u.total) { toast(u.failed ? `${u.total - u.failed} saved, ${u.failed} failed` : u.total > 1 ? `${u.total} files saved` : "Saved", !!u.failed); delete ups[o.id]; await load(); render(); }
  };
  input.click();
}
function paint(id) { const n = document.getElementById("up-" + id); if (n) n.replaceWith(upLine({ id })); }
function upLine(o) {
  const u = ups[o.id];
  if (!u) return el("div", { id: "up-" + o.id, class: "up" }, o.media ? `${o.media} photo${o.media > 1 ? "s / videos" : " or video"} saved for this delivery.` : null);
  return el("div", { id: "up-" + o.id, class: "up" }, `Sending ${Math.min(u.done + 1, u.total)} of ${u.total}. Keep this page open.`, el("div", { class: "bar2" }, el("i", { style: `width:${Math.round(u.pct * 100)}%` })));
}

// ---- Location sharing: only while one of MY deliveries is on its way, only while this page is open on screen.
// The customer's tracking page shows the position with the time it was last seen; the shop sees the route.
let geoWatch = null, geo = "idle", lastSent = 0, wake = null, shareOff = store.get("loop_driver_share") === "off";
const outNow = () => data ? data.mine.filter(o => o.status === "out" && o.problem !== "failed") : [];
function onPos(p) {
  const was = geo; geo = "on";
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
  return el("div", { class: "row" }, el("a", { class: "btn", href: url, target: "_blank", rel: "noopener noreferrer" }, icon("pin"), ` Whole route in Google Maps (${xs.length} stops)`));
}
function mine(o) {
  const r = o.recipient, B = (label, fn, cls) => el("button", { class: "btn " + (cls || ""), type: "button", disabled: busy, onclick: fn }, label);
  const full = where(o);
  const done = o.status === "delivered", out = o.status === "out", failed = o.problem === "failed";
  const left = todo(), at = left.indexOf(o), next = at === 0, many = left.length > 1;
  const things = (o.items || []).filter(i => i && i.name).map(i => (Number(i.qty) > 1 ? i.qty + " × " : "") + i.name);
  const files = el("div", { class: "row" }, B([icon("camera"), " Photo / video"], () => addFiles(o, document.getElementById("cam"))), B("From my phone", () => addFiles(o, document.getElementById("lib"))));
  return el("div", { class: "tk" + (done ? " done" : "") },
    el("div", { class: "top" }, el("b", {}, o.arrangement || "Order"),
      el("span", { class: "pill" + (failed ? " w" : out ? " now" : "") }, done ? "Delivered" : failed ? "Not delivered" : out ? "On your way" : stage(o))),
    el("p", { class: "sub" }, [many && at >= 0 && (next ? "Next stop" : `Stop ${at + 1} of ${left.length}`), o.order, o.due_window, o.tone === "quiet" && "Sympathy"].filter(Boolean).join(" · ")),
    !done && things.length > 1 && el("p", { class: "sub" }, "Take: " + things.join(", ")),
    !done && !out && many && el("label", { class: "tick" }, el("input", { type: "checkbox", checked: loadedSet().has(o.id), onchange: e => setLoaded(o.id, e.target.checked) }), " Loaded in the car"),
    !done && o.eta && left.some(x => x.status === "out") && el("p", { class: "sub" }, (out ? "Arriving about " : "You should reach it about ") + fmtTime(o.eta)),
    !done && r && el("p", { class: "addr" }, el("b", {}, r.name || o.for || ""), el("br"), full),
    !done && o.addr_note && noteFor !== o.id && el("p", { class: "say" }, "Note for this address: " + o.addr_note),
    !done && r && noteFor !== o.id && el("button", { class: "lnk", type: "button", onclick: () => { noteFor = o.id; render(); } }, o.addr_note ? "Change the address note" : "Add a note for this address (gate code, which door)"),
    !done && noteFor === o.id && el("div", { class: "row" }, el("input", { class: "in", id: "an-" + o.id, type: "text", maxlength: 300, value: o.addr_note || "", placeholder: "Gate code, which door, where to park", "aria-label": "Note for this address" }),
      B("Save", () => saveAddrNote(o, document.getElementById("an-" + o.id).value), "p"), B("Back", () => { noteFor = null; render(); })),
    !done && !r && el("p", { class: "sub" }, "For " + (o.for || "the recipient") + ". The address is on the ticket."),
    !done && o.instructions && el("p", { class: "say" }, o.instructions),
    !done && r && el("div", { class: "row" },
      el("a", { class: "btn", href: "https://www.google.com/maps/dir/?api=1&destination=" + encodeURIComponent(full), target: "_blank", rel: "noopener noreferrer" }, icon("pin"), " Navigate"),
      r.phone && el("a", { class: "btn", href: "tel:" + r.phone }, icon("phone"), " Call")),
    // the customer is told "on its way" at this tap, so on a route only the next stop offers it as the main button
    !done && !out && askLoad !== o.id && el("div", { class: "row" }, B(many && !next && !failed ? "Start this one now instead" : "Start delivery", () => startStop(o), many && !next ? "" : "p")),
    !done && !out && askLoad === o.id && el("div", { class: "ask" }, el("b", {}, `${notLoaded().length} stop${notLoaded().length === 1 ? " is" : "s are"} not ticked as loaded:`),
      el("span", {}, notLoaded().map(x => (x.recipient && x.recipient.name) || x.for || x.order).join(", ")),
      el("div", { class: "row" }, B("Start anyway", () => startStop(o, true), "p"), B("Back", () => { askLoad = null; render(); }))),
    out && !failed && !driverApp() && shareLine(),
    (out || done) && askDone !== o.id && files, (out || done) && upLine(o),
    out && askProblem !== o.id && askDone !== o.id && el("div", { class: "row" }, B("Delivered", () => { askDone = o.id; render(); }, "p"), B("Problem", () => { askProblem = o.id; render(); }, "d")),
    // Delivered = the door photo first, then who has the flowers. Two taps at the door, and there is always proof.
    out && askDone === o.id && el("div", { class: "ask" },
      (o.media > 0 || ups[o.id]) ? el("b", {}, ups[o.id] ? "Sending the photo…" : "Photo saved. Who has the flowers?")
        : noPhoto[o.id] ? el("b", {}, "No photo. Who has the flowers?")
        : [el("b", {}, "First, the photo at the door"), el("div", { class: "row" }, B([icon("camera"), " Take the photo"], () => addFiles(o, document.getElementById("cam")), "p"), B("From my phone", () => addFiles(o, document.getElementById("lib"))),
            B("No photo possible", () => { noPhoto[o.id] = true; render(); }))],
      (o.media > 0 || noPhoto[o.id]) && !ups[o.id] && el("div", { class: "row" },
        ["Recipient", "Front desk", "Family / neighbor", "Left at the door"].map(x => B(x, () => act(o, "delivered", { note: "Left with: " + x + (noPhoto[o.id] && !(o.media > 0) ? " (no photo possible)" : "") }), "p"))),
      el("div", { class: "row" }, B("Back", () => { askDone = null; render(); }))),
    out && askProblem === o.id && el("div", { class: "row" },
      ["Nobody home", "Wrong address", "Refused", "Other"].map(x => B(x, () => act(o, "problem", { reason: x }), "d")), B("Back", () => { askProblem = null; render(); })));
}
function open(o) {
  return el("div", { class: "tk" },
    el("div", { class: "top" }, el("b", {}, o.arrangement || "Order"), el("span", { class: "pill" }, stage(o))),
    el("p", { class: "sub" }, [o.order, o.for && "For " + o.for, [o.city, o.zip].filter(Boolean).join(" "), o.due_window].filter(Boolean).join(" · ")),
    el("div", { class: "row" }, el("button", { class: "btn", type: "button", disabled: busy, onclick: () => act(o, "claim") }, "Take this delivery")));
}

function note(title, text, again, code) {
  app.replaceChildren(el("div", { class: "center" }, el("h1", {}, title), el("p", {}, text), code && codeBox(() => start())));
  clearTimeout(note.t); if (again) note.t = setTimeout(start, 8000);
}
function render() {
  if (!data) return;
  app.replaceChildren(
    el("h1", {}, "Hi " + data.me.name.split(" ")[0]),
    driverApp() && todo().length ? shareLine() : null,      // in the app: shared for the whole route, said once at the top
    el("h2", {}, todo().length > 1 ? `Your route: ${todo().length} stops` : "Your deliveries"),
    todo().length > 1 && notLoaded().length < todo().filter(x => x.status !== "out").length ? el("p", { class: "sub" }, `Loaded ${todo().filter(x => x.status !== "out").length - notLoaded().length} of ${todo().filter(x => x.status !== "out").length}`) : null,
    routeLink(),
    ...(data.mine.length ? data.mine.map(mine) : [el("div", { class: "empty" }, "Nothing assigned to you right now.")]),
    el("h2", {}, "Waiting for a driver today"),
    ...(data.open.length ? data.open.map(open) : [el("div", { class: "empty" }, "No deliveries waiting.")]),
    data.day && (data.day.stops || data.day.miles > 0) ? el("p", { class: "sub day" }, `Today: ${data.day.stops} delivered` + (data.day.miles > 0 ? ` · about ${data.day.miles} miles` : "")) : null);
  syncGeo();
}
async function load() {
  try { data = await rpc("driver_view"); }
  catch (e) {
    if (e.code === "LP403") { data = null; start(); }
    else if (e.code === "42501") { data = null; note("This link cannot open the driver page", "Ask the shop for a driver link."); }
  }
}
// Redraw only when something changed: rebuilding the page under a finger can swallow a tap.
const refresh = async () => { if (data && !busy && askProblem == null && askDone == null && askLoad == null && noteFor == null) { const before = JSON.stringify(data); await load(); if (JSON.stringify(data) !== before) render(); } };
document.addEventListener("visibilitychange", () => { if (document.visibilityState === "visible") refresh(); else syncGeo(); });   // back from the maps app
async function start() {
  if (!readLink(true)) return note("Deliveries", "Type the access code the shop gave you. It works once; after that this phone stays signed in.", false, true);
  const s = await hello();
  if (s === "pending") return note("Waiting for the shop", `This phone (“${deviceLabel()}”) needs the owner's OK once. Ask the shop to approve it; this page opens by itself after that.`, true);
  if (s === "blocked") return note("This phone has been blocked", "Ask the shop if you think this is a mistake.");
  if (s === "gone") return note("This sign-in is no longer active", "Ask the shop for a new access code and type it here.", false, true);
  if (s === "offline") return note("No connection", "Trying again in a few seconds…", true);
  await load(); render();
}
setInterval(refresh, 30000);
start();
