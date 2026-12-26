"use strict";
// Band view for plugins that work on several bands (parametric EQ, single
// filter, multiband compressor / gate / expander / limiter): one card per band,
// in frequency order, with its main controls together and the rarely used ones
// under "More". Plugins are recognised by their control names, not by their URI.
// Plugins with one frequency range (exciter, de-esser…) are in ranges.js.

// Voice zones: the same names in every card, graph and the Spectrum card.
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

const kHz = f => f >= 1000 ? +(f / 1000).toFixed(2) + " kHz" : Math.round(f) + " Hz";
// 0, or beyond the voice, = open end
const rangeText = (lo, hi) => (lo = lo > 45 ? lo : 0, hi = hi < 8000 ? hi : 0, lo && hi) ? `${kHz(lo)} – ${kHz(hi)}` : lo ? `above ${kHz(lo)}` : hi ? `below ${kHz(hi)}` : "all frequencies";
// names of the zones that are at least half inside lo..hi (0 = open end)
function zonesIn(lo, hi) {
  const z = ZONES.filter(z => {
    const a = Math.max(lo || 1, z.lo), e = Math.min(hi || 1e5, z.hi);
    return e > a && Math.log(e / a) >= 0.5 * Math.log(z.hi / z.lo);
  });
  if (!z.length) return zoneOf(Math.sqrt((lo || 50) * (hi || 8000))).name;
  if (z.length === ZONES.length) return "Whole voice";
  return z.length > 2 ? `${z[0].name} to ${z[z.length - 1].name}` : z.map(x => x.name).join(" + ");
}

// The first kind whose "needs" are all there is used. Bands of an "eq" have a
// frequency; the others share the spectrum between crossover frequencies: "sf"
// is the start of the band (LSP), "freq" its end (Calf). "en" switches a
// crossover on, "on" the processing of the band.
const DYN = { mk: "Level (makeup)", al: "Threshold", cr: "Ratio", at: "Attack", rt: "Release", kn: "Knee", sf: "Starts at" };
const BAND_KINDS = {
  eq: {
    needs: ["ft", "f", "g", "q"], main: ["ft", "f", "g", "q"],
    names: { ft: "Type", f: "Frequency", g: "Gain", q: "Width (higher = narrower)", s: "Slope", fm: "Filter mode", w: "Filter width (shelves)" },
  },
  comp: { needs: ["sf", "al", "cr", "mk"], main: ["mk", "al", "cr", "at", "rt"], en: "cbe", names: DYN },
  expander: { needs: ["sf", "al", "er", "mk"], main: ["al", "er", "mk", "at", "rt"], en: "cbe", names: { ...DYN, er: "Ratio" } },
  gate: { needs: ["sf", "gt", "gr", "at", "rt"], main: ["gt", "gr", "at", "rt"], en: "cbe", names: { ...DYN, gt: "Threshold", gr: "Reduction" } },
  limiter: { needs: ["sf", "th", "at", "rt"], main: ["th", "at", "rt", "bmk"], en: "se", names: { ...DYN, th: "Threshold", bmk: "Level (makeup)" } },
  calfDyn: { needs: ["threshold", "ratio", "attack", "release"], main: ["makeup", "threshold", "ratio", "attack", "release"],
    names: { makeup: "Level (makeup)", threshold: "Threshold", ratio: "Ratio", attack: "Attack", release: "Release", knee: "Knee", freq: "Starts at" } },
  calfEnhancer: { needs: ["base", "drive", "blend"], main: ["base", "drive", "blend"], names: { base: "Stereo base", drive: "Drive", blend: "Blend harmonics", freq: "Starts at" } },
  calfLimiter: { needs: ["weight", "release"], main: ["weight", "release"], names: { weight: "Weight", release: "Release", freq: "Starts at" } },
};

