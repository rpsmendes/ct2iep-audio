"use strict";
// Band view for multi-band plugins (parametric EQ, multiband compressor): one
// card per band, in frequency order, with its main controls together and the
// rarely used ones under "More". Works on any plugin whose controls end in _N.

// Voice zones: the same names in the EQ cards, the EQ graph and the Spectrum card.
const ZONES = [
  { name: "Bass", hint: "depth, body", lo: 50, hi: 140 },
  { name: "Warmth", hint: "too much = mud", lo: 140, hi: 300 },
  { name: "Low mids", hint: "boxy", lo: 300, hi: 700 },
  { name: "Mids", hint: "voice core", lo: 700, hi: 1500 },
  { name: "Clarity", hint: "articulation", lo: 1500, hi: 2300 },
  { name: "Presence", hint: "cuts through", lo: 2300, hi: 3500 },
  { name: "Air", hint: "brightness, s", lo: 3500, hi: 6000 },
];
const zoneOf = f => ZONES.find(z => f < z.hi) || ZONES[ZONES.length - 1];

const FT = { off: 0, bell: 1, hipass: 2, lopass: 4 };
const BAND_KINDS = {
  eq: {
    needs: ["ft", "f", "g", "q"], main: ["ft", "f", "g", "q"],
    names: { ft: "Type", f: "Frequency", g: "Gain", q: "Width (higher = narrower)", s: "Slope", fm: "Filter mode", w: "Filter width (shelves)" },
  },
  comp: {
    needs: ["al", "cr", "mk", "at", "rt"], main: ["mk", "al", "cr", "at", "rt"],
    names: { mk: "Level (makeup)", al: "Threshold", cr: "Ratio", at: "Attack", rt: "Release", kn: "Knee" },
  },
};

// { kind, bands: [{ n, c: { base: control } }] } or null when it is not a multi-band plugin
function bandsOf(b) {
  const by = new Map();
  for (const c of b.controls) {
    const m = /^(.+)_(\d+)$/.exec(c.symbol);
    if (!m) continue;
    if (!by.has(+m[2])) by.set(+m[2], {});
    by.get(+m[2])[m[1]] = c;
  }
  for (const [kind, k] of Object.entries(BAND_KINDS)) {
    const bands = [...by].filter(([, c]) => k.needs.every(s => c[s])).map(([n, c]) => ({ n, c }));
    if (bands.length > 1) return { kind, bands };
  }
  return null;
}
const bandOn = (b, kind, n) => kind === "eq" ? b.params[`ft_${n}`] > 0 : n === 0 || b.params[`cbe_${n}`] >= 0.5;
const bandFreq = (b, kind, n) => kind === "eq" ? b.params[`f_${n}`] : n === 0 ? 0 : b.params[`sf_${n}`];
// bands in use, lowest first; an EQ band switched off in this session stays in its place
const parked = {};                       // "block|n" -> filter type to go back to
function activeBands(b, info) {
  return info.bands.filter(x => bandOn(b, info.kind, x.n) || parked[`${b.id}|${x.n}`])
    .sort((x, y) => bandFreq(b, info.kind, x.n) - bandFreq(b, info.kind, y.n));
}
const isCut = t => t === FT.hipass || t === FT.lopass;      // no gain, no width: only a corner frequency

// one parameter from outside its own control (graph handle, on/off, add band)
function setParam(b, sym, v) {
  b.params[sym] = v; sendThrottled(b.id, sym, v); updateControl(sym, v);
  UI.hooks.param.forEach(f => f(b, sym, v));
}
UI.band = null;                          // highlighted band number
function selectBand(n) {
  UI.band = n;
  document.querySelectorAll("#panel .band").forEach(e => e.classList.toggle("sel", +e.dataset.n === n));
  document.querySelectorAll("#panel .g-h").forEach(e => e.classList.toggle("sel", +e.dataset.n === n));
}

