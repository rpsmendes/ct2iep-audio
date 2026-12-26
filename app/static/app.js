"use strict";
// UI core: state, WebSocket, chain (blocks, panel, controls), meters,
// presets and tabs. Extra features register themselves in UI.* (see the end).

const UI = {
  chain: null,            // view returned by /api/chain
  selected: null,         // id of the selected block
  fine: false,            // fine adjustment on (useful on touch screens)
  hooks: { panel: [], param: [], chain: [], stripTail: [], panelActions: [], meters: [], levels: [], tone: [], spectrum: [], average: [], phrase: [], open: [] },
  tabs: {},               // name -> { onShow }
};
let ws = null;
const $ = (s, el = document) => el.querySelector(s);
const el = (tag, cls, txt) => { const e = document.createElement(tag); if (cls) e.className = cls; if (txt != null) e.textContent = txt; return e; };
const blockById = id => UI.chain?.blocks.find(b => b.id === id);

function toast(msg, ms = 2500, bad = false) {
  const t = $("#toast"); t.textContent = msg; t.hidden = false; t.classList.toggle("bad", !!bad);
  clearTimeout(t._h); t._h = setTimeout(() => (t.hidden = true), ms);
}
// In-page question box instead of the browser's prompt()/confirm(). Those freeze every page
// of the station (the shell, Radio Remote, wfweb, Zeus share the browser process because they
// share the host name), so the audio stopped while the box was open, even in TX.
// ask(text, { input, ok, danger }) → Promise: the text typed (input given), true, or null/false.
function ask(text, opts = {}) {
  return new Promise(resolve => {
    const d = document.createElement("dialog"); d.className = "ask";
    const f = document.createElement("form"); f.method = "dialog";
    const p = document.createElement("p"); p.textContent = text; f.append(p);
    let inp = null;
    if (opts.input !== undefined) {
      inp = document.createElement("input"); inp.type = "text"; inp.value = opts.input || "";
      inp.autocomplete = "off"; inp.spellcheck = false; f.append(inp);
    }
    const row = document.createElement("div"); row.className = "ask-row";
    const no = document.createElement("button"); no.type = "button"; no.className = "ghost"; no.textContent = "Cancel";
    const yes = document.createElement("button"); yes.type = "submit"; yes.textContent = opts.ok || "OK";
    if (opts.danger) yes.className = "danger";
    row.append(no, yes); f.append(row); d.append(f); document.body.append(d);
    let answer = null;
    no.onclick = () => d.close();
    f.onsubmit = () => { answer = inp ? inp.value.trim() || null : true; };
    d.addEventListener("close", () => { d.remove(); resolve(answer === null && !inp ? false : answer); });
    d.showModal();
    (inp || yes).focus(); if (inp) inp.select();
  });
}
async function api(method, url, body) {
  const r = await fetch(url, { method, headers: body ? { "Content-Type": "application/json" } : {}, body: body ? JSON.stringify(body) : undefined });
  let j = {}; try { j = await r.json(); } catch (_) { /* no body */ }
  if (!r.ok) { const e = new Error(j.error || `HTTP ${r.status}`); e.data = j; throw e; }
  return j;
}

// ---------- control scales ----------
// The slider works on a 0..1 position; the scale converts position <-> value.
const isGain = c => c.unit === "G";
const db = v => 20 * Math.log10(v);
const undb = d => Math.pow(10, d / 20);
const GAIN_FLOOR_DB = -72;
const TIME_UNITS = new Set(["ms", "s", "min"]);