// { kind, k, bands: [{ n, c: { base: control } }], single } or null when the plugin has no bands
function bandsOf(b) {
  const by = new Map(), one = {};
  for (const c of b.controls) {
    one[c.symbol] = c;
    const m = /^(.+?)_?(\d+)$/.exec(c.symbol);      // al_2 (LSP), threshold2 (Calf)
    if (!m) continue;
    if (!by.has(+m[2])) by.set(+m[2], {});
    by.get(+m[2])[m[1]] = c;
  }
  // a single filter is an EQ with one band, without numbers in the names
  if (["ft", "f", "s", "g", "q"].every(s => one[s])) {
    const c = {}; for (const s of ["ft", "fm", "f", "s", "g", "q", "w"]) if (one[s]) c[s] = one[s];
    return { kind: "eq", k: BAND_KINDS.eq, bands: [{ n: 0, c }], single: true };
  }
  for (const [kind, k] of Object.entries(BAND_KINDS)) {
    // the first band of a crossover has no start frequency
    const bands = [...by].filter(([n, c]) => k.needs.every(s => c[s] || (s === "sf" && n <= 1 && !by.get(n - 1)?.[k.needs[1]])))
      .map(([n, c]) => ({ n, c }));
    if (bands.length > 1) return { kind, k, bands };
  }
  return null;
}
const bval = (b, x, base) => b.params[x.c[base]?.symbol];
const typeName = (b, x, v = bval(b, x, "ft")) => x.c.ft.points.find(p => p.value === v)?.label || "";
const typeCode = (x, name) => x.c.ft.points.find(p => p.label === name)?.value ?? 0;
const isHiPass = (b, x) => /^hi-?pass$/i.test(typeName(b, x)), isLoPass = (b, x) => /^lo-?pass$/i.test(typeName(b, x));
const isCut = (b, x) => isHiPass(b, x) || isLoPass(b, x);      // no gain, no width: only a corner frequency
const firstBand = info => Math.min(...info.bands.map(x => x.n));
// crossovers: the control that holds the lower edge of a band (null for the first band)
function edgeCtl(info, x) {
  if (info.kind === "eq" || x.n === firstBand(info)) return null;
  return x.c.sf || info.bands.find(y => y.n === x.n - 1)?.c.freq || null;
}
function bandOn(b, info, x) {
  if (info.kind === "eq") return info.single || !/^off$/i.test(typeName(b, x));
  return !info.k.en || x.n === firstBand(info) || bval(b, x, info.k.en) >= 0.5;
}
const bandFreq = (b, info, x) => info.kind === "eq" ? bval(b, x, "f") : b.params[edgeCtl(info, x)?.symbol] || 0;
// bands in use, lowest first; an EQ band switched off in this session stays in its place
const parked = {};                       // "block|n" -> filter type to go back to
function activeBands(b, info) {
  return info.bands.filter(x => bandOn(b, info, x) || parked[`${b.id}|${x.n}`])
    .sort((x, y) => bandFreq(b, info, x) - bandFreq(b, info, y));
}
// range of a crossover band: [lo, hi], 0 = open end
function bandRange(b, info, x) {
  const list = activeBands(b, info), i = list.findIndex(y => y.n === x.n);
  return [bandFreq(b, info, x), i + 1 < list.length ? bandFreq(b, info, list[i + 1]) : 0];
}

// one parameter from outside its own control (graph handle, on/off, add band)
function setParam(b, sym, v) {
  b.params[sym] = v; sendThrottled(b.id, sym, v); updateControl(sym, v);
  UI.hooks.param.forEach(f => f(b, sym, v));
}
UI.band = null;                          // highlighted band number
function selectBand(n) {
  UI.band = n;
  document.querySelectorAll("#panel .band, #panel .g-h, #panel .r-area").forEach(e => e.classList.toggle("sel", +e.dataset.n === n));
}

function bandTitle(b, info, x) {
  if (info.kind !== "eq") { const [lo, hi] = bandRange(b, info, x); return [zonesIn(lo, hi), rangeText(lo, hi)]; }
  if (isHiPass(b, x)) return ["Low cut", "removes rumble"];
  if (isLoPass(b, x)) return ["High cut", "top of the band"];
  const z = zoneOf(bval(b, x, "f")); return [z.name, z.hint];
}

// Card with a number, a title that follows the values, and buttons. title() -> [name, hint]
function rangeCard(n, num, title, on = true) {
  const card = el("div", "band" + (on ? "" : " off") + (UI.band === n ? " sel" : "")); card.dataset.n = n;
  const head = el("div", "band-head"), ttl = el("div", "band-ttl"), a = el("strong"), h = el("span", "muted small");
  card.retitle = () => { [a.textContent, h.textContent] = title(); }; card.retitle();
  ttl.append(a, h); head.append(el("span", "band-num", String(num)), ttl); card.append(head); card.head = head;
  card.addEventListener("pointerdown", () => selectBand(n));
  return card;
}
function cardButton(card, sign, title, onclick, pressed) {
  const e = el("button", "pw", sign); e.title = title; e.setAttribute("aria-label", title);
  if (pressed !== undefined) e.setAttribute("aria-pressed", String(pressed));
  e.onclick = onclick; card.head.append(e);
}
// gain reduction of one band / range, live
function cardMeter(card, b, mt) {
  if (!mt) return;
  const d = el("div", "band-gr"), f = el("div", "fill"), v = el("span", "val", "—"), bar = el("div", "bar");
  d.title = "Gain reduction in this band"; bar.append(f); d.append(el("span", "muted", "GR"), bar, v); card.append(d);
  d.dataset.key = `${b.id}.${mt.symbol}`;
}
UI.hooks.meters.push(values => document.querySelectorAll("#panel .band-gr").forEach(d => {
  const x = values[d.dataset.key]; if (x === undefined) return;
  const red = Math.min(0, x);
  d.querySelector(".fill").style.width = Math.min(100, -red / 24 * 100) + "%";
  d.querySelector(".val").textContent = (red > -0.05 ? "0.0" : red.toFixed(1)) + " dB";
}));
const bandMeter = (b, x) => b.meters.find(m => m.kind === "gr" && new RegExp(`\\D${x.n}$`).test(m.symbol));
// the rarely used controls of a card, built when opened
function moreControls(card, list, add) {
  if (!list.length) return;
  const d = el("details", "band-more"); d.append(el("summary", null, "More"));
  d.addEventListener("toggle", () => { if (d.open && d.childElementCount === 1) list.forEach(s => add(d, s)); });
  card.append(d);
}

