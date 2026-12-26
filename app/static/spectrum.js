"use strict";
// Spectrum card: what goes to the radio against the microphone and against how
// it was before the last adjustment, plus the phrase loop. Data: "spectrum"
// messages (~12/s, 44 bands of 1/6 octave, 50 Hz - 8 kHz) from engine/spectrum.c.

const SP = {
  fc: Array.from({ length: 44 }, (_, i) => 50 * Math.pow(160, i / 43)),
  frames: [],                 // { t, out, mic, outDb } newest last
  avg: null,                  // { out, mic } dB, averaged over speech
  ref: null, refMode: "auto", refLabel: "",
  lastChange: 0, top: -10, phrase: { available: false, loop: false, len: 0 }, recPos: -1, live: null, lastMsg: 0,
};
const lin = d => Math.pow(10, d / 10), dbp = p => 10 * Math.log10(p + 1e-12);
const speechGate = 25;        // dB below the loudest frame that still counts as speech
const windowS = () => SP.phrase.loop && SP.phrase.len ? SP.phrase.len + 0.4 : 8;   // one pass of the phrase

function average(frames) {
  if (!frames.length) return null;
  const loud = Math.max(...frames.map(f => f.outDb));
  if (loud < -55) return null;                      // silence
  const use = frames.filter(f => f.outDb > loud - speechGate);
  const mean = k => SP.fc.map((_, i) => dbp(use.reduce((s, f) => s + lin(f[k][i]), 0) / use.length));
  return { out: mean("out"), mic: mean("mic"), secs: use.length * 4096 / 48000 };
}
const zonePow = (v, z) => dbp(SP.fc.reduce((s, f, i) => f >= z.lo && f < z.hi ? s + lin(v[i]) : s, 0));

// ---- drawing (same horizontal scale as the EQ graph) ----
const spx = f => gx(f);
let spSvg = null, spEls = {};
function spY(d, H) { return 10 + (SP.top - Math.max(SP.top - 62, Math.min(SP.top + 2, d))) / 60 * (H - 10 - 32); }
function spFrame() {
  const svg = spSvg; if (!svg) return;
  const w = svg.parentElement.clientWidth - 16; if (w > 0) G.W = Math.max(300, w);
  const H = SP.H = G.W < 520 ? 190 : 220;
  svg.setAttribute("viewBox", `0 0 ${G.W} ${H}`); svg.innerHTML = "";
  drawZones(svg, H);
  for (let d = 0; d <= 60; d += 10) {
    const y = spY(SP.top - d, H);
    svg.append(sv("line", { class: "g-grid", x1: G.padL, x2: G.W - G.padR, y1: y, y2: y }));
    const l = sv("text", { class: "g-lbl", x: G.padL - 5, y: y + 4, "text-anchor": "end" }); l.textContent = SP.top - d; svg.append(l);
  }
  for (const k of ["live", "mic", "ref", "out"]) { spEls[k] = sv("path", { class: "sp-" + k }); svg.append(spEls[k]); }
}
function spPath(v, fill) {
  const pts = v.map((d, i) => `${spx(SP.fc[i]).toFixed(1)},${spY(d, SP.H).toFixed(1)}`);
  const base = (SP.H - 32).toFixed(1);
  return fill ? `M${spx(SP.fc[0]).toFixed(1)},${base}L${pts.join("L")}L${spx(SP.fc[43]).toFixed(1)},${base}Z` : "M" + pts.join("L");
}
function spDraw() {
  if (!spSvg || !spEls.out) return;
  const a = SP.avg, peak = Math.max(...(a ? a.out : SP.live ? SP.live.out : [-20]), ...(SP.ref || [-99]));
  const top = Math.min(0, Math.ceil((peak + 4) / 10) * 10);
  if (top > SP.top || top < SP.top - 10) { SP.top = Math.max(-50, top); spFrame(); }
  spEls.live.setAttribute("d", SP.live ? spPath(SP.live.out, true) : "");
  spEls.out.setAttribute("d", a ? spPath(a.out) : "");
  spEls.ref.setAttribute("d", SP.ref ? spPath(SP.ref) : "");
  // the microphone, moved to the same loudness so that only the shape is compared
  if (a) {
    const voice = { lo: 130, hi: 3500 }, k = zonePow(a.out, voice) - zonePow(a.mic, voice);
    spEls.mic.setAttribute("d", spPath(a.mic.map(d => d + k)));
  } else spEls.mic.setAttribute("d", "");
  ZONES.forEach((z, i) => {
    const e = $("#spZones").children[i]; if (!e) return;
    const d = a && SP.ref ? zonePow(a.out, z) - zonePow(SP.ref, z) : null;
    e.lastChild.textContent = d == null ? "—" : (d >= 0.05 ? "+" : "") + d.toFixed(1);
    e.classList.toggle("up", d != null && d >= 0.5); e.classList.toggle("down", d != null && d <= -0.5);
  });
}

