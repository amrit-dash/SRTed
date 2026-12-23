/**
 * The word document behind every file.
 *
 * One shared list of words (text + start/end time) is the source of truth. A "version" (Sentences, 3 words, ...)
 * is only a list of caption breaks over those words. So any text or timing edit, made in any version, shows up in
 * every version and every download; only where captions break is per version.
 *
 * A caption runs from its first spoken word's start to its last spoken word's end + pad (linger, default 0.3 s),
 * never into the next caption.
 */
import { parseSrt } from "./srt";

export type Word = { id: number; t: string; s: number; e: number; pad?: number };
export type Version = { id: string; name: string; n?: number; breaks: number[] };
export type Doc = { v: 1; approx?: boolean; pause?: number; nextId: number; words: Word[]; versions: Version[] };
export type Caption = { id: number; start: number; end: number; text: string; words: Word[]; i0: number; i1: number };

export const LINGER = 0.3;
export const GAP = 0.04; // space kept between captions
export const MIN = 0.2; // shortest caption
const MAX_CHARS = 84; // two lines of 42

const r3 = (x: number) => Math.round(x * 1000) / 1000;
const spoken = (ws: Word[]) => ws.filter((w) => w.t.trim());
export const version = (d: Doc, vid: string) => d.versions.find((v) => v.id === vid) ?? d.versions[0];

// ---------------------------------------------------------------------------------------------- reading

export function captions(d: Doc, vid: string): Caption[] {
  const br = new Set(version(d, vid).breaks);
  const groups: [number, number][] = [];
  d.words.forEach((w, i) => { if (i === 0 || br.has(w.id)) groups.push([i, i + 1]); else groups[groups.length - 1][1] = i + 1; });
  const caps: Caption[] = groups.map(([i0, i1]) => {
    const all = d.words.slice(i0, i1), sp = spoken(all), last = sp[sp.length - 1] ?? all[all.length - 1];
    const start = (sp[0] ?? all[0]).s;
    return { id: all[0].id, start, end: last.e + (last.pad ?? LINGER), text: sp.map((w) => w.t).join(" "), words: sp, i0, i1 };
  });
  for (let k = 0; k < caps.length; k++) {
    const nx = caps[k + 1];
    if (nx) caps[k].end = Math.min(caps[k].end, nx.start - GAP);
    caps[k].end = Math.max(caps[k].end, caps[k].start + MIN);
  }
  return caps;
}

// ---------------------------------------------------------------------------------------------- building

/** Starting point for files without a word document: words spread evenly over each caption (marked approximate). */
export function docFromSrt(srt: string, pause = 0.6): Doc {
  const words: Word[] = [], breaks: number[] = [];
  let id = 1;
  for (const c of parseSrt(srt)) {
    const tw = c.text.split(/\s+/).filter(Boolean);
    if (!tw.length) continue;
    const span = Math.max(0.1, c.end - LINGER - c.start);
    breaks.push(id);
    tw.forEach((t, i) => {
      const w: Word = { id: id++, t, s: r3(c.start + (span * i) / tw.length), e: r3(c.start + (span * (i + 1)) / tw.length) };
      if (i === tw.length - 1 && Math.abs(c.end - w.e - LINGER) > 0.005) w.pad = r3(Math.max(0, c.end - w.e));
      words.push(w);
    });
  }
  return { v: 1, approx: true, pause, nextId: id, words, versions: [{ id: "sentences", name: "Sentences", breaks }] };
}

/** Breaks for "up to n words" captions: never across a sentence caption, a sentence end or a pause; chunks balanced
 *  so there are no stray single words (7 words at n = 3 gives 3 + 2 + 2); at most two lines of text. */
