"use strict";
// Frequency-response graph for EQ/filter blocks.
// The curve is computed on the server with the plugin itself (/api/response):
// solid line = this block; dashed = sum of all active EQs/filters.

const G = {
  W: 720, H: 230, padL: 38, padR: 12, padT: 10, padB: 32,
  fmin: 45, fmax: 8000, ymin: -18, ymax: 18,
  drag: null, live: null,
  timer: null, inflight: false, again: false, data: null,
};
const NS = "http://www.w3.org/2000/svg";
const sv = (tag, attrs) => { const e = document.createElementNS(NS, tag); for (const k in attrs) e.setAttribute(k, attrs[k]); return e; };
const gx = f => G.padL + Math.log10(f / G.fmin) / Math.log10(G.fmax / G.fmin) * (G.W - G.padL - G.padR);
const gy = d => G.padT + (G.ymax - Math.max(G.ymin - 6, Math.min(G.ymax + 6, d))) / (G.ymax - G.ymin) * (G.H - G.padT - G.padB);
const fLabel = f => f >= 1000 ? (f / 1000) + "k" : String(f);

function graphShell(b) {
  const box = el("div", "graph");
  const svg = sv("svg", { viewBox: `0 0 ${G.W} ${G.H}`, role: "img", "aria-label": `Frequency response of ${b.name}` });
  svg.classList.add("graph-svg");
  box.append(svg);
  const foot = el("div", "graph-foot");
  const legend = el("div", "legend");
  legend.innerHTML = '<span class="lg lg-block">This block</span><span class="lg lg-total">All EQs/filters</span>';
  const read = el("div", "readout muted", "Drag a number: frequency and gain · wheel: width · double click: 0 dB");
  foot.append(legend, read);
  box.append(foot);
  return box;
}

// voice zones (bands.js) and frequency ticks, shared with the Spectrum card
function drawZones(svg, H) {
  ZONES.forEach((z, i) => {
    const a = Math.max(gx(z.lo), G.padL), w = Math.min(gx(z.hi), G.W - G.padR) - a;
    if (i % 2) svg.append(sv("rect", { class: "g-band", x: a, y: 10, width: w, height: H - 42 }));
    if (G.W < 520 && z.name.length * 6 > w) return;
    const t = sv("text", { class: "g-band-label", x: a + w / 2, y: H - 4, "text-anchor": "middle" }); t.textContent = z.name; svg.append(t);
  });
  for (const f of G.W < 520 ? [100, 300, 1000, 3000] : [50, 100, 200, 300, 500, 1000, 1500, 2000, 3000, 4000, 6000]) {
    svg.append(sv("line", { class: "g-grid", x1: gx(f), x2: gx(f), y1: 10, y2: H - 32 }));
    const l = sv("text", { class: "g-lbl", x: gx(f), y: H - 18, "text-anchor": "middle" }); l.textContent = fLabel(f); svg.append(l);
  }
}

function drawGrid(svg) {
  // draw at the real width (1 unit = 1 px): text always has the same size
  const w = svg.parentElement ? svg.parentElement.clientWidth - 16 : 0;
  G.W = Math.max(300, w || G.W);
  G.H = G.W < 520 ? 190 : 240;
  svg.setAttribute("viewBox", `0 0 ${G.W} ${G.H}`);
  svg.innerHTML = "";
  const defs = sv("defs", {});
  const clip = sv("clipPath", { id: "gclip" });
  clip.append(sv("rect", { x: G.padL, y: G.padT, width: G.W - G.padL - G.padR, height: G.H - G.padT - G.padB }));
  defs.append(clip); svg.append(defs);
  drawZones(svg, G.H);
  for (let d = G.ymax; d >= G.ymin; d -= 6) {
    svg.append(sv("line", { class: d === 0 ? "g-zero" : "g-grid", x1: G.padL, x2: G.W - G.padR, y1: gy(d), y2: gy(d) }));
    const l = sv("text", { class: "g-lbl", x: G.padL - 5, y: gy(d) + 4, "text-anchor": "end" }); l.textContent = (d > 0 ? "+" : "") + d; svg.append(l);
  }
}

function pathOf(freqs, vals) {
  return freqs.map((f, i) => `${i ? "L" : "M"}${gx(f).toFixed(1)},${gy(vals[i]).toFixed(1)}`).join("");
}