function scaleOf(c) {
  if (isGain(c)) return "db";
  const logish = c.log || c.unit === "Hz" || TIME_UNITS.has(c.unit);
  if (logish && c.min > 0 && c.max > c.min) return "log";
  if (logish && c.min === 0 && c.max > 0) return "plog";     // times that start at 0
  return "lin";
}
function toPos(c, v) {
  switch (scaleOf(c)) {
    case "db": {
      const lo = Math.max(c.min > 0 ? db(c.min) : GAIN_FLOOR_DB, GAIN_FLOOR_DB), hi = db(c.max);
      return v <= 0 ? 0 : (Math.max(db(v), lo) - lo) / (hi - lo);
    }
    case "log": return Math.log(Math.max(v, c.min) / c.min) / Math.log(c.max / c.min);
    case "plog": { const k = c.max / 1000; return Math.log1p(Math.max(v, 0) / k) / Math.log1p(c.max / k); }
    default: return (v - c.min) / (c.max - c.min || 1);
  }
}
function fromPos(c, p) {
  p = Math.min(1, Math.max(0, p));
  let v;
  switch (scaleOf(c)) {
    case "db": {
      const lo = Math.max(c.min > 0 ? db(c.min) : GAIN_FLOOR_DB, GAIN_FLOOR_DB), hi = db(c.max);
      v = (p <= 0 && c.min === 0) ? 0 : undb(lo + p * (hi - lo)); break;
    }
    case "log": v = c.min * Math.pow(c.max / c.min, p); break;
    case "plog": { const k = c.max / 1000; v = k * Math.expm1(p * Math.log1p(c.max / k)); break; }
    default: v = c.min + p * (c.max - c.min);
  }
  if (c.integer) v = Math.round(v);
  return Math.min(c.max, Math.max(c.min, v));
}
// plugin value <-> displayed value (dB for gains)
const toDisp = (c, v) => isGain(c) ? (v <= 0 ? -Infinity : db(v)) : v;
const fromDisp = (c, d) => isGain(c) ? (d === -Infinity ? 0 : undb(d)) : d;

// keyboard/wheel step: gains in dB, everything else in slider position
function nudge(c, v, dir, fine, big) {
  const mult = big ? 10 : 1;
  if (c.enum || c.integer || c.toggle) return Math.min(c.max, Math.max(c.min, Math.round(v) + dir * mult));
  if (isGain(c)) {
    const d = (v <= 0 ? GAIN_FLOOR_DB : db(v)) + dir * (fine ? 0.1 : 0.5) * mult;
    return Math.min(c.max, Math.max(c.min, undb(d)));
  }
  return fromPos(c, toPos(c, v) + dir * (fine ? 0.002 : 0.01) * mult);
}

function fmtNum(v, unit) {
  const a = Math.abs(v);
  const dec = a >= 1000 ? 0 : a >= 100 ? (unit === "Hz" ? 0 : 1) : a >= 10 ? 1 : a >= 1 ? 2 : 3;
  return v.toFixed(dec);
}
function fmt(c, v) {
  if (isGain(c)) { if (v <= 0) return "−∞ dB"; const d = db(v); return (d > 0.05 ? "+" : "") + d.toFixed(1) + " dB"; }
  const u = c.unit || "";
  if (u === "Hz") return v >= 1000 ? (v / 1000).toFixed(v >= 10000 ? 1 : 2) + " kHz" : fmtNum(v, u) + " Hz";
  if (c.integer) return String(Math.round(v)) + (u ? " " + u : "");
  return fmtNum(v, u) + (u ? " " + u : "");
}