export function breaksByWords(d: Doc, n: number): number[] {
  const pause = d.pause || 0.6, out: number[] = [];
  for (const c of captions(d, "sentences")) {
    const all = d.words.slice(c.i0, c.i1);
    const runs: Word[][] = [[]];
    all.forEach((w, i) => {
      const prev = spoken(all.slice(0, i)).pop();
      if (prev && w.t.trim() && (w.s - prev.e >= pause || /[.?!]$/.test(prev.t)) && spoken(runs[runs.length - 1]).length) runs.push([]);
      runs[runs.length - 1].push(w);
    });
    for (const run of runs) {
      const sp = spoken(run);
      if (!sp.length) { out.push(run[0].id); continue; }
      let k = Math.ceil(sp.length / n), sizes: number[] = [];
      for (;;) {
        const base = Math.floor(sp.length / k), extra = sp.length % k;
        sizes = Array.from({ length: k }, (_, i) => base + (i < extra ? 1 : 0));
        let at = 0, ok = true;
        for (const z of sizes) { if (sp.slice(at, at + z).map((w) => w.t).join(" ").length > MAX_CHARS && z > 1) ok = false; at += z; }
        if (ok || k >= sp.length) break;
        k++;
      }
      let at = 0;
      for (const z of sizes) { out.push(at === 0 ? run[0].id : sp[at].id); at += z; }
    }
  }
  return out;
}

export function addVersion(d: Doc, n: number): { doc: Doc; vid: string } {
  const vid = `w${n}`;
  const doc = clone(d);
  const name = `${n} word${n > 1 ? "s" : ""}`;
  const v: Version = { id: vid, name, n, breaks: breaksByWords(doc, n) };
  const i = doc.versions.findIndex((x) => x.id === vid);
  if (i >= 0) doc.versions[i] = v; else doc.versions.push(v);
  return { doc, vid };
}

export function resplit(d: Doc, vid: string): Doc {
  const doc = clone(d), v = version(doc, vid);
  if (v.n) v.breaks = breaksByWords(doc, v.n);
  return doc;
}

export function removeVersion(d: Doc, vid: string): Doc {
  const doc = clone(d);
  if (vid !== "sentences") doc.versions = doc.versions.filter((v) => v.id !== vid);
  return doc;
}

// ---------------------------------------------------------------------------------------------- editing
// Every edit returns a new doc (the old one stays intact for undo).

const clone = (d: Doc): Doc => ({ ...d, words: d.words.map((w) => ({ ...w })), versions: d.versions.map((v) => ({ ...v, breaks: [...v.breaks] })) });

/** Replace words [i0, i1) with nw, moving every version's breaks so captions keep their shape. */
function replaceSlice(d: Doc, i0: number, i1: number, nw: Word[]) {
  const old = d.words.slice(i0, i1), after = d.words[i1];
  for (const v of d.versions) {
    const br = new Set(v.breaks);
    old.forEach((w, j) => {
      if (!br.has(w.id) || nw.some((x) => x.id === w.id)) return; // break word survived the edit: keep it
      br.delete(w.id);
      if (nw.length) br.add(nw[j === 0 ? 0 : Math.min(nw.length - 1, Math.round((j * nw.length) / old.length))].id);
      else if (after) br.add(after.id); // the caption's words are gone: the next word starts the next caption
    });
    v.breaks = [...br];
  }
  d.words.splice(i0, i1 - i0, ...nw);
  const order = new Map(d.words.map((w, i) => [w.id, i]));
  for (const v of d.versions) v.breaks = v.breaks.filter((id) => order.has(id)).sort((a, b) => order.get(a)! - order.get(b)!);
}

const norm = (t: string) => t.toLowerCase().replace(/[^\p{L}\p{N}]/gu, "");

/** Retype a caption. Unchanged words keep their timing; changed words take over the time of the words they replace;
 *  new words share the gap they're typed into. Returns the caption's (possibly new) id. */