// ---- data ----
UI.hooks.spectrum.push(m => {
  const now = performance.now();
  if (now - SP.lastMsg > 1500) SP.frames = [];
  SP.lastMsg = now; SP.live = m;
  if (m.rec !== SP.recPos) { SP.recPos = m.rec; phraseButtons(); }
  if (!(m.rec >= 0)) SP.frames.push({ t: now, out: m.out, mic: m.mic, outDb: m.out_db });
  const W = windowS() * 1000;
  while (SP.frames.length && SP.frames[0].t < now - W) SP.frames.shift();
  // after an adjustment only what came later counts, as soon as there is 1 s of speech
  const fresh = SP.frames.filter(f => f.t > SP.lastChange + 300);
  const av = average(fresh);
  if (av && (av.secs >= 1 || !SP.avg)) SP.avg = av;
  spDraw();
  UI.hooks.average.forEach(f => f(SP.avg));
});
// automatic reference: how it sounded before the current round of adjustments
UI.hooks.param.push(() => {
  const now = performance.now();
  if (SP.refMode === "auto" && SP.avg && now - SP.lastChange > 6000) { SP.ref = SP.avg.out; refText(); }
  SP.lastChange = now;
});
function presetChanged(v) {
  const k = JSON.stringify([v.preset?.key, v.blocks.map(b => [b.id, b.bypass])]);
  if (SP.chainKey && SP.chainKey !== k) {
    if (SP.refMode === "auto" && SP.avg) { SP.ref = SP.avg.out; refText(); }
    SP.lastChange = performance.now();
  }
  SP.chainKey = k;
}
UI.hooks.chain.push(v => { presetChanged(v); if (v.phrase) setPhrase(v.phrase); });
UI.hooks.phrase.push(setPhrase);

function refText() {
  $("#spRefTxt").textContent = SP.refMode === "pin" ? `pinned at ${SP.refLabel}`
    : SP.ref ? "before your last adjustment" : "set by itself when you adjust something";
  $("#spPin").textContent = SP.refMode === "pin" ? "Automatic reference" : "Pin current as reference";
}
$("#spPin").onclick = () => {
  if (SP.refMode === "pin") { SP.refMode = "auto"; SP.ref = null; }
  else {
    if (!SP.avg) return toast("Speak (or loop a phrase) for a couple of seconds first");
    SP.refMode = "pin"; SP.ref = SP.avg.out; SP.refLabel = new Date().toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
  }
  refText(); spDraw();
};

// ---- phrase loop ----
function setPhrase(p) {
  if (p.loop !== SP.phrase.loop) { SP.frames = []; SP.lastChange = performance.now(); }
  SP.phrase = p; phraseButtons();
}
function phraseButtons() {
  const p = SP.phrase, rec = SP.recPos >= 0;
  $("#phRec").textContent = rec ? `■ Stop (${SP.recPos.toFixed(0)} s)` : p.len ? "● Record again" : "● Record a phrase";
  $("#phRec").classList.toggle("rec", rec); $("#phRec").disabled = !p.available;
  $("#phLoop").disabled = !p.available || !p.len || rec;
  $("#phLoop").textContent = p.loop ? "■ Back to the microphone" : "↻ Loop the phrase";
  $("#phLoop").setAttribute("aria-pressed", String(p.loop));
  $("#phGet").hidden = !p.len;
  $("#loopChip").hidden = !p.loop;
  $("#spOff").hidden = p.available;
}
$("#phRec").onclick = () => send({ type: "phrase", action: SP.recPos >= 0 ? "stop" : "record", seconds: 12 });
$("#phLoop").onclick = () => send({ type: "phrase", action: "loop", on: !SP.phrase.loop });

// ---- only ask for data while the card is on screen ----
let spOpen = (store.get("ct2iep.spectrum") ?? (window.matchMedia("(max-width: 700px)").matches ? "0" : "1")) === "1";
let watching = null;
function watch() {
  const on = spOpen && !document.hidden && !$("#tab-chain").hidden;
  if (on !== watching) { watching = on; send({ type: "watch", on }); }
}
function spToggle(open) {
  spOpen = open; store.set("ct2iep.spectrum", open ? "1" : "0");
  $("#spBody").hidden = !open; $("#spToggle").textContent = open ? "Hide" : "Show"; $("#spToggle").setAttribute("aria-expanded", String(open));
  if (open) { spFrame(); spDraw(); }
  watch();
}
$("#spToggle").onclick = () => spToggle(!spOpen);
document.addEventListener("visibilitychange", watch);
document.querySelectorAll(".tab").forEach(t => t.addEventListener("click", () => setTimeout(watch)));
UI.hooks.open.push(() => { watching = null; watch(); });
let spResize = null;
window.addEventListener("resize", () => { clearTimeout(spResize); spResize = setTimeout(() => { if (spOpen) { spFrame(); spDraw(); } }, 150); });

spSvg = $("#spSvg");
for (const z of ZONES) {
  const e = el("div", "sp-zone"); e.title = `${z.lo}-${z.hi} Hz: ${z.hint}. Change against the reference, in dB`;
  e.append(el("span", null, z.name), el("b", null, "—")); $("#spZones").append(e);
}
spToggle(spOpen); refText(); phraseButtons();