// ---------- slider with relative drag ----------
// Clicking does not change the value (safe on TX); dragging moves ~2.5x slower
// than the mouse; Shift/Alt or "Fine" = 10x finer; double click = default.
function makeSlider(c, value, onChange, defaultValue) {
  const root = el("div", "sl"); root.tabIndex = 0; root.setAttribute("role", "slider");
  root.setAttribute("aria-label", c.name);
  const track = el("div", "tr"), fill = el("div", "fi"), thumb = el("div", "th");
  track.append(fill, thumb); root.append(track);
  let cur = value, pos = toPos(c, value), drag = null;
  const paint = () => { const pc = (pos * 100).toFixed(2) + "%"; fill.style.width = pc; thumb.style.left = pc; root.setAttribute("aria-valuetext", fmt(c, cur)); };
  const setValue = (v, emit) => { cur = v; pos = toPos(c, v); paint(); if (emit) onChange(v); };
  paint();

  root.addEventListener("pointerdown", e => {
    if (e.button !== 0) return;
    root.focus(); root.setPointerCapture(e.pointerId);
    drag = { x: e.clientX, pos, fine: null, moved: false };
    root.classList.add("active"); UI.busy = (UI.busy || 0) + 1;
  });
  root.addEventListener("pointermove", e => {
    if (!drag) return;
    const fine = UI.fine || e.shiftKey || e.altKey;
    if (drag.fine !== null && fine !== drag.fine) { drag.x = e.clientX; drag.pos = pos; }  // mode changed mid-drag
    drag.fine = fine;
    const dx = e.clientX - drag.x;
    if (!drag.moved && Math.abs(dx) < 3) return;
    drag.moved = true;
    const span = Math.max(track.clientWidth * 2.5, 320) * (fine ? 10 : 1);
    pos = Math.min(1, Math.max(0, drag.pos + dx / span));
    cur = fromPos(c, pos); paint(); onChange(cur);
  });
  const end = e => {
    if (!drag) return;
    drag = null; root.classList.remove("active");
    try { root.releasePointerCapture(e.pointerId); } catch (_) { /* already released */ }
    UI.busy = Math.max(0, (UI.busy || 1) - 1); if (!UI.busy) flushDeferred();
  };
  root.addEventListener("pointerup", end);
  root.addEventListener("pointercancel", end);
  root.addEventListener("dblclick", () => { if (defaultValue != null) setValue(defaultValue, true); });
  root.addEventListener("keydown", e => {
    const map = { ArrowRight: 1, ArrowUp: 1, ArrowLeft: -1, ArrowDown: -1, PageUp: 1, PageDown: -1 };
    if (e.key === "Home") { setValue(c.min, true); e.preventDefault(); return; }
    if (e.key === "End") { setValue(c.max, true); e.preventDefault(); return; }
    if (!(e.key in map)) return;
    e.preventDefault();
    setValue(nudge(c, cur, map[e.key], UI.fine || e.shiftKey, e.key.startsWith("Page")), true);
  });
  // the wheel only acts on a focused slider (no accidental changes while scrolling)
  root.addEventListener("wheel", e => {
    if (document.activeElement !== root) return;
    e.preventDefault();
    setValue(nudge(c, cur, e.deltaY < 0 ? 1 : -1, UI.fine || e.shiftKey), true);
  }, { passive: false });
  return { el: root, set: v => { if (!drag) setValue(v, false); } };
}

// ---------- websocket ----------
function connectWS() {
  ws = new WebSocket((location.protocol === "https:" ? "wss://" : "ws://") + location.host + "/ws");
  ws.onmessage = ev => handle(JSON.parse(ev.data));
  ws.onclose = () => { setStatus(false, "no connection to the server"); setTimeout(connectWS, 2000); };
  ws.onopen = () => { loadChain(); UI.hooks.open.forEach(f => f()); };
}
function send(obj) { if (ws && ws.readyState === 1) ws.send(JSON.stringify(obj)); }

let deferredChain = null;
function flushDeferred() { if (deferredChain) { const c = deferredChain; deferredChain = null; applyChain(c); } }

function handle(m) {
  switch (m.type) {
    case "status": setStatus(m.online, m.online ? "engine running" : "audio engine stopped"); break;
    case "chain":
      if (UI.busy) deferredChain = m.chain;           // do not break a drag in progress
      else applyChain(m.chain);
      break;
    case "param": {
      const b = blockById(m.block); if (!b) break;
      b.params[m.symbol] = m.value;
      if (UI.selected === m.block) updateControl(m.symbol, m.value);
      UI.hooks.param.forEach(f => f(b, m.symbol, m.value));
      break;
    }
    case "preset": if (UI.chain) { UI.chain.preset = m.preset; syncPreset(); } break;
    case "bypass": { const b = blockById(m.block); if (b) b.bypass = m.value; renderStrip(); if (UI.selected === m.block) renderPanel(); UI.hooks.param.forEach(f => f(b)); break; }
    case "chain_bypass": UI.chain.chain_bypass = m.value; renderStrip(); UI.hooks.param.forEach(f => f(null)); break;
    case "meters": updateMeters(m.values); UI.hooks.meters.forEach(f => f(m.values)); break;
    case "levels": UI.hooks.levels.forEach(f => f(m.levels)); break;
    case "tone": UI.hooks.tone.forEach(f => f(m.tone)); break;
    case "spectrum": UI.hooks.spectrum.forEach(f => f(m.s)); break;
    case "phrase": UI.hooks.phrase.forEach(f => f(m.phrase)); break;
    case "error": toast("Error: " + m.message, 4000, true); break;
  }
}
// engine state: dot + text in the chain card, chip in the header (like the other ct2iep-* apps)
function setStatus(on, text) {
  $("#dot").classList.toggle("on", !!on); $("#statusText").textContent = text;
  const c = $("#engineChip");
  c.textContent = on ? "ENGINE ON" : ws && ws.readyState === 1 ? "ENGINE OFF" : "NO LINK";
  c.className = "chip state " + (on ? "ok" : "bad"); c.title = "Audio engine: " + text;
}
function chainSummary() {
  if (!UI.chain) return;
  const n = UI.chain.blocks.length, on = UI.chain.blocks.filter(b => !b.bypass).length;
  const pr = UI.chain.preset;
  const from = pr ? `${pr.name}${pr.modified ? " (modified)" : ""} · ` : "";
  $("#chainSub").textContent = from + (UI.chain.chain_bypass ? `A/B: all ${n} blocks out of the path` : `${on} of ${n} blocks on`);
  $("#abChip").hidden = !UI.chain.chain_bypass;
}