export function setText(d: Doc, vid: string, capId: number, text: string): { doc: Doc; id: number } {
  const doc = clone(d);
  const cap = captions(doc, vid).find((c) => c.id === capId);
  if (!cap) return { doc: d, id: capId };
  const old = doc.words.slice(cap.i0, cap.i1);
  const nt = text.split(/\s+/).filter(Boolean);
  // longest common subsequence on normalised words
  const a = old.map((w) => norm(w.t)), b = nt.map(norm);
  const L = Array.from({ length: a.length + 1 }, () => new Array(b.length + 1).fill(0));
  for (let i = a.length - 1; i >= 0; i--)
    for (let j = b.length - 1; j >= 0; j--)
      L[i][j] = a[i] && a[i] === b[j] ? L[i + 1][j + 1] + 1 : Math.max(L[i + 1][j], L[i][j + 1]);
  const out: Word[] = [];
  let i = 0, j = 0, ro: Word[] = [], rn: string[] = [];
  const prevWord = () => out[out.length - 1] ?? doc.words[cap.i0 - 1];
  const flush = (next?: Word) => {
    if (rn.length) {
      let s0: number, s1: number;
      if (ro.length) { s0 = ro[0].s; s1 = Math.max(ro[ro.length - 1].e, s0 + 0.08 * rn.length); }
      else {
        const p = prevWord(), q = next ?? doc.words[cap.i1];
        s0 = p ? p.e : cap.start; s1 = q ? q.s : s0 + 0.3 * rn.length;
        if (s1 - s0 < 0.08 * rn.length) { // no room: share the previous word's time
          if (p && out.includes(p)) { const mid = r3((p.s + p.e) / 2); s0 = mid; s1 = p.e; p.e = mid; }
          else { s1 = s0 + 0.08 * rn.length; }
        }
      }
      const total = rn.reduce((x, t) => x + t.length + 1, 0);
      let t0 = s0;
      rn.forEach((t, k) => {
        const dur = ((s1 - s0) * (t.length + 1)) / total;
        const w: Word = { id: ro[k]?.id ?? doc.nextId++, t, s: r3(t0), e: r3(t0 + dur) };
        if (k === rn.length - 1 && ro.length && ro[ro.length - 1].pad != null) w.pad = ro[ro.length - 1].pad;
        out.push(w);
        t0 += dur;
      });
    }
    ro = []; rn = [];
  };
  while (i < a.length || j < b.length) {
    if (i < a.length && j < b.length && a[i] && a[i] === b[j]) { flush(old[i]); out.push({ ...old[i], t: nt[j] }); i++; j++; }
    else if (j < b.length && (i >= a.length || L[i][j + 1] >= L[i + 1][j])) rn.push(nt[j++]);
    else ro.push(old[i++]);
  }
  flush();
  if (!out.length) out.push({ ...old[0], t: "" }); // keep an empty line rather than losing its place
  replaceSlice(doc, cap.i0, cap.i1, out);
  return { doc, id: out[0].id };
}

/** Move a caption's start and/or end. Start moves its first word; end moves its last word (or its linger). */
export function setTimes(d: Doc, vid: string, capId: number, s: number, e: number): Doc {
  const doc = clone(d), caps = captions(doc, vid), k = caps.findIndex((c) => c.id === capId);
  if (k < 0) return d;
  const prev = caps[k - 1], next = caps[k + 1];
  const lo = prev ? prev.end + GAP : 0, hi = next ? next.start - GAP : Infinity;
  s = Math.max(lo, Math.min(s, hi - MIN)); e = Math.min(hi, Math.max(e, s + MIN));
  const all = doc.words.slice(caps[k].i0, caps[k].i1), ws = spoken(all).length ? spoken(all) : all;
  const first = ws[0], last = ws[ws.length - 1];
  first.s = r3(s);
  for (let i = 0; i < ws.length; i++) { // keep words in order after the start moved
    if (i && ws[i].s < ws[i - 1].e) ws[i].s = ws[i - 1].e;
    if (ws[i].e < ws[i].s + 0.02) ws[i].e = r3(ws[i].s + 0.02);
  }
  if (e >= last.e) last.pad = r3(e - last.e);
  else { last.e = r3(Math.max(last.s + 0.02, e)); last.pad = 0; }
  for (let i = ws.length - 2; i >= 0; i--) { // and after the end moved
    if (ws[i].e > ws[i + 1].s) ws[i].e = ws[i + 1].s;
    if (ws[i].s > ws[i].e - 0.02) ws[i].s = r3(Math.max(lo, ws[i].e - 0.02));
  }
  return doc;
}

/** Move a whole caption (every word in it) by dt seconds, stopping at its neighbours. */
export function shift(d: Doc, vid: string, capId: number, dt: number): Doc {
  const doc = clone(d), caps = captions(doc, vid), k = caps.findIndex((c) => c.id === capId);
  if (k < 0 || !dt) return d;
  const c = caps[k], prev = caps[k - 1], next = caps[k + 1];
  const lo = prev ? prev.end + GAP : 0, hi = next ? next.start - GAP : Infinity;
  dt = Math.max(lo - c.start, Math.min(dt, hi - c.end));
  for (const w of doc.words.slice(c.i0, c.i1)) { w.s = r3(w.s + dt); w.e = r3(w.e + dt); }
  return doc;
}

