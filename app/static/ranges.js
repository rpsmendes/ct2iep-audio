"use strict";
// Plugins that work on one part of the spectrum (exciter, de-esser, bass
// enhancer, saturator, the detector of a compressor or gate): a map with the
// voice zones, where the block acts, handles to drag its frequencies, and one
// card per range with the controls that belong to it. rangeMap() is also used
// by the multiband plugins (bands.js).

// Recognised by control names ("needs"), first match wins. In an area: "lo" /
// "hi" = edge controls, "loOn" / "hiOn" = the switch of that edge, "at" = a
// single frequency instead of a range, "ctl" = controls in the card, "more" =
// under More, "names" = shorter names, "dip" = notch at this multiple of "lo".
// "after": the main controls of the block come first.
const RANGES = [
  { needs: ["shpm", "shpf", "slpm", "slpf"], after: true, areas: [      // LSP compressor, gate, expander…
    { name: "Detector", note: "What this block listens to when it decides to act. The voice itself is not filtered.",
      lo: "shpf", loOn: "shpm", hi: "slpf", hiOn: "slpm", ctl: ["shpm", "shpf", "slpm", "slpf"],
      names: { shpm: "Ignore the lows", shpf: "Below", slpm: "Ignore the highs", slpf: "Above" } }] },
  { needs: ["f1_freq", "f2_freq", "f2_level", "threshold"], areas: [    // Calf Deesser
    { name: "Sibilants", lo: "f1_freq", gr: true, ctl: ["f1_freq", "threshold", "ratio"], more: ["mode", "laxity", "f1_level"], names: { f1_freq: "Starts at" } },
    { name: "Most sensitive at", at: "f2_freq", ctl: ["f2_freq", "f2_level"], more: ["f2_q", "detection"], names: { f2_freq: "Frequency", f2_level: "Sensitivity", f2_q: "Width (higher = narrower)" } }] },
  { needs: ["freq", "ceil", "ceil_active", "amount"], areas: [          // Calf Exciter
    { name: "Added harmonics", lo: "freq", hi: "ceil", hiOn: "ceil_active", dip: 1.6,
      ctl: ["freq", "amount", "drive", "blend"], more: ["ceil_active", "ceil"], names: { freq: "Starts at" } }] },
  { needs: ["freq", "floor", "floor_active", "amount"], areas: [        // Calf Bass Enhancer
    { name: "Notes that get harmonics", lo: "floor", loOn: "floor_active", hi: "freq",
      ctl: ["freq", "amount", "drive"], more: ["blend", "floor_active", "floor"], names: { freq: "Up to" } }] },
  { needs: ["hp_pre_freq", "lp_pre_freq", "hp_post_freq", "lp_post_freq", "p_freq"], areas: [   // Calf Saturator
    { name: "What is saturated", lo: "hp_pre_freq", hi: "lp_pre_freq", ctl: ["drive", "blend", "mix", "hp_pre_freq", "lp_pre_freq"], names: { hp_pre_freq: "From", lp_pre_freq: "Up to" } },
    { name: "What is kept of it", lo: "hp_post_freq", hi: "lp_post_freq", ctl: ["hp_post_freq", "lp_post_freq"], names: { hp_post_freq: "From", lp_post_freq: "Up to" } },
    { name: "Tone", at: "p_freq", ctl: ["p_freq", "p_level", "p_q"], names: { p_freq: "Frequency", p_level: "Gain", p_q: "Width (higher = narrower)" } }] },
  { needs: ["low_cut", "high_cut"], after: true, areas: [               // Dragonfly reverbs
    { name: "What reverberates", lo: "low_cut", hi: "high_cut", ctl: ["low_cut", "high_cut"], names: { low_cut: "From", high_cut: "Up to" } }] },
];

// { areas, symbols, after } or null. Any other plugin with audio frequencies
// (in Hz, and not already on a response graph) gets one marker and card for each.
function rangesOf(b) {
  const by = Object.fromEntries(b.controls.map(c => [c.symbol, c]));
  let r = RANGES.find(r => r.needs.every(s => by[s]));
  if (!r) {
    const hz = b.graph ? [] : b.controls.filter(c => c.unit === "Hz" && c.max >= 1000 && !c.enum && !c.toggle).slice(0, 8);
    if (!hz.length) return null;
    r = { after: true, areas: hz.map(c => ({ name: c.name, at: c.symbol, ctl: [c.symbol], names: { [c.symbol]: "Frequency" } })) };
  }
  const symbols = new Set(r.areas.flatMap(a => [...a.ctl, ...(a.more || [])]).filter(s => by[s]));
  return { ...r, by, symbols };
}
const edgeOn = (b, sym) => !sym || b.params[sym] >= 0.5;