function drawCurves(box, data) {
  const svg = box.querySelector("svg");
  if (G.drag && svg.querySelector(".g-curve")) {          // a handle is being dragged: only move the curves
    svg.querySelector(".g-curve").setAttribute("d", pathOf(data.freqs, data.block));
    if (data.total) svg.querySelector(".g-total")?.setAttribute("d", pathOf(data.freqs, data.total));
    return;
  }
  drawGrid(svg);
  const g = sv("g", { "clip-path": "url(#gclip)" });
  g.append(sv("path", { class: "g-live" }));
  if (data.total) g.append(sv("path", { class: "g-total", d: pathOf(data.freqs, data.total) }));
  g.append(sv("path", { class: "g-curve" + (data.bypassed ? " bypassed" : ""), d: pathOf(data.freqs, data.block) }));
  const cursor = sv("line", { class: "g-cursor", x1: 0, x2: 0, y1: G.padT, y2: G.H - G.padB, visibility: "hidden" });
  g.append(cursor); svg.append(g);
  drawLive(svg); drawHandles(svg);
  const lgT = box.querySelector(".lg-total");
  lgT.hidden = !data.total;
  if (data.total) lgT.textContent = `All EQs/filters (${data.parts.length})`;
  lgT.title = data.parts.join(", ");
  box.querySelector(".lg-block").textContent = data.bypassed ? "This block (bypassed)" : "This block";

  const read = box.querySelector(".readout");
  const pick = ev => {
    const r = svg.getBoundingClientRect();
    const x = (ev.clientX - r.left) / r.width * G.W;
    if (x < G.padL || x > G.W - G.padR) { cursor.setAttribute("visibility", "hidden"); return; }
    const f = G.fmin * Math.pow(G.fmax / G.fmin, (x - G.padL) / (G.W - G.padL - G.padR));
    let k = 0, best = Infinity;
    data.freqs.forEach((v, i) => { const d = Math.abs(Math.log(v / f)); if (d < best) { best = d; k = i; } });
    cursor.setAttribute("x1", gx(data.freqs[k])); cursor.setAttribute("x2", gx(data.freqs[k])); cursor.setAttribute("visibility", "visible");
    const fs = data.freqs[k] >= 1000 ? (data.freqs[k] / 1000).toFixed(2) + " kHz" : Math.round(data.freqs[k]) + " Hz";
    const s = v => (v > 0.05 ? "+" : "") + v.toFixed(1) + " dB";
    read.textContent = `${fs}: ${s(data.block[k])}` + (data.total ? ` · total ${s(data.total[k])}` : "");
  };
  svg.onpointermove = pick; svg.onpointerdown = pick;
  svg.onpointerleave = () => cursor.setAttribute("visibility", "hidden");
}

// faint background: spectrum going to the radio (average of the Spectrum card), 48 dB high
function drawLive(svg) {
  const p = svg.querySelector(".g-live"), v = G.live; if (!p) return;
  if (!v) { p.setAttribute("d", ""); return; }
  const top = Math.max(...v) + 3, h = G.H - G.padT - G.padB, y = d => G.padT + Math.min(1, Math.max(0, (top - d) / 48)) * h;
  p.setAttribute("d", `M${gx(SP.fc[0])},${G.padT + h}` + v.map((d, i) => `L${gx(SP.fc[i]).toFixed(1)},${y(d).toFixed(1)}`).join("") + `L${gx(SP.fc[43])},${G.padT + h}Z`);
}
UI.hooks.average.push(a => { G.live = a?.out || null; const s = document.querySelector("#panel .graph svg"); if (s) drawLive(s); });