/** Delete a caption: its words go from every version (that's what you want for a word the AI imagined). */
export function removeCaption(d: Doc, vid: string, capId: number): Doc {
  const doc = clone(d), c = captions(doc, vid).find((x) => x.id === capId);
  if (!c || doc.words.length <= c.i1 - c.i0) return d;
  replaceSlice(doc, c.i0, c.i1, []);
  return doc;
}

/** Add an empty line after a caption, in the gap before the next one (or the end of this one if there's no gap). */
export function addAfter(d: Doc, vid: string, capId: number): { doc: Doc; id: number } {
  const doc = clone(d), caps = captions(doc, vid), k = caps.findIndex((c) => c.id === capId);
  if (k < 0) return { doc: d, id: capId };
  const c = caps[k], next = caps[k + 1];
  const s = next && next.start - c.end < 0.5 ? (c.start + c.end) / 2 : c.end + GAP;
  const e = next ? Math.min(next.start - GAP, s + 2) : s + 2;
  const w: Word = { id: doc.nextId++, t: "", s: r3(s), e: r3(s), pad: r3(Math.max(MIN, e - s)) };
  doc.words.splice(c.i1, 0, w);
  version(doc, vid).breaks.push(w.id);
  const order = new Map(doc.words.map((x, i) => [x.id, i]));
  version(doc, vid).breaks.sort((a, b) => order.get(a)! - order.get(b)!);
  return { doc, id: w.id };
}

/** Join a caption with the next one (this version only). */
export function mergeNext(d: Doc, vid: string, capId: number): Doc {
  const doc = clone(d), caps = captions(doc, vid), k = caps.findIndex((c) => c.id === capId);
  if (k < 0 || !caps[k + 1]) return d;
  const v = version(doc, vid);
  v.breaks = v.breaks.filter((id) => id !== caps[k + 1].id);
  return doc;
}

/** Split a caption at the first word spoken after time t (this version only). */
export function splitAt(d: Doc, vid: string, capId: number, t: number): Doc {
  const doc = clone(d), c = captions(doc, vid).find((x) => x.id === capId);
  if (!c) return d;
  const w = c.words.slice(1).find((x) => x.s >= t - 0.05);
  if (!w) return d;
  const v = version(doc, vid);
  v.breaks.push(w.id);
  const order = new Map(doc.words.map((x, i) => [x.id, i]));
  v.breaks.sort((a, b) => order.get(a)! - order.get(b)!);
  return doc;
}

// ---------------------------------------------------------------------------------------------- export

function wrap(t: string) {
  if (t.length <= 42) return t;
  const mid = t.length >> 1, l = t.lastIndexOf(" ", mid), r = t.indexOf(" ", mid);
  const sp = r === -1 || (l !== -1 && mid - l <= r - mid) ? l : r;
  return sp <= 0 ? t : t.slice(0, sp) + "\n" + t.slice(sp + 1);
}
const srtTime = (x: number) => {
  const ms = Math.max(0, Math.round(x * 1000)), p = (n: number, w = 2) => String(n).padStart(w, "0");
  return `${p(Math.floor(ms / 3600000))}:${p(Math.floor(ms / 60000) % 60)}:${p(Math.floor(ms / 1000) % 60)},${p(ms % 1000, 3)}`;
};

export function toSrt(caps: Caption[]) {
  return caps.filter((c) => c.text.trim())
    .map((c, i) => `${i + 1}\n${srtTime(c.start)} --> ${srtTime(c.end)}\n${wrap(c.text)}\n`).join("\n");
}

export type AssStyle = {
  frame: "16:9" | "9:16" | "1:1";
  font: string; size: number; bold: boolean; upper: boolean;
  text: string; highlight: string; outline: string; outlineWidth: number; shadow: number;
  position: "bottom" | "lower" | "middle" | "top";
  mode: "word" | "fill"; // word: only the word being spoken is lit. fill: words stay lit once spoken (classic karaoke)
};
export const FRAMES = { "16:9": [1920, 1080], "9:16": [1080, 1920], "1:1": [1080, 1080] } as const;
export const defaultAss = (frame: AssStyle["frame"] = "9:16"): AssStyle => ({
  frame, font: "Arial", size: frame === "16:9" ? 72 : frame === "9:16" ? 92 : 84, bold: true, upper: false,
  text: "#FFFFFF", highlight: "#FFD84D", outline: "#000000", outlineWidth: 4, shadow: 1,
  position: frame === "9:16" ? "lower" : "bottom", mode: "word",
});

