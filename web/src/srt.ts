export type Cue = { id: number; start: number; end: number; text: string };

let nextId = 1;
export const newId = () => nextId++;

function toSec(t: string) {
  const m = t.trim().match(/^(\d+):(\d+):(\d+)[,.](\d+)$/);
  if (!m) return NaN;
  return +m[1] * 3600 + +m[2] * 60 + +m[3] + +m[4].padEnd(3, "0").slice(0, 3) / 1000;
}

export function parseSrt(src: string): Cue[] {
  const out: Cue[] = [];
  for (const block of src.replace(/\r/g, "").replace(/^﻿/, "").split(/\n{2,}/)) {
    const lines = block.trim().split("\n");
    const i = lines.findIndex((l) => l.includes("-->"));
    if (i < 0) continue;
    const [a, b] = lines[i].split("-->");
    const start = toSec(a), end = toSec(b);
    if (isNaN(start) || isNaN(end)) continue;
    out.push({ id: newId(), start, end, text: lines.slice(i + 1).join("\n").trim() });
  }
  return out.sort((x, y) => x.start - y.start);
}

function stamp(s: number) {
  const ms = Math.max(0, Math.round(s * 1000));
  const h = Math.floor(ms / 3600000), m = Math.floor(ms / 60000) % 60, sec = Math.floor(ms / 1000) % 60;
  const p = (n: number, w = 2) => String(n).padStart(w, "0");
  return `${p(h)}:${p(m)}:${p(sec)},${p(ms % 1000, 3)}`;
}

export function toSrt(cues: Cue[]) {
  return cues
    .filter((c) => c.text.trim() && c.end > c.start)
    .map((c, i) => `${i + 1}\n${stamp(c.start)} --> ${stamp(c.end)}\n${c.text.trim()}\n`)
    .join("\n");
}

/** 75.25 -> "1:15.25" (editor display: minutes, seconds, hundredths) */
export function fmt(s: number) {
  const cs = Math.max(0, Math.round(s * 100));
  const m = Math.floor(cs / 6000), sec = Math.floor(cs / 100) % 60;
  return `${m}:${String(sec).padStart(2, "0")}.${String(cs % 100).padStart(2, "0")}`;
}

/** Accepts "1:15.25", "75.25", "0:01:15,250". Returns NaN if it can't read it. */
export function parseTime(t: string) {
  const parts = t.trim().replace(",", ".").split(":");
  if (parts.length > 3 || parts.some((p) => p === "" || isNaN(+p))) return NaN;
  return parts.reduce((acc, p) => acc * 60 + +p, 0);
}