function bandTitle(b, info, x) {
  if (info.kind === "eq") {
    const f = b.params[`f_${x.n}`], t = b.params[`ft_${x.n}`] || parked[`${b.id}|${x.n}`];
    if (t === FT.hipass) return ["Low cut", "removes rumble"];
    if (t === FT.lopass) return ["High cut", "top of the band"];
    const z = zoneOf(f); return [z.name, z.hint];
  }
  const list = activeBands(b, info), i = list.indexOf(x);
  const lo = bandFreq(b, info.kind, x.n), hi = i + 1 < list.length ? bandFreq(b, info.kind, list[i + 1].n) : 0;
  const k = f => f >= 1000 ? +(f / 1000).toFixed(2) + " kHz" : Math.round(f) + " Hz";
  return [!lo ? "Below " + k(hi) : !hi ? "Above " + k(lo) : `${k(lo)} – ${k(hi)}`, ""];
}

function bandCard(b, info, x, i) {
  const k = BAND_KINDS[info.kind], on = bandOn(b, info.kind, x.n), key = `${b.id}|${x.n}`;
  const card = el("div", "band" + (on ? "" : " off") + (UI.band === x.n ? " sel" : "")); card.dataset.n = x.n;
  const head = el("div", "band-head"), [name, hint] = bandTitle(b, info, x);
  const ttl = el("div", "band-ttl"); ttl.append(el("strong", null, name), el("span", "muted small", hint));
  head.append(el("span", "band-num", String(i + 1)), ttl);
  if (info.kind === "eq") {
    const sw = el("button", "pw", "⏻"); sw.title = on ? "Switch this band off to compare" : "Switch this band on";
    sw.setAttribute("aria-label", sw.title); sw.setAttribute("aria-pressed", String(on));
    sw.onclick = () => {
      if (on) parked[key] = b.params[`ft_${x.n}`];
      const back = parked[key] || FT.bell; if (!on) delete parked[key];
      setParam(b, `ft_${x.n}`, on ? 0 : back);
    };
    const rm = el("button", "pw", "✕"); rm.title = "Remove this band"; rm.setAttribute("aria-label", rm.title);
    rm.onclick = () => { delete parked[key]; if (on) setParam(b, `ft_${x.n}`, 0); else renderPanel(); };
    head.append(sw, rm);
  }
  card.append(head);
  const cut = info.kind === "eq" && isCut(b.params[`ft_${x.n}`]);
  const main = cut ? ["ft", "f", "s"] : k.main;
  const add = (box, base) => {
    let c = x.c[base]; if (!c) return;
    if (info.kind === "eq" && base === "q") c = { ...c, min: 0.2, max: 10, log: true };   // the useful part of 0-100
    const name2 = k.names[base] || c.name.replace(/\s*\d+$/, "").replace(/\s*[<>]?[\d.]+(-[\d.]+)?\s*k?Hz$/, "");
    box.append(makeControl(b, { ...c, name: name2, help: undefined }));
  };
  main.forEach(s => add(card, s));
  const rest = Object.keys(x.c).filter(s => !main.includes(s) && !["cbe", "hue"].includes(s));
  if (rest.length) {
    const d = el("details", "band-more"); d.append(el("summary", null, "More"));
    d.addEventListener("toggle", () => { if (d.open && d.childElementCount === 1) rest.forEach(s => add(d, s)); });
    card.append(d);
  }
  card.addEventListener("pointerdown", () => selectBand(x.n));
  return card;
}

// Renders the band section into the panel; returns the symbols it took care of (null = not multi-band)
function renderBands(b, p) {
  const info = bandsOf(b); if (!info) return null;
  const list = activeBands(b, info);
  const box = el("div", "bands"); list.forEach((x, i) => box.append(bandCard(b, info, x, i)));
  if (info.kind === "eq") {
    const free = info.bands.find(x => !list.includes(x));
    if (free) {
      const a = el("button", "band-add", "+ Add band");
      a.onclick = () => {
        setParam(b, `f_${free.n}`, 1000); setParam(b, `g_${free.n}`, 1); setParam(b, `q_${free.n}`, 1);
        UI.band = free.n; setParam(b, `ft_${free.n}`, FT.bell);
      };
      box.append(a);
    }
  }
  p.append(box);
  return new Set(info.bands.flatMap(x => Object.values(x.c).map(c => c.symbol)));
}
// a change of filter type (here, in the graph or in another browser) changes which controls a card has
UI.hooks.param.push((b, sym) => { if (b && b.id === UI.selected && /^(ft|cbe)_\d+$/.test(sym || "")) renderPanel(); });