const assColour = (hex: string, alpha = 0) => {
  const h = hex.replace("#", "").padEnd(6, "0");
  return `&H${alpha.toString(16).padStart(2, "0").toUpperCase()}${h.slice(4, 6)}${h.slice(2, 4)}${h.slice(0, 2)}`.toUpperCase();
};
const assTime = (x: number) => {
  const cs = Math.max(0, Math.round(x * 100));
  return `${Math.floor(cs / 360000)}:${String(Math.floor(cs / 6000) % 60).padStart(2, "0")}:${String(Math.floor(cs / 100) % 60).padStart(2, "0")}.${String(cs % 100).padStart(2, "0")}`;
};
const assText = (t: string, upper: boolean) => (upper ? t.toUpperCase() : t).replace(/[{}]/g, "").replace(/\\/g, "/");

/** Karaoke subtitles (ASS, for VLC, mpv, Aegisub, ffmpeg): each word lights up as it's spoken. */
export function toAss(caps: Caption[], st: AssStyle, title = "SRTed") {
  const [W, H] = FRAMES[st.frame];
  const align = st.position === "top" ? 8 : st.position === "middle" ? 5 : 2;
  const marginV = Math.round(H * (st.position === "lower" ? 0.25 : st.position === "middle" ? 0 : 0.07));
  const fill = st.mode === "fill";
  const primary = assColour(fill ? st.highlight : st.text), secondary = assColour(st.text);
  const lines = [
    "[Script Info]", `; Made with SRTed (srted.web.app)`, `Title: ${title.replace(/[\r\n]/g, " ")}`, "ScriptType: v4.00+",
    `PlayResX: ${W}`, `PlayResY: ${H}`, "WrapStyle: 0", "ScaledBorderAndShadow: yes", "YCbCr Matrix: None", "",
    "[V4+ Styles]",
    "Format: Name, Fontname, Fontsize, PrimaryColour, SecondaryColour, OutlineColour, BackColour, Bold, Italic, Underline, StrikeOut, ScaleX, ScaleY, Spacing, Angle, BorderStyle, Outline, Shadow, Alignment, MarginL, MarginR, MarginV, Encoding",
    `Style: Default,${st.font.replace(/,/g, " ")},${st.size},${primary},${secondary},${assColour(st.outline)},${assColour(st.outline, 0x80)},${st.bold ? -1 : 0},0,0,0,100,100,0,0,1,${st.outlineWidth},${st.shadow},${align},${Math.round(W * 0.08)},${Math.round(W * 0.08)},${marginV},1`,
    "", "[Events]", "Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text",
  ];
  const hl = `{\\c${assColour(st.highlight).replace(/^&H00/, "&H")}&}`, back = `{\\c${assColour(st.text).replace(/^&H00/, "&H")}&}`;
  for (const c of caps) {
    const ws = c.words.filter((w) => w.t.trim());
    if (!ws.length) continue;
    if (fill) {
      let txt = "", t = c.start;
      ws.forEach((w, i) => {
        const lead = Math.round((Math.max(w.s, t) - t) * 100);
        const end = i < ws.length - 1 ? Math.max(ws[i + 1].s, w.s) : c.end;
        if (lead > 0) txt += `{\\k${lead}}`;
        txt += `{\\kf${Math.max(1, Math.round((end - Math.max(w.s, t)) * 100))}}${assText(w.t, st.upper)}${i < ws.length - 1 ? " " : ""}`;
        t = end;
      });
      lines.push(`Dialogue: 0,${assTime(c.start)},${assTime(c.end)},Default,,0,0,0,,${txt}`);
    } else {
      ws.forEach((_, i) => { // one event per word: the whole caption, with this word lit
        const a = i === 0 ? c.start : ws[i].s, b = i < ws.length - 1 ? ws[i + 1].s : c.end;
        if (b - a < 0.01) return;
        const txt = ws.map((w, k) => (k === i ? `${hl}${assText(w.t, st.upper)}${back}` : assText(w.t, st.upper))).join(" ");
        lines.push(`Dialogue: 0,${assTime(a)},${assTime(b)},Default,,0,0,0,,${txt}`);
      });
    }
  }
  return lines.join("\n") + "\n";
}