// ---------- chain ----------
function applyChain(v) {
  UI.chain = v;
  if (!UI.selected || !blockById(UI.selected)) UI.selected = blockById("eq")?.id || v.blocks[0]?.id || null;   // the tone is what is adjusted most
  setStatus(v.online, v.online ? "engine running" : "audio engine stopped");
  renderStrip(); renderPanel();
  UI.hooks.chain.forEach(f => f(v));
  syncPreset();
}
// Shows the preset the chain came from (kept by the server across reloads).
// The selector follows it only when it changes, so browsing the list is not undone.
let shownPreset = null;
function syncPreset() {
  const pr = UI.chain?.preset, key = pr ? pr.key : "";
  chainSummary();
  const sel = $("#presetSel");
  sel.classList.toggle("modified", !!pr?.modified);
  sel.title = pr ? `Current chain: ${pr.name}${pr.modified ? " (modified since it was loaded)" : ""}` : "";
  if (key === shownPreset || ![...sel.options].some(o => o.value === key)) return;
  shownPreset = key; sel.value = key; presetInfo();
}
async function loadChain() {
  applyChain(await api("GET", "/api/chain"));
  loadPresets();
}
function select(id, fromTap) {
  UI.selected = id; renderStrip(); renderPanel();
  // phone: the panel is below the grid, bring it into view
  if (fromTap && window.matchMedia("(max-width: 700px)").matches)
    $("#panel").scrollIntoView({ behavior: "smooth", block: "start" });
}

function renderStrip() {
  const s = $("#strip"); s.innerHTML = "";
  $("#abBtn").classList.toggle("on", !!UI.chain.chain_bypass);
  chainSummary();
  UI.chain.blocks.forEach((b, i) => {
    const off = b.bypass || UI.chain.chain_bypass;
    const d = el("div", "blk" + (b.id === UI.selected ? " sel" : "") + (off ? " off" : "") + (b.error || b.missing ? " bad" : ""));
    d.dataset.id = b.id;
    const n = el("div", "n"); n.append(el("span", "num", String(i + 1)), document.createTextNode(b.name));
    d.append(n, el("div", "r", b.missing ? "plugin not installed" : b.error ? "failed to load" : (b.replaces || b.plugin)));
    const pw = el("button", "pw", "⏻"); pw.title = b.bypass ? "Switch on" : "Bypass"; pw.setAttribute("aria-label", pw.title);
    pw.onclick = e => { e.stopPropagation(); setBypass(b, !b.bypass); };
    d.append(pw);
    d.onclick = () => select(b.id, true);
    s.append(d);
  });
  UI.hooks.stripTail.forEach(f => f(s));
  renderMeters();
}
function setBypass(b, val) {
  b.bypass = val; send({ type: "bypass", block: b.id, value: val });
  renderStrip(); renderMeters(); if (UI.selected === b.id) renderPanel(); UI.hooks.param.forEach(f => f(b));
}