function renderRanges(b, p, r) {
  const gr = b.meters.find(m => m.kind === "gr");
  const range = a => a.at ? [b.params[a.at], b.params[a.at]]
    : [a.lo && edgeOn(b, a.loOn) ? b.params[a.lo] : 0, a.hi && edgeOn(b, a.hiOn) ? b.params[a.hi] : 0];
  p.append(rangeMap(b, () => r.areas.map((a, i) => {
    const [lo, hi] = range(a);
    return { n: i, num: i + 1, lo, hi, at: !!a.at, loCtl: a.at ? r.by[a.at] : lo ? r.by[a.lo] : null, hiCtl: !a.at && hi ? r.by[a.hi] : null,
      dip: a.dip && lo ? a.dip * lo : 0, meter: a.gr ? gr : null };
  }), r.areas.length > 1));
  const box = el("div", "bands" + (r.areas.length < 3 ? " few" : ""));
  r.areas.forEach((a, i) => {
    const card = rangeCard(i, i + 1, () => {
      const [lo, hi] = range(a);
      return [a.name, a.at ? `${kHz(lo)} · ${zoneOf(lo).name}` : lo || hi ? `${rangeText(lo, hi)} · ${zonesIn(lo, hi)}` : "all frequencies"];
    });
    if (a.gr) cardMeter(card, b, gr);
    if (a.note) card.append(el("p", "muted small band-note", a.note));
    // the frequency of an edge that is switched off has no effect: hide it
    const off = s => (s === a.lo && !edgeOn(b, a.loOn)) || (s === a.hi && !edgeOn(b, a.hiOn));
    const add = (to, s) => { const c = r.by[s]; if (c && !off(s)) to.append(makeControl(b, { ...c, name: a.names?.[s] || c.name })); };
    a.ctl.forEach(s => add(card, s));
    moreControls(card, (a.more || []).filter(s => r.by[s]), add);
    box.append(card);
  });
  p.append(box);
}
// switching an edge on or off changes the map and the card
UI.hooks.param.push((b, sym) => {
  if (!b || b.id !== UI.selected || !sym || bandsOf(b)) return;
  if (rangesOf(b)?.areas.some(a => a.loOn === sym || a.hiOn === sym)) renderPanel();
});