function bandCard(b, info, x, i) {
  const { k, kind, single } = info, on = bandOn(b, info, x), key = `${b.id}|${x.n}`, eq = kind === "eq";
  const card = rangeCard(x.n, i + 1, () => bandTitle(b, info, x), on);
  if (eq && !single) {
    cardButton(card, "⏻", on ? "Switch this band off to compare" : "Switch this band on", () => {
      if (on) parked[key] = bval(b, x, "ft");
      const back = parked[key] || typeCode(x, "Bell"); if (!on) delete parked[key];
      setParam(b, x.c.ft.symbol, on ? typeCode(x, "Off") : back);
    }, on);
    cardButton(card, "✕", "Remove this band", () => { delete parked[key]; if (on) setParam(b, x.c.ft.symbol, typeCode(x, "Off")); else renderPanel(); });
  }
  if (k.en && x.n !== firstBand(info))
    cardButton(card, "✕", "Remove this band: the one below takes over its range", () => setParam(b, x.c[k.en].symbol, 0));
  if (!eq) cardMeter(card, b, bandMeter(b, x));
  const edge = edgeCtl(info, x);
  const main = eq && isCut(b, x) ? ["ft", "f", "s"] : k.main;
  const add = (box, base) => {
    let c = base === "edge" ? edge : x.c[base]; if (!c) return;
    if (eq && base === "q") c = { ...c, min: 0.2, max: 10, log: true };   // the useful part of 0-100
    const name = base === "edge" ? "Starts at" : k.names[base] || c.name.replace(/\s*\d+$/, "").replace(/\s*[<>]?[\d.]+(-[\d.]+)?\s*k?Hz$/, "");
    box.append(makeControl(b, { ...c, name, help: single ? c.help : undefined }));
  };
  if (edge) add(card, "edge");
  main.forEach(s => add(card, s));
  moreControls(card, Object.keys(x.c).filter(s => !main.includes(s) && !["sf", "freq", "hue", k.en].includes(s)), add);
  return card;
}

// Another crossover band: the widest one is cut in two and both halves start
// with its settings, so the sound changes little until one of them is adjusted.
function splitBand(b, info, free) {
  const width = x => { const [lo, hi] = bandRange(b, info, x); return Math.log((hi || 6000) / (lo || 60)); };
  const from = activeBands(b, info).reduce((a, x) => width(x) > width(a) ? x : a);
  const [lo, hi] = bandRange(b, info, from), f = Math.sqrt((lo || 60) * (hi || 6000));
  for (const [base, c] of Object.entries(free.c)) {
    if (["sf", info.k.en, "hue", "bs", "bm"].includes(base) || !from.c[base]) continue;
    setParam(b, c.symbol, b.params[from.c[base].symbol]);
  }
  setParam(b, free.c.sf.symbol, +f.toPrecision(2));
  UI.band = free.n; setParam(b, free.c[info.k.en].symbol, 1);
}

// Renders the band section into the panel; returns the symbols it took care of (null = no bands)
function renderBands(b, p) {
  const info = bandsOf(b); if (!info) return null;
  const list = activeBands(b, info), eq = info.kind === "eq";
  if (!eq) p.append(rangeMap(b, () => {
    const now = activeBands(b, info);
    return now.map((x, i) => {
      const [lo, hi] = bandRange(b, info, x), e = edgeCtl(info, x), up = now[i + 1] && edgeCtl(info, now[i + 1]);
      return { n: x.n, num: i + 1, lo, hi, loCtl: e, hiCtl: up || null, meter: bandMeter(b, x) };
    });
  }));
  const box = el("div", "bands" + (info.single ? " few" : "")); list.forEach((x, i) => box.append(bandCard(b, info, x, i)));
  const free = !info.single && (eq || info.k.en) && info.bands.find(x => !list.includes(x));
  if (free) {
    const a = el("button", "band-add", eq ? "+ Add band" : "+ Split a band");
    if (!eq) a.title = "Cuts the widest band in two; both start with its settings";
    a.onclick = eq ? () => {
      setParam(b, free.c.f.symbol, 1000); setParam(b, free.c.g.symbol, 1); setParam(b, free.c.q.symbol, 1);
      UI.band = free.n; setParam(b, free.c.ft.symbol, typeCode(free, "Bell"));
    } : () => splitBand(b, info, free);
    box.append(a);
  }
  p.append(box);
  return new Set(info.bands.flatMap(x => Object.values(x.c).map(c => c.symbol)));
}
// A change of filter type or of a crossover (here, in the graph or in another
// browser) changes which cards and controls there are; the rest only the titles.
UI.hooks.param.push((b, sym) => {
  if (!b || b.id !== UI.selected) return;
  if (/^((ft|cbe|se)_\d+|ft)$/.test(sym || "")) return renderPanel();
  document.querySelectorAll("#panel .band").forEach(c => c.retitle?.());
});