// ---------- block panel ----------
const ctlEls = {};
function renderPanel() {
  const p = $("#panel"); p.innerHTML = ""; for (const k in ctlEls) delete ctlEls[k];
  const b = blockById(UI.selected);
  if (!b) { p.append(el("div", "muted", "The chain is empty.")); return; }
  const head = el("div", "head");
  const h = el("div");
  const sub = [b.plugin, b.replaces ? "replaces: " + b.replaces : "", b.bypass ? "BYPASSED" : ""].filter(Boolean).join(" · ");
  h.append(el("h2", null, b.name), el("div", "muted", sub));
  const actions = el("div", "actions");
  const fineLbl = el("label", "fine"); const fineCb = el("input"); fineCb.type = "checkbox"; fineCb.checked = UI.fine;
  fineCb.onchange = () => { UI.fine = fineCb.checked; };
  fineLbl.append(fineCb, document.createTextNode(" Fine")); fineLbl.title = "Drag and keyboard 10x finer (same as holding Shift)";
  actions.append(fineLbl);
  UI.hooks.panelActions.forEach(f => f(b, actions));
  const reset = el("button", "ghost", "Reset values"); reset.title = "Back to the chain.yaml values (or the plugin defaults)";
  reset.onclick = async () => { if (await ask(`Reset the values of "${b.name}"?`, { ok: "Reset" })) await api("POST", `/api/reset?block=${encodeURIComponent(b.id)}`); };
  actions.append(reset);
  head.append(h, actions); p.append(head);

  if (b.missing || b.error) {
    p.append(el("div", "note warn", b.missing ? "This block's plugin is not installed. Install its package in the Plugins tab or remove the block." : `This block was not loaded: ${b.error}.`));
    if (b.missing) return;
  }
  if (b.info) p.append(el("p", "note block-info", b.info));
  UI.hooks.panel.forEach(f => f(b, p));

  const byS = Object.fromEntries(b.controls.map(c => [c.symbol, c]));
  const bands = renderBands(b, p);             // several bands: one card per band (bands.js)
  const range = bands ? null : rangesOf(b);    // one frequency range: map and card (ranges.js)
  if (range && !range.after) renderRanges(b, p, range);
  const banded = bands || range?.symbols;
  const mainSyms = b.main.filter(s => byS[s] && !banded?.has(s));
  const main = el("div", "grid");
  for (const s of mainSyms) main.append(makeControl(b, byS[s]));
  if (!b.main.length && !banded) main.append(el("div", "muted", "No main parameters defined: see Advanced."));
  if (main.childElementCount) p.append(main);
  if (range?.after) renderRanges(b, p, range);

  const rest = b.controls.filter(c => !mainSyms.includes(c.symbol) && !banded?.has(c.symbol));
  if (rest.length) {
    const det = el("details", "adv"); det.append(el("summary", null, bands ? "General settings" : `Advanced (${rest.length} parameters)`));
    const g = el("div", "grid"); det.append(g);
    det.addEventListener("toggle", () => { if (det.open && !g.childElementCount) for (const c of rest) g.append(makeControl(b, c)); });
    p.append(det);
  }
  p.append(el("p", "hint", "Drag to adjust (clicking does not change the value) · Shift or “Fine” = 10× finer · arrow keys on the focused slider · double click = default value"));
}

function makeControl(b, c) {
  const value = b.params[c.symbol];
  const box = el("div", "ctl");
  const lab = el("label"); const val = el("span", "v", fmt(c, value));
  lab.append(el("span", null, c.name), val); box.append(lab);
  const commit = v => { b.params[c.symbol] = v; val.textContent = fmt(c, v); sendThrottled(b.id, c.symbol, v); UI.hooks.param.forEach(f => f(b, c.symbol, v)); };

  if (c.enum && c.points.length) {
    const sel = el("select"); sel.setAttribute("aria-label", c.name);
    for (const pt of c.points) { const o = el("option", null, pt.label); o.value = pt.value; sel.append(o); }
    sel.value = String(value); sel.onchange = () => commit(parseFloat(sel.value));
    box.append(sel); val.textContent = "";
    ctlEls[c.symbol] = { set: v => { sel.value = String(v); } };
  } else if (c.toggle) {
    const cb = el("input"); cb.type = "checkbox"; cb.checked = value >= 0.5; cb.className = "sw"; cb.setAttribute("aria-label", c.name);
    const txt = v => (v >= 0.5 ? "on" : "off");
    val.textContent = txt(value);
    cb.onchange = () => { commit(cb.checked ? c.max : c.min); val.textContent = txt(cb.checked ? 1 : 0); };
    box.append(cb);
    ctlEls[c.symbol] = { set: v => { cb.checked = v >= 0.5; val.textContent = txt(v); } };
  } else {
    const row = el("div", "row");
    const n = el("input"); n.type = "number"; n.step = "any"; n.setAttribute("aria-label", c.name + " (value)");
    const setN = v => { const d = toDisp(c, v); n.value = isFinite(d) ? +d.toFixed(isGain(c) ? 1 : 3) : ""; };
    const sl = makeSlider(c, value, v => { setN(v); commit(v); }, b.defaults[c.symbol]);
    setN(value);
    n.onchange = () => {
      let v = fromDisp(c, parseFloat(n.value)); if (!isFinite(v)) return;
      v = Math.min(c.max, Math.max(c.min, v)); sl.set(v); setN(v); commit(v);
    };
    n.onkeydown = e => {
      if (e.key !== "ArrowUp" && e.key !== "ArrowDown") return;
      e.preventDefault();
      const v = nudge(c, b.params[c.symbol], e.key === "ArrowUp" ? 1 : -1, UI.fine || e.shiftKey);
      sl.set(v); setN(v); commit(v);
    };
    row.append(sl.el, n); box.append(row);
    ctlEls[c.symbol] = { set: v => { sl.set(v); setN(v); val.textContent = fmt(c, v); } };
  }
  if (c.help) box.append(el("p", "ctl-help", c.help));
  return box;
}
function updateControl(sym, v) { ctlEls[sym]?.set(v); }