// ---- the map ----
// areas() -> [{ n, num, lo, hi (0 = open end), at, loCtl, hiCtl, dip, meter }], read again on every change.
// lanes: the ranges can overlap, so the handles of each one have their own height
function rangeMap(b, areas, lanes = false) {
  const box = el("div", "graph range-map"), svg = sv("svg", { role: "img", "aria-label": `Frequencies where ${b.name} works` });
  svg.classList.add("graph-svg"); box.append(svg);
  const foot = el("div", "graph-foot"), read = el("div", "readout muted", "Drag a handle to move the frequency");
  foot.append(el("div", "legend muted", "Grey: spectrum to the radio"), read); box.append(foot);
  let place = [], drag = null;

  const draw = () => {
    if (box.clientWidth) G.W = Math.max(300, box.clientWidth - 16);
    G.H = G.W < 520 ? 130 : 150;
    svg.setAttribute("viewBox", `0 0 ${G.W} ${G.H}`); svg.innerHTML = ""; place = [];
    drawZones(svg, G.H);
    svg.append(sv("path", { class: "g-live" })); drawLive(svg);
    const y0 = 10, h = G.H - 42, L = G.padL, R = G.W - G.padR, X = f => Math.min(R, Math.max(L, gx(f)));
    const list = areas(), now = n => areas().find(a => a.n === n);
    for (const a of list) {
      const g = sv("g", { class: "r-area" + (UI.band === a.n ? " sel" : "") }); g.dataset.n = a.n;
      const r = sv("rect", { y: y0, height: h }), m = a.meter && sv("rect", { class: "r-gr", y: y0, height: 0 });
      const t = sv("text", { y: y0 + 14, "text-anchor": "middle" }); t.textContent = a.num;
      g.append(r); if (m) { m.dataset.key = `${b.id}.${a.meter.symbol}`; m.dataset.h = h; g.append(m); } g.append(t); svg.append(g);
      g.addEventListener("pointerdown", () => selectBand(a.n));
      let dip = null, dl = null;
      if (a.dip) { dip = sv("line", { class: "r-dip", y1: y0, y2: y0 + h }); dl = sv("text", { class: "r-dip-label", y: y0 + h - 6, "text-anchor": "end" }); dl.textContent = "dip"; svg.append(dip, dl); }
      place.push(() => {
        const c = now(a.n); if (!c) return;
        const x0 = c.at ? X(c.lo) - 5 : c.lo ? X(c.lo) : L, x1 = c.at ? X(c.lo) + 5 : c.hi ? X(c.hi) : R;
        for (const e of [r, m]) if (e) { e.setAttribute("x", x0); e.setAttribute("width", Math.max(0, x1 - x0)); }
        t.setAttribute("x", c.at ? x0 - 6 : lanes || c.dip ? Math.min(x0 + 14 + (lanes ? 16 * (c.num - 1) : 0), R - 6) : (x0 + x1) / 2);
        if (dip) { const x = gx(c.dip), out = x > R; dip.setAttribute("x1", x); dip.setAttribute("x2", x); dl.setAttribute("x", x - 4); for (const e of [dip, dl]) e.setAttribute("visibility", out ? "hidden" : "visible"); }
      });
    }
    // one handle per edge; two bands that share a crossover share its handle
    const edges = new Map();
    for (const a of list) for (const c of [a.loCtl, a.hiCtl]) if (c && !edges.has(c.symbol)) edges.set(c.symbol, { c, a });
    for (const { c, a } of edges.values()) {
      const e = sv("g", { class: "r-edge" }), lane = lanes ? h / list.length : h, ly = lanes ? y0 + lane * (a.num - 1) : y0, cy = ly + lane / 2, gh = Math.min(26, lane - 4);
      e.append(sv("rect", { class: "r-hit", x: -14, y: ly, width: 28, height: lane }), sv("line", { y1: y0, y2: y0 + h }), sv("rect", { class: "r-grip", x: -6, y: cy - gh / 2, width: 12, height: gh, rx: 5 }));
      svg.append(e);
      place.push(() => e.setAttribute("transform", `translate(${X(b.params[c.symbol]).toFixed(1)},0)`));
      e.addEventListener("pointerdown", ev => {
        if (ev.button) return;
        ev.preventDefault(); e.setPointerCapture(ev.pointerId); UI.busy = (UI.busy || 0) + 1; selectBand(a.n);
        // it cannot cross the edge before or after it
        const others = areas().flatMap(o => o.at || a.at ? [] : o.n === a.n || o.loCtl === c || o.hiCtl === c ? [o.lo, o.hi] : []).filter(Boolean), f = b.params[c.symbol];
        drag = { px: ev.clientX, x0: X(f), k: G.W / svg.getBoundingClientRect().width,
          min: Math.max(c.min, G.fmin, ...others.filter(v => v < f).map(v => v * 1.1)), max: Math.min(c.max, G.fmax, ...others.filter(v => v > f).map(v => v / 1.1)) };
      });
      e.addEventListener("pointermove", ev => {
        if (!drag) return;
        const x = drag.x0 + (ev.clientX - drag.px) * drag.k * (UI.fine || ev.shiftKey ? 0.2 : 1);
        if (!drag.moved && Math.abs(ev.clientX - drag.px) < 3) return;      // a tap only selects
        drag.moved = true;
        const f = G.fmin * Math.pow(G.fmax / G.fmin, (x - L) / (R - L));
        setParam(b, c.symbol, +Math.min(drag.max, Math.max(drag.min, f)).toPrecision(3));
        read.textContent = `${kHz(b.params[c.symbol])} · ${zoneOf(b.params[c.symbol]).name}`;
      });
      const end = () => { if (!drag) return; drag = null; UI.busy = Math.max(0, UI.busy - 1); if (!UI.busy) flushDeferred(); };
      e.addEventListener("pointerup", end); e.addEventListener("pointercancel", end);
    }
    place.forEach(f => f());
  };
  box.redraw = draw; box.replace = () => place.forEach(f => f());
  requestAnimationFrame(draw);                 // once it is in the page and has a width
  return box;
}
UI.hooks.param.push(b => { if (b && b.id === UI.selected) document.querySelector("#panel .range-map")?.replace(); });
UI.hooks.meters.push(values => document.querySelectorAll("#panel .r-gr").forEach(r => {
  const x = values[r.dataset.key]; if (x !== undefined) r.setAttribute("height", Math.min(1, Math.max(0, -x) / 24) * r.dataset.h);
}));
let mapResize = null;
window.addEventListener("resize", () => { clearTimeout(mapResize); mapResize = setTimeout(() => document.querySelector("#panel .range-map")?.redraw(), 160); });