// One numbered handle per EQ band (or for a single filter): drag = frequency and gain, wheel = width, double click = 0 dB
function handlePos(b, x) {
  const f = bval(b, x, "f"), g = isCut(b, x) ? 0 : db(bval(b, x, "g") || 1e-3);
  return [gx(Math.min(G.fmax, Math.max(G.fmin, f))), gy(Math.min(G.ymax, Math.max(G.ymin, g)))];
}
function placeHandle(h, b) { const [x, y] = handlePos(b, h.band); h.setAttribute("transform", `translate(${x.toFixed(1)},${y.toFixed(1)})`); }
function drawHandles(svg) {
  const b = blockById(UI.selected), info = b && bandsOf(b);
  if (!info || info.kind !== "eq") return;
  activeBands(b, info).forEach((x, i) => {
    if (!bandOn(b, info, x)) return;
    const h = sv("g", { class: "g-h" + (UI.band === x.n ? " sel" : "") }); h.dataset.n = x.n; h.band = x;
    h.append(sv("circle", { r: 18, class: "g-hit" }), sv("circle", { r: 10 }));
    const t = sv("text", { y: 4, "text-anchor": "middle" }); t.textContent = i + 1; h.append(t);
    placeHandle(h, b); svg.append(h);
    h.addEventListener("pointerdown", e => {
      if (e.button) return;
      e.preventDefault(); e.stopPropagation(); selectBand(x.n);
      h.setPointerCapture(e.pointerId); UI.busy = (UI.busy || 0) + 1;
      const r = svg.getBoundingClientRect(), [x0, y0] = handlePos(b, x);
      G.drag = { px: e.clientX, py: e.clientY, x0, y0, kx: G.W / r.width, ky: G.H / r.height, moved: false };
    });
    h.addEventListener("pointermove", e => {
      const d = G.drag; if (!d) return;
      e.stopPropagation();
      const slow = UI.fine || e.shiftKey ? 0.2 : 1;
      const dx = (e.clientX - d.px) * d.kx * slow, dy = (e.clientY - d.py) * d.ky * slow;
      if (!d.moved && Math.hypot(dx, dy) < 3) return;            // a tap only selects the band
      d.moved = true;
      const f = G.fmin * Math.pow(G.fmax / G.fmin, (d.x0 + dx - G.padL) / (G.W - G.padL - G.padR));
      const fr = Math.min(G.fmax, Math.max(G.fmin, f));
      setParam(b, x.c.f.symbol, +fr.toPrecision(3));
      if (!isCut(b, x)) {
        const g = G.ymax - (d.y0 + dy - G.padT) / (G.H - G.padT - G.padB) * (G.ymax - G.ymin);
        setParam(b, x.c.g.symbol, undb(Math.round(Math.min(G.ymax, Math.max(G.ymin, g)) * 10) / 10));
      }
      placeHandle(h, b);
      const c = document.querySelector("#panel .graph .readout");
      if (c) c.textContent = `${i + 1}: ${fmt({ unit: "Hz" }, bval(b, x, "f"))}` + (isCut(b, x) ? "" : ` · ${fmt({ unit: "G" }, bval(b, x, "g"))}`);
    });
    const end = () => {
      if (!G.drag) return;
      const moved = G.drag.moved; G.drag = null; UI.busy = Math.max(0, UI.busy - 1);
      if (moved) renderPanel();                                  // names and order follow the frequency
      if (!UI.busy) flushDeferred();
    };
    h.addEventListener("pointerup", end); h.addEventListener("pointercancel", end);
    h.addEventListener("dblclick", () => { if (!isCut(b, x)) setParam(b, x.c.g.symbol, 1); });
    h.addEventListener("wheel", e => {
      if (isCut(b, x)) return;
      e.preventDefault(); selectBand(x.n);
      const q = bval(b, x, "q") || 0.3;
      setParam(b, x.c.q.symbol, +Math.min(20, Math.max(0.2, q * (e.deltaY < 0 ? 1.1 : 1 / 1.1))).toFixed(2));
    }, { passive: false });
  });
}

async function refreshGraph() {
  const b = blockById(UI.selected);
  const box = document.querySelector("#panel .graph");
  if (!b || !b.graph || !box) return;
  if (G.inflight) { G.again = true; return; }
  G.inflight = true;
  try {
    const data = await api("GET", `/api/response?block=${encodeURIComponent(b.id)}`);
    if (UI.selected === b.id && document.querySelector("#panel .graph") === box) { G.data = { ...data, blockId: b.id }; drawCurves(box, data); }
  } catch (e) {
    box.querySelector(".readout").textContent = "Graph unavailable: " + e.message;
  } finally {
    G.inflight = false;
    if (G.again) { G.again = false; scheduleGraph(0); }
  }
}
function scheduleGraph(ms = 120) { clearTimeout(G.timer); G.timer = setTimeout(refreshGraph, ms); }

UI.hooks.panel.push((b, panel) => {
  if (b.graph) {
    const box = graphShell(b);
    const info = bandsOf(b);
    if (info?.kind !== "eq") box.querySelector(".readout").textContent = "Hover over the graph to read values";
    else if (info.single && isCut(b, info.bands[0])) box.querySelector(".readout").textContent = "Drag the number to move the frequency";
    panel.append(box);
    drawGrid(box.querySelector("svg"));
    if (G.data && G.data.blockId === b.id) drawCurves(box, G.data);
    scheduleGraph(0);
  } else if (b.graph_unsupported) {
    panel.append(el("p", "hint", "No graph for this plugin: it cannot be measured offline (unsupported ports, a host feature it requires, or it crashed or produced invalid output)."));
  }
});
// any change in an EQ/filter changes the total; so does bypass (b null = bypass all)
UI.hooks.param.push((b, sym) => {
  if (!G.drag && b && b.id === UI.selected && /^[fg](_\d+)?$/.test(sym || "")) document.querySelectorAll("#panel .g-h").forEach(h => { if (h.band) placeHandle(h, b); });
  const sel = blockById(UI.selected);
  if (sel && sel.graph && (!b || b.graph)) scheduleGraph();
});
let resizeT = null;
window.addEventListener("resize", () => {
  clearTimeout(resizeT);
  resizeT = setTimeout(() => {
    const box = document.querySelector("#panel .graph");
    if (box && G.data && G.data.blockId === UI.selected) drawCurves(box, G.data);
  }, 150);
});
UI.hooks.chain.push(() => { const sel = blockById(UI.selected); if (sel && sel.graph) scheduleGraph(0); });