const pending = {}; let flushT = null;
function sendThrottled(block, symbol, value) {
  pending[block + "|" + symbol] = { type: "param", block, symbol, value };
  if (!flushT) flushT = setTimeout(() => { for (const k in pending) { send(pending[k]); delete pending[k]; } flushT = null; }, 40);
}

// ---------- meters ----------
const meterEls = {};
// each block's meters live inside its tile in the grid
function renderMeters() {
  for (const k in meterEls) delete meterEls[k];
  for (const b of UI.chain.blocks) {
    const tile = document.querySelector(`#strip .blk[data-id="${CSS.escape(b.id)}"]`);
    if (!tile || !b.meters.length) continue;
    tile.querySelector(".bms")?.remove();
    const box = el("div", "bms");
    const off = b.bypass || UI.chain.chain_bypass;     // unloaded: no readings
    for (const mt of b.meters) {
      const d = el("div", "meter" + (mt.kind === "gr" ? " gr" : "") + (off ? " off" : ""));
      d.title = mt.kind === "gr" ? `${mt.label}: gain reduction` : `${mt.label}: level`;
      const top = el("div", "top"); const v = el("span", "val", "—");
      const manyGr = b.meters.filter(m => m.kind === "gr").length > 1;   // e.g. multiband: one per band
      top.append(el("span", null, mt.kind === "gr" ? (manyGr ? `GR ${mt.label}` : "GR") : mt.label), v);
      const bar = el("div", "bar"); const f = el("div", "fill"); bar.append(f); d.append(top, bar); box.append(d);
      meterEls[`${b.id}.${mt.symbol}`] = { mt, v, f };
    }
    tile.append(box);
  }
}
function updateMeters(values) {
  for (const k in values) {
    const e = meterEls[k]; if (!e) continue;
    const x = values[k];
    if (e.mt.kind === "gr") {
      const red = Math.min(0, x);
      e.f.style.width = Math.min(100, -red / 24 * 100) + "%";
      e.v.textContent = red > -0.05 ? "0.0 dB" : red.toFixed(1) + " dB";
    } else {
      const pct = Math.max(0, Math.min(100, (x + 60) / 60 * 100));
      e.f.style.width = pct + "%"; e.f.style.setProperty("--w", (100 / Math.max(pct, 1) * 100) + "%");
      e.v.textContent = x <= -119 ? "−∞" : x.toFixed(1) + " dB";
    }
  }
}

// ---------- presets ----------
// Option values: "b:<slug>" = built-in (config/presets.yaml, read-only),
// "u:<name>" = saved by the user (data/presets).
const PRESETS = { builtin: [] };
async function loadPresets() {
  const r = await api("GET", "/api/presets");
  PRESETS.builtin = r.builtin || [];
  const sel = $("#presetSel"); const cur = sel.value; sel.innerHTML = '<option value="">— preset —</option>';
  const group = (label, items) => {
    if (!items.length) return;
    const g = el("optgroup"); g.label = label;
    for (const [v, t] of items) { const o = el("option", null, t); o.value = v; g.append(o); }
    sel.append(g);
  };
  // built-in presets in their groups (config/presets.yaml "group"), in file order
  const groups = [...new Set(PRESETS.builtin.map(p => p.group || "Built-in"))];
  for (const g of groups)
    group(g, PRESETS.builtin.filter(p => (p.group || "Built-in") === g).map(p => ["b:" + p.slug, p.mode ? `${p.name} · ${p.mode}` : p.name]));
  group("Saved", r.presets.map(n => ["u:" + n, n]));
  if ([...sel.options].some(o => o.value === cur)) sel.value = cur;
  presetInfo();
  syncPreset();
}
function presetInfo() {
  const v = $("#presetSel").value, box = $("#presetInfo");
  const b = v.startsWith("b:") ? PRESETS.builtin.find(p => "b:" + p.slug === v) : null;
  $("#presetDel").disabled = !v.startsWith("u:");
  $("#presetDel").title = b ? "Built-in presets cannot be deleted" : "";
  box.hidden = !b; box.innerHTML = "";
  if (!b) return;
  box.append(el("strong", null, b.name + (b.mode ? ` (${b.mode}). ` : ". ")), document.createTextNode(b.description + " "));
  if (b.radio) { const r = el("div", "small"); r.append(el("strong", null, "On the radio: "), document.createTextNode(b.radio)); box.append(r); }
}
$("#presetSel").onchange = presetInfo;
$("#presetLoad").onclick = async () => {
  const v = $("#presetSel").value; if (!v) return;
  const name = v.slice(2), builtin = v.startsWith("b:");
  const url = builtin ? `/api/presets/builtin/${encodeURIComponent(name)}/load` : `/api/presets/${encodeURIComponent(name)}/load`;
  const label = builtin ? PRESETS.builtin.find(p => p.slug === name)?.name : name;
  try { await api("POST", url); toast(`Preset "${label}" loaded`); }
  catch (e) { toast(e.message, 4000, true); }
};
$("#presetSave").onclick = async () => {
  const v = $("#presetSel").value;
  const suggest = v.startsWith("u:") ? v.slice(2) : v.startsWith("b:") ? (PRESETS.builtin.find(p => "b:" + p.slug === v)?.name || "") + " mine" : "";
  const n = await ask("Preset name (e.g. SSB DX, SSB ragchew):", { input: suggest, ok: "Save" }); if (!n) return;
  try { await api("POST", "/api/presets", { name: n }); await loadPresets(); toast(`Saved "${n}" (order, blocks and values)`); }
  catch (e) { toast(e.message, 4000, true); }
};
$("#presetDel").onclick = async () => {
  const v = $("#presetSel").value; if (!v.startsWith("u:")) return;
  const n = v.slice(2); if (!(await ask(`Delete preset "${n}"?`, { ok: "Delete", danger: true }))) return;
  await api("DELETE", `/api/presets/${encodeURIComponent(n)}`); loadPresets();
};
$("#abBtn").onclick = () => {
  UI.chain.chain_bypass = !UI.chain.chain_bypass; send({ type: "chain_bypass", value: UI.chain.chain_bypass });
  renderStrip(); renderMeters(); UI.hooks.param.forEach(f => f(null));
  if (!UI.chain.chain_bypass) toast("Loading the plugins again…", 1500);
};
$("#factoryReset")?.addEventListener("click", async () => {
  if (!(await ask("Restore the factory chain (config/chain.yaml)? The current order, blocks and values will be lost (save a preset first if you want to keep them).", { ok: "Restore", danger: true }))) return;
  try { await api("POST", "/api/reset"); toast("Factory chain restored"); } catch (e) { toast(e.message, 4000, true); }
});

// ---------- tabs ----------
document.querySelectorAll(".tab").forEach(t => t.onclick = () => {
  document.querySelectorAll(".tab").forEach(x => x.classList.toggle("active", x === t));
  document.querySelectorAll("main > section").forEach(s => { s.hidden = s.id !== "tab-" + t.dataset.tab; });
  UI.tabs[t.dataset.tab]?.onShow?.();
});

// the extra modules (chain-edit.js, graph.js, plugins.js, card.js) load after this one and register in UI.hooks
window.addEventListener("load", connectWS);
