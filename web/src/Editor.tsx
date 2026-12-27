import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { User } from "firebase/auth";
import { doc as fsDoc, onSnapshot } from "firebase/firestore";
import { getBlob, getMetadata, ref, uploadString } from "firebase/storage";
import { call, db, Job, OUTPUTS, storage } from "./firebase";
import { editedPath, langName, saveBlob } from "./Home";
import { link } from "./nav";
import { fmt, parseTime } from "./srt";
import * as D from "./doc";
import { Modal, roleOf, ShareDialog, ShareIcon } from "./Share";

type Cue = D.Caption;
const PEAKS_PER_SEC = 100;
const prepareWords = call<{ jobId: string }, { started: boolean }>("prepareWords");
const docPath = (job: Job, name = "doc.json") => `outputs/${job.uid}/${job.id}/${name}`;
const readText = async (path: string) => (await getBlob(ref(storage, path))).text();

/** Which saved copy of the word document is live, and who saved it. null = never saved. */
async function savedCopy(job: Job): Promise<{ gen: string; by?: string } | null> {
  try { const m = await getMetadata(ref(storage, docPath(job))); return { gen: m.generation, by: m.customMetadata?.savedBy }; }
  catch (e: any) { if (e?.code === "storage/object-not-found") return null; throw e; }
}

/** The word document for a file: saved edits, else the worker's, else built from the SRT (estimated word times). */
export async function loadDoc(job: Job): Promise<D.Doc> {
  try { return JSON.parse(await readText(docPath(job))) as D.Doc; } catch { /* none yet */ }
  try { return D.docFromSrt(await readText(editedPath(job)), job.pauseSplit ?? 0.6); } catch { /* not edited */ }
  return D.docFromSrt(await readText(job.outputPath!), job.pauseSplit ?? 0.6);
}

export default function Editor({ jobId, user, admin = false }: { jobId: string; user: User; admin?: boolean }) {
  const [job, setJob] = useState<Job | null>(null);
  const [loadErr, setLoadErr] = useState("");
  const [doc, setDocState] = useState<D.Doc | null>(null);
  const docRef = useRef<D.Doc | null>(null);
  const original = useRef<D.Doc | null>(null);
  const past = useRef<D.Doc[]>([]);
  const future = useRef<D.Doc[]>([]);
  const [, bump] = useState(0);
  const [dirty, setDirty] = useState(false);
  const [save, setSave] = useState<{ busy?: boolean; err?: string; at?: Date; edited?: boolean }>({});
  const [sel, setSel] = useState<number | null>(null);
  const [vid, setVid] = useState("sentences");
  const vidRef = useRef(vid); vidRef.current = vid;
  const [modal, setModal] = useState<"help" | "version" | "ass" | "share" | null>(null);
  const loadedGen = useRef<string | null>(null); // saved copy this editor started from: a different one live = someone else saved
  const [conflict, setConflict] = useState<{ by?: string } | null>(null);
  const role = job ? roleOf(job, user, admin) : null;
  const canShare = role === "owner" || role === "admin";
  const canEdit = canShare || role === "edit";
  const canEditRef = useRef(false); canEditRef.current = canEdit;
  const [karaoke, setKaraoke] = useState(false);

  const audio = useRef<HTMLAudioElement>(null);
  const [src, setSrc] = useState<string | null>(null);
  const [peaks, setPeaks] = useState<Float32Array | null>(null);
  const [time, setTime] = useState(0);
  const timeRef = useRef(0);
  const [dur, setDur] = useState(0);
  const [playing, setPlaying] = useState(false);
  const [rate, setRate] = useState(1);
  const stopAt = useRef<number | null>(null);
  const [view, setView] = useState(() => (innerWidth < 620 ? 12 : 30)); // seconds visible in the timeline
  const [t0, setT0Raw] = useState(0);
  const selRef = useRef<number | null>(null); selRef.current = sel;

  const reset = (d: D.Doc) => { docRef.current = d; setDocState(d); past.current = []; future.current = []; setDirty(false); bump((n) => n + 1); };

  // ---------- load: job (live, for word-timing progress), word document, audio + waveform
  useEffect(() => {
    if (import.meta.env.DEV && jobId.startsWith("demo")) return;
    return onSnapshot(fsDoc(db, "jobs", jobId), (s) => s.exists() && setJob((j) => ({ ...(j ?? {}), id: s.id, ...s.data() }) as Job),
      () => setLoadErr(noAccess(user))); // access removed while open
  }, [jobId]);
  useEffect(() => {
    let alive = true, url = "";
    (async () => {
      try {
        if (import.meta.env.DEV && jobId.startsWith("demo")) { // local screenshots only
          const srt = (await import("./demo.srt?raw")).default as string;
          const d = { ...D.docFromSrt(srt), approx: false };
          setJob({ id: "demo", uid: jobId === "demo" ? user.uid : "other", sharedWith: [user.email!], email: "owner@example.com", fileName: "Open mic, final cut.mp4", output: "hinglish", status: "done", outputPath: "x/demo.srt" } as Job);
          original.current = d; reset(d);
          const pk = new Float32Array(6000); d.words.forEach((w) => { for (let i = Math.floor(w.s * 100); i < w.e * 100; i++) pk[i] = 0.3 + Math.abs(Math.sin(i * 0.37)) * 0.6; });
          for (let i = 0; i < pk.length; i++) if (!pk[i]) pk[i] = Math.random() * 0.06;
          setPeaks(pk); setDur(60);
          const wav = new DataView(new ArrayBuffer(44 + 480000)); // a silent minute, 8 kHz 8-bit mono, so the player works
          [0x52494646, 0, 0x57415645, 0x666d7420].forEach((x, i) => wav.setUint32(i * 4, x)); wav.setUint32(4, 480036, true); wav.setUint32(16, 16, true);
          wav.setUint16(20, 1, true); wav.setUint16(22, 1, true); wav.setUint32(24, 8000, true); wav.setUint32(28, 8000, true); wav.setUint16(32, 1, true);
          wav.setUint16(34, 8, true); wav.setUint32(36, 0x64617461); wav.setUint32(40, 480000, true); new Uint8Array(wav.buffer, 44).fill(128);
          url = URL.createObjectURL(new Blob([wav], { type: "audio/wav" })); setSrc(url);
          timeRef.current = 9; setTime(9);
          return;
        }
        const { getDoc } = await import("firebase/firestore");
        const s = await getDoc(fsDoc(db, "jobs", jobId));
        if (!s.exists()) throw new Error(noAccess(user));
        const j = { id: s.id, ...s.data() } as Job;
        if (!roleOf(j, user, admin)) throw new Error(noAccess(user));
        if (j.status !== "done" || !j.outputPath) throw new Error("This file is still being processed. Come back when it's done.");
        const saved = await savedCopy(j); // before the document itself, so a save in between shows up as a conflict
        const d = await loadDoc(j);
        if (!alive) return;
        loadedGen.current = saved?.gen ?? null;
        setJob(j); reset(d);
        setSave({ edited: !!saved });
        loadOriginal(j).then((o) => { original.current = o; });
        if (j.audioPath) {
          const blob = await getBlob(ref(storage, j.audioPath));
          if (!alive) return;
          url = URL.createObjectURL(blob);
          setSrc(url);
          computePeaks(blob).then((p) => alive && setPeaks(p)).catch(() => {});
        }
      } catch (e: any) {
        if (alive) setLoadErr(e?.code === "permission-denied" || e?.code === "storage/unauthorized" ? noAccess(user)
          : e?.code === "storage/object-not-found" ? "The subtitle file has expired (files are kept 30 days)." : e?.message ?? String(e));
      }
    })();
    return () => { alive = false; if (url) URL.revokeObjectURL(url); };
  }, [jobId, user.uid]); // eslint-disable-line react-hooks/exhaustive-deps

  const reload = async (j: Job) => {
    try {
      const saved = await savedCopy(j), d = await loadDoc(j);
      loadedGen.current = saved?.gen ?? null;
      reset(d); setSel(null); setConflict(null); setSave({ edited: true });
      if (!d.versions.some((v) => v.id === vidRef.current)) setVid("sentences");
    } catch (e: any) { setSave({ err: e?.message ?? String(e) }); }
  };

  // word timings finished on the server: load the new document
  const wordsStatus = job?.wordsStatus;
  const prevStatus = useRef(wordsStatus);
  useEffect(() => {
    // unsaved edits here (someone else started the timing): keep them, saving then reports the newer copy
    if (prevStatus.current === "preparing" && wordsStatus === "ready" && job && !dirty) reload(job);
    prevStatus.current = wordsStatus;
  }, [wordsStatus]); // eslint-disable-line react-hooks/exhaustive-deps

  // ---------- edits with undo (every edit returns a new document)
  const apply = useCallback((fn: (d: D.Doc) => D.Doc, record = true) => {
    const prev = docRef.current; if (!prev || !canEditRef.current) return;
    const next = fn(prev);
    if (next === prev) return;
    if (record) { past.current.push(prev); if (past.current.length > 200) past.current.shift(); future.current = []; }
    docRef.current = next; setDocState(next); setDirty(true); bump((n) => n + 1);
  }, []);
  const undo = useCallback(() => {
    const p = past.current.pop(); if (!p || !docRef.current) return;
    future.current.push(docRef.current); docRef.current = p; setDocState(p); setDirty(true); bump((n) => n + 1);
  }, []);
  const redo = useCallback(() => {
    const f = future.current.pop(); if (!f || !docRef.current) return;
    past.current.push(docRef.current); docRef.current = f; setDocState(f); setDirty(true); bump((n) => n + 1);
  }, []);

  const cues = useMemo(() => (doc ? D.captions(doc, vid) : []), [doc, vid]);
  const cuesRef = useRef<Cue[]>([]); cuesRef.current = cues;

  const setTimes = useCallback((id: number, s: number, e: number, record = true) => apply((d) => D.setTimes(d, vidRef.current, id, s, e), record), [apply]);
  const shiftCue = useCallback((id: number, dt: number, record = true) => apply((d) => D.shift(d, vidRef.current, id, dt), record), [apply]);
  const setText = useCallback((id: number, text: string) => {
    let nid = id;
    apply((d) => { const r = D.setText(d, vidRef.current, id, text); nid = r.id; return r.doc; });
    if (selRef.current === id) setSel(nid);
  }, [apply]);
  const remove = useCallback((id: number) => apply((d) => D.removeCaption(d, vidRef.current, id)), [apply]);
  const addAfter = useCallback((id: number) => {
    let nid = id;
    apply((d) => { const r = D.addAfter(d, vidRef.current, id); nid = r.id; return r.doc; });
    setSel(nid);
    setTimeout(() => (document.querySelector(`[data-cue="${nid}"] textarea`) as HTMLTextAreaElement | null)?.focus(), 50);
  }, [apply]);
  const mergeNext = useCallback((id: number) => apply((d) => D.mergeNext(d, vidRef.current, id)), [apply]);
  const splitAt = useCallback((id: number) => apply((d) => D.splitAt(d, vidRef.current, id, timeRef.current)), [apply]);

  // ---------- playback
  const seek = useCallback((t: number) => {
    const a = audio.current; const v = Math.max(0, Math.min(t, a?.duration || t));
    if (a) a.currentTime = v;
    timeRef.current = v; setTime(v);
  }, []);
  const toggle = useCallback(() => {
    const a = audio.current; if (!a || !src) return;
    stopAt.current = null;
    if (a.paused) a.play(); else a.pause();
  }, [src]);
  const playCue = useCallback((id: number) => {
    const c = cuesRef.current.find((x) => x.id === id), a = audio.current; if (!c || !a) return;
    setSel(id); a.currentTime = c.start; stopAt.current = c.end; a.play();
  }, []);

  useEffect(() => {
    if (!playing) return;
    let raf = 0;
    const tick = () => {
      const a = audio.current!;
      if (stopAt.current != null && a.currentTime >= stopAt.current) { a.pause(); stopAt.current = null; }
      timeRef.current = a.currentTime; setTime(a.currentTime);
      raf = requestAnimationFrame(tick);
    };
    raf = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(raf);
  }, [playing]);
  useEffect(() => { if (audio.current) audio.current.playbackRate = rate; }, [rate]);

  // ---------- timeline window: never scrolls past the start or end of the audio
  const total = dur || (cues.length ? cues[cues.length - 1].end + 1 : 0);
  const fit = useCallback((t: number, v = view) => Math.max(0, Math.min(Math.max(0, total - v), t)), [total, view]);
  const setT0 = useCallback((t: number) => setT0Raw(fit(t)), [fit]);
  const zoom = useCallback((v: number, around?: number) => {
    const nv = Math.max(5, Math.min(300, v)), c = around ?? t0 + view / 2;
    setView(nv); setT0Raw(Math.max(0, Math.min(Math.max(0, total - nv), c - ((c - t0) / view) * nv)));
  }, [t0, view, total]);
  useEffect(() => { setT0Raw((x) => fit(x)); }, [fit]);
  useEffect(() => {
    if (time > t0 + view * 0.94 || time < t0) setT0(time - view * 0.1);
  }, [time]); // eslint-disable-line react-hooks/exhaustive-deps

  const active = useMemo(() => {
    let lo = 0, hi = cues.length - 1;
    while (lo <= hi) {
      const m = (lo + hi) >> 1;
      if (cues[m].end <= time) lo = m + 1; else if (cues[m].start > time) hi = m - 1; else return cues[m];
    }
    return null;
  }, [cues, time]);
  const activeRef = useRef<Cue | null>(null); activeRef.current = active;

  // ---------- save / download
  const doSave = useCallback(async (replace = false) => {
    if (!job || !docRef.current || !canEditRef.current) return;
    (document.activeElement as HTMLElement | null)?.blur(); // commit a line still being typed
    await new Promise((r) => setTimeout(r, 0));
    setSave((s) => ({ ...s, busy: true, err: "" }));
    try {
      const live = await savedCopy(job);
      if (!replace && (live?.gen ?? null) !== loadedGen.current) { // someone saved since this was opened: ask, never overwrite silently
        setConflict({ by: live?.by }); setSave((s) => ({ ...s, busy: false })); return;
      }
      const sent = docRef.current;
      const r = await uploadString(ref(storage, docPath(job)), JSON.stringify(sent), "raw",
        { contentType: "application/json", customMetadata: { savedBy: user.email ?? "" } });
      loadedGen.current = r.metadata.generation; setConflict(null);
      setDirty(docRef.current !== sent); setSave({ at: new Date(), edited: true });
    } catch (e: any) { setSave((s) => ({ ...s, busy: false, err: e?.message ?? String(e) })); }
  }, [job, user.email]);
  const baseName = () => job!.outputPath!.split("/").pop()!.replace(/\.srt$/i, "");
  const verName = doc ? D.version(doc, vid).name : "";
  const fileName = (ext: string) => `${baseName()}${vid === "sentences" ? "" : ` - ${verName}`}.${ext}`;
  const downloadSrt = () => job && saveBlob(new Blob([D.toSrt(cuesRef.current)], { type: "application/x-subrip" }), fileName("srt"));
  const downloadAss = (st: D.AssStyle) => job && saveBlob(new Blob([D.toAss(cuesRef.current, st, job.fileName)], { type: "text/x-ssa" }),
    `${baseName()}${vid === "sentences" ? "" : ` - ${verName}`} - karaoke.ass`);
  const restore = () => {
    if (!original.current) return;
    if (!confirm("Replace your edits and all versions with the AI version? You can undo this until you leave the page.")) return;
    setVid("sentences");
    apply(() => original.current!);
  };
  const getExact = async () => {
    if (!job) return;
    if (dirty) { alert("Save your changes first, then get exact timings."); return; }
    try { await prepareWords({ jobId: job.id }); } catch (e: any) { alert(e?.message ?? String(e)); }
  };

  useEffect(() => {
    if (!dirty) return;
    const warn = (e: BeforeUnloadEvent) => { e.preventDefault(); e.returnValue = ""; };
    addEventListener("beforeunload", warn);
    return () => removeEventListener("beforeunload", warn);
  }, [dirty]);

  // ---------- keyboard (the list is in SHORTCUTS below; keep them in sync)
  useEffect(() => {
    const on = (e: KeyboardEvent) => {
      const field = (e.target as HTMLElement).closest("input, textarea, select") as HTMLElement | null;
      const mod = e.metaKey || e.ctrlKey, k = e.key.toLowerCase();
      if (mod && k === "s") { e.preventDefault(); doSave(); return; }
      if (field) { if (e.key === "Escape") field.blur(); return; } // typing: leave the rest to the field
      if (modal && modal !== "help") return;
      if (mod && (k === "z" || k === "y")) { e.preventDefault(); (k === "y" || e.shiftKey) ? redo() : undo(); return; }
      if (mod || e.altKey) return;
      const cs = cuesRef.current, target = selRef.current ?? activeRef.current?.id ?? null;
      const idx = target == null ? -1 : cs.findIndex((c) => c.id === target);
      const go = (i: number) => { const c = cs[Math.max(0, Math.min(cs.length - 1, i))]; if (c) { setSel(c.id); seek(c.start); } };
      let hit = true;
      switch (e.key) {
        case " ": case "k": toggle(); break;
        case "ArrowLeft": seek(timeRef.current - (e.shiftKey ? 5 : 1)); break;
        case "ArrowRight": seek(timeRef.current + (e.shiftKey ? 5 : 1)); break;
        case "j": seek(timeRef.current - 5); break;
        case "l": seek(timeRef.current + 5); break;
        case "ArrowUp": go(idx < 0 ? 0 : idx - 1); break;
        case "ArrowDown": go(idx + 1); break;
        case "Enter": if (target != null) (document.querySelector(`[data-cue="${target}"] textarea`) as HTMLTextAreaElement | null)?.focus(); break;
        case "[": if (idx >= 0) setTimes(cs[idx].id, timeRef.current, cs[idx].end); break;
        case "]": if (idx >= 0) setTimes(cs[idx].id, cs[idx].start, timeRef.current); break;
        case "s": if (idx >= 0) splitAt(cs[idx].id); break;
        case "m": if (idx >= 0) mergeNext(cs[idx].id); break;
        case "n": if (idx >= 0) addAfter(cs[idx].id); break;
        case "Delete": case "Backspace": if (idx >= 0) { remove(cs[idx].id); setSel(cs[idx + 1]?.id ?? cs[idx - 1]?.id ?? null); } break;
        case "p": if (idx >= 0) playCue(cs[idx].id); break;
        case "=": case "+": zoom(view / 1.5, timeRef.current); break;
        case "-": case "_": zoom(view * 1.5, timeRef.current); break;
        case "?": setModal((m) => (m === "help" ? null : "help")); break;
        case "Escape": setModal(null); setSel(null); break;
        default: hit = false;
      }
      if (hit) e.preventDefault();
    };
    addEventListener("keydown", on);
    return () => removeEventListener("keydown", on);
  }, [doSave, undo, redo, toggle, seek, setTimes, splitAt, mergeNext, addAfter, remove, playCue, zoom, view, modal]);

  if (loadErr) return (
    <div className="card notice"><h2>Can't open this file</h2><p className="muted">{loadErr}</p>
      <a className="btn" href="/" onClick={link}>Back to your subtitles</a></div>
  );
  if (!job || !doc) return <div className="card skeleton" aria-busy="true"><div /><div /><div /></div>;

  const label = OUTPUTS.find((o) => o.id === job.output)?.title ?? job.output;
  const back = (e: React.MouseEvent<HTMLAnchorElement>) => {
    if (dirty && !confirm("You have unsaved changes. Leave without saving?")) { e.preventDefault(); return; }
    link(e);
  };
  const preparing = job.wordsStatus === "preparing";
  const ver = D.version(doc, vid);
  const lit = karaoke && active ? active.words.findIndex((w, i) => w.s <= time && (i === active.words.length - 1 || time < active.words[i + 1].s)) : -1;

  return (
    <div className={`editor ${canEdit ? "" : "readonly"}`}>
      <div className="ed-bar">
        <div className="ed-title">
          <a href={role === "admin" ? "/admin" : "/"} onClick={back} className="back" aria-label={role === "admin" ? "Back to admin" : "Back to your subtitles"}>
            <svg viewBox="0 0 24 24" width="18" height="18" aria-hidden><path d="M15 5l-7 7 7 7" fill="none" stroke="currentColor"
              strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" /></svg>
          </a>
          <div className="job-info">
            <strong className="fname">{job.fileName}</strong>
            <span className="muted small">{label}{job.output === "native" ? ` (${langName(job.language)})` : ""}, {cues.length} lines
              {save.edited ? ", edited" : ""}{role !== "owner" ? `, from ${job.email}` : ""}</span>
          </div>
        </div>
        <div className="ed-actions">
          {canEdit && <><button className="icon" onClick={undo} disabled={!past.current.length} title="Undo (Ctrl/Cmd + Z)" aria-label="Undo">
            <svg viewBox="0 0 24 24" width="18" height="18" aria-hidden><path d="M9 14 4 9l5-5M4 9h10a6 6 0 0 1 0 12h-3" fill="none"
              stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" /></svg></button>
          <button className="icon" onClick={redo} disabled={!future.current.length} title="Redo (Shift + Ctrl/Cmd + Z)" aria-label="Redo">
            <svg viewBox="0 0 24 24" width="18" height="18" aria-hidden><path d="m15 14 5-5-5-5M20 9H10a6 6 0 0 0 0 12h3" fill="none"
              stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" /></svg></button></>}
          <button className="icon" onClick={() => setModal("help")} title="Keyboard shortcuts (?)" aria-label="Keyboard shortcuts">
            <svg viewBox="0 0 24 24" width="18" height="18" aria-hidden><path d="M3 7h18v10H3zM7 11h.01M11 11h.01M15 11h.01M8 14h8" fill="none"
              stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" /></svg></button>
          {canShare && <button className="icon" onClick={() => setModal("share")} title="Share" aria-label="Share this file"><ShareIcon /></button>}
          {!canEdit && <span className="save-state small muted">View only</span>}
          {canEdit && <><span className={`save-state small ${save.err ? "error" : "muted"}`} role="status">
            {save.busy ? "Saving…" : save.err ? `Not saved: ${save.err}` : dirty ? "Unsaved changes" : save.at ? <span className="cc inline">saved, sorted</span> : save.edited ? "Your edits are loaded" : "AI version"}
          </span>
          <button onClick={() => doSave()} disabled={!dirty || save.busy || preparing} title="Ctrl/Cmd + S">Save</button></>}
          <Menu label="Download" items={[
            { label: `SRT (${ver.name})`, onClick: downloadSrt },
            { label: `Karaoke ASS (${ver.name})…`, onClick: () => setModal("ass") },
          ]} />
        </div>
      </div>

      {conflict && (
        <div className="banner conflict" role="alert">
          <span><b>{conflict.by && conflict.by !== user.email ? conflict.by : "Someone"}</b> saved changes to this file after you opened it. Yours aren't saved yet.</span>
          <span className="share-acts">
            <button onClick={() => { if (confirm("Load the saved version? Your unsaved changes are lost.")) reload(job); }}>Load their version</button>
            <button onClick={() => { if (confirm("Replace the saved version with yours? Their changes are lost.")) doSave(true); }}>Replace with mine</button>
          </span>
        </div>
      )}

      <div className="versions" role="tablist" aria-label="Versions">
        {doc.versions.map((v) => (
          <span key={v.id} className={`vtab ${v.id === vid ? "on" : ""}`}>
            <button role="tab" aria-selected={v.id === vid} onClick={() => { setVid(v.id); setSel(null); }}>{v.name}</button>
            {canEdit && v.id === vid && v.n && <>
              <button className="vact" title="Split this version again from the current words" onClick={() => apply((d) => D.resplit(d, v.id))}>Re-split</button>
              <button className="vact" aria-label={`Delete version ${v.name}`} title="Delete this version (your word edits stay)"
                onClick={() => { if (confirm(`Delete the "${v.name}" version? Word edits stay in the other versions.`)) { setVid("sentences"); apply((d) => D.removeVersion(d, v.id)); } }}>✕</button>
            </>}
          </span>
        ))}
        {canEdit && <button className="vnew" onClick={() => setModal("version")}>+ New version</button>}
        {canEdit && <span className="muted small vhint">Text and timing edits apply to every version. Splits and joins are per version.</span>}
      </div>

      {(doc.approx || preparing || job.wordsStatus === "error") && (
        <div className={`banner ${preparing ? "busy" : ""}`} role="status">
          {preparing ? <>Timing every word against the audio. This takes about a minute per 10 minutes of audio; the editor reloads when it's done.</>
            : job.wordsStatus === "error" ? <>Word timing failed: {job.wordsError ?? "unknown error"}. <button className="link" onClick={getExact}>Try again</button></>
            : job.output === "english" ? <>Word timings are estimated for translated text, so karaoke highlights are approximate.</>
            : !canEdit ? <>Word timings for this file are estimated, so karaoke highlights are approximate.</>
            : job.audioPath ? <>Word timings for this file are estimated. <button className="link" onClick={getExact}>Get exact word timings</button> (free, about a minute).</>
            : <>Word timings for this file are estimated, and it has no audio copy to time them against.</>}
        </div>
      )}

      <section className={`player ${preparing ? "locked" : ""}`} aria-label="Player">
        <div className="preview" onClick={toggle}>
          {!src && <p className="no-audio">No audio for this file: it was made before the editor existed. You can still edit text and times.</p>}
          <div className="ed-caption">
            {active ? (lit >= 0
              ? <span>{active.words.map((w, i) => <span key={w.id} className={i === lit ? "lit" : ""}>{w.t}{i < active.words.length - 1 ? " " : ""}</span>)}</span>
              : active.text.split("\n").map((l, i) => <span key={i}>{l}</span>)) : null}
          </div>
        </div>
        <audio ref={audio} src={src ?? undefined} preload="auto"
          onPlay={() => setPlaying(true)} onPause={() => setPlaying(false)} onEnded={() => setPlaying(false)}
          onLoadedMetadata={(e) => setDur(e.currentTarget.duration)} />
        <SeekBar total={total} time={time} cues={cues} onSeek={seek} />
        <div className="transport">
          <button className="icon play" onClick={toggle} disabled={!src} aria-label={playing ? "Pause" : "Play"} title="Space">
            {playing ? <svg viewBox="0 0 24 24" width="18" height="18" aria-hidden><path d="M7 5h3v14H7zM14 5h3v14h-3z" fill="currentColor" /></svg>
              : <svg viewBox="0 0 24 24" width="18" height="18" aria-hidden><path d="M8 5v14l11-7z" fill="currentColor" /></svg>}
          </button>
          <button className="icon" onClick={() => seek(timeRef.current - 5)} disabled={!src} aria-label="Back 5 seconds" title="J or Shift + Left">−5s</button>
          <button className="icon" onClick={() => seek(timeRef.current + 5)} disabled={!src} aria-label="Forward 5 seconds" title="L or Shift + Right">+5s</button>
          <span className="tc-big">{fmt(time)} <span className="muted">/ {fmt(total)}</span></span>
          <span className="spacer" />
          <label className="kara small" title="Light up each word as it's spoken, like the karaoke export">
            <input type="checkbox" checked={karaoke} onChange={(e) => setKaraoke(e.target.checked)} /> Karaoke preview
          </label>
          <label className="zoom small">
            <span className="muted">Zoom</span>
            <button className="icon sm" onClick={() => zoom(view * 1.5, time)} aria-label="Zoom out" title="−">−</button>
            <span className="zoom-val">{Math.round(view)}s</span>
            <button className="icon sm" onClick={() => zoom(view / 1.5, time)} aria-label="Zoom in" title="+">+</button>
          </label>
          <label className="speed">
            <span className="sr">Speed</span>
            <select className="compact" value={rate} onChange={(e) => setRate(+e.target.value)}>
              {[0.5, 0.75, 1, 1.25, 1.5, 2].map((r) => <option key={r} value={r}>{r}×</option>)}
            </select>
          </label>
        </div>
        <Timeline cues={cues} time={time} total={total} peaks={peaks} view={view} t0={t0} sel={sel}
          setT0={setT0} zoom={zoom} onSeek={seek} onSelect={setSel} onTimes={setTimes} onShift={shiftCue} readOnly={!canEdit} />
      </section>

      <section className={`ed-lines ${preparing ? "locked" : ""}`} aria-label="Lines">
        <div className="lines-scroll">
          <ol className="lines">
            {cues.map((c, i) => (
              <CueRow key={c.id} cue={c} n={i + 1} isLast={i === cues.length - 1}
                active={active?.id === c.id} selected={sel === c.id} follow={playing && active?.id === c.id}
                onSelect={setSel} onPlay={playCue} onTimes={setTimes} onText={setText}
                onRemove={remove} onAdd={addAfter} onMerge={mergeNext} onSplit={splitAt} timeRef={timeRef} readOnly={!canEdit} />
            ))}
          </ol>
          {cues.length === 0 && <p className="muted pad">No lines. The AI found no speech in this file.</p>}
        </div>
        <div className="lines-foot small">
          <span className="muted">Press <kbd>?</kbd> for keyboard shortcuts</span>
          {canEdit && <button className="link" onClick={restore} disabled={!original.current}>Restore AI version</button>}
        </div>
      </section>

      {modal === "share" && canShare && <ShareDialog job={job} onClose={() => setModal(null)} />}
      {modal === "help" && <Shortcuts onClose={() => setModal(null)} />}
      {modal === "version" && <NewVersion doc={doc} onClose={() => setModal(null)}
        onCreate={(n) => { let id = vid; apply((d) => { const r = D.addVersion(d, n); id = r.vid; return r.doc; }); setVid(id); setSel(null); setModal(null); }} />}
      {modal === "ass" && <AssDialog caps={cues} name={ver.name} onClose={() => setModal(null)} onDownload={(st) => { downloadAss(st); setModal(null); }} />}
    </div>
  );
}

const noAccess = (user: User) => `This file was deleted, or it isn't shared with ${user.email}. Ask its owner to share it with this exact email.`;

async function loadOriginal(job: Job): Promise<D.Doc> {
  try { return JSON.parse(await readText(docPath(job, "doc.orig.json"))) as D.Doc; } catch { /* older file */ }
  return D.docFromSrt(await readText(job.outputPath!), job.pauseSplit ?? 0.6);
}

// ---------------------------------------------------------------------------- small menus and dialogs
function Menu({ label, items }: { label: string; items: { label: string; onClick: () => void }[] }) {
  const [open, setOpen] = useState(false);
  const el = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!open) return;
    const off = (e: MouseEvent) => { if (!el.current?.contains(e.target as Node)) setOpen(false); };
    addEventListener("mousedown", off);
    return () => removeEventListener("mousedown", off);
  }, [open]);
  return (
    <div className="menu" ref={el}>
      <button className="primary" aria-haspopup="menu" aria-expanded={open} onClick={() => setOpen(!open)}>
        {label}
        <svg viewBox="0 0 12 8" width="10" height="7" aria-hidden><path d="M1 1.5l5 5 5-5" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" /></svg>
      </button>
      {open && <div className="menu-list" role="menu">
        {items.map((it) => <button key={it.label} role="menuitem" onClick={() => { setOpen(false); it.onClick(); }}>{it.label}</button>)}
      </div>}
    </div>
  );
}

function NewVersion({ doc, onCreate, onClose }: { doc: D.Doc; onCreate: (n: number) => void; onClose: () => void }) {
  const [n, setN] = useState(3);
  const sample = useMemo(() => D.captions({ ...doc, versions: [{ id: "x", name: "", breaks: D.breaksByWords(doc, n) }] }, "x").slice(0, 6), [doc, n]);
  const exists = doc.versions.some((v) => v.id === `w${n}`);
  return (
    <Modal title="New version" onClose={onClose}>
      <p className="muted small">Up to this many words per caption. Captions still break at sentence ends and pauses, and
        never leave a single word on its own. Your word edits carry over.</p>
      <div className="pause-row">
        <input type="range" min={1} max={10} value={n} onChange={(e) => setN(+e.target.value)} aria-label="Words per caption" />
        <span className="pause-val">{n} word{n > 1 ? "s" : ""}</span>
      </div>
      <ol className="sample">{sample.map((c) => <li key={c.id}><span className="tc">{fmt(c.start)}</span><span>{c.text}</span></li>)}</ol>
      <div className="actions">
        <button className="primary" onClick={() => onCreate(n)}>{exists ? "Replace" : "Create"} “{n} word{n > 1 ? "s" : ""}”</button>
        <button onClick={onClose}>Cancel</button>
      </div>
    </Modal>
  );
}

const ASS_KEY = "srted.assStyle";
function AssDialog({ caps, name, onDownload, onClose }: { caps: Cue[]; name: string; onDownload: (s: D.AssStyle) => void; onClose: () => void }) {
  const [st, setSt] = useState<D.AssStyle>(() => {
    try { const s = localStorage.getItem(ASS_KEY); if (s) return { ...D.defaultAss(), ...JSON.parse(s) }; } catch { /* private mode */ }
    return D.defaultAss();
  });
  const set = (p: Partial<D.AssStyle>) => setSt((s) => ({ ...s, ...p }));
  const go = () => { try { localStorage.setItem(ASS_KEY, JSON.stringify(st)); } catch { /* ignore */ } onDownload(st); };
  const [W, H] = D.FRAMES[st.frame];
  const sample = caps.find((c) => c.words.length >= 2) ?? caps[0];
  const words = (sample?.words.map((w) => w.t) ?? ["Your", "subtitles,", "sorted."]).map((t) => (st.upper ? t.toUpperCase() : t));
  const lit = Math.min(1, words.length - 1);
  const scale = 300 / Math.max(W, H);
  const long = caps.some((c) => c.words.length > 4);
  return (
    <Modal title={`Karaoke ASS: ${name}`} onClose={onClose}>
      <p className="muted small">Each word lights up as it's spoken. Plays in VLC, mpv and Aegisub, and ffmpeg can burn it into
        a video. Premiere, CapCut and YouTube don't read ASS karaoke.{long ? " Tip: a 1 to 3 word version looks best for Reels and Shorts." : ""}</p>
      <div className="ass-grid">
        <div className="ass-preview" style={{ aspectRatio: `${W} / ${H}`, justifyContent: st.position === "top" ? "flex-start" : st.position === "middle" ? "center" : "flex-end",
          paddingBottom: st.position === "lower" ? "25%" : st.position === "bottom" ? "7%" : 0, paddingTop: st.position === "top" ? "7%" : 0 }}>
          <span style={{ fontFamily: st.font, fontSize: st.size * scale * 1.1, fontWeight: st.bold ? 800 : 400, color: st.text,
            WebkitTextStroke: `${Math.max(0.5, st.outlineWidth * scale)}px ${st.outline}`, paintOrder: "stroke fill" }}>
            {words.map((w, i) => <span key={i} style={{ color: st.mode === "fill" ? (i <= lit ? st.highlight : st.text) : i === lit ? st.highlight : st.text }}>{w}{i < words.length - 1 ? " " : ""}</span>)}
          </span>
        </div>
        <div className="ass-form">
          <label className="field"><span>Frame</span>
            <select value={st.frame} onChange={(e) => { const f = e.target.value as D.AssStyle["frame"]; set({ frame: f, size: D.defaultAss(f).size, position: D.defaultAss(f).position }); }}>
              <option value="9:16">Vertical 9:16 (Reels, Shorts)</option><option value="16:9">Landscape 16:9</option><option value="1:1">Square 1:1</option>
            </select></label>
          <label className="field"><span>Highlight</span>
            <select value={st.mode} onChange={(e) => set({ mode: e.target.value as D.AssStyle["mode"] })}>
              <option value="word">Only the word being spoken</option><option value="fill">Words stay lit once spoken</option>
            </select></label>
          <label className="field"><span>Position</span>
            <select value={st.position} onChange={(e) => set({ position: e.target.value as D.AssStyle["position"] })}>
              <option value="lower">Lower third</option><option value="bottom">Bottom</option><option value="middle">Middle</option><option value="top">Top</option>
            </select></label>
          <label className="field"><span>Font</span>
            <select value={st.font} onChange={(e) => set({ font: e.target.value })}>
              {["Arial", "Helvetica", "Montserrat", "Poppins", "Roboto", "Impact", "Verdana"].map((f) => <option key={f}>{f}</option>)}
            </select></label>
          <label className="field"><span>Size: {st.size}</span>
            <input type="range" min={28} max={160} value={st.size} onChange={(e) => set({ size: +e.target.value })} /></label>
          <div className="colours">
            <label>Text <input type="color" value={st.text} onChange={(e) => set({ text: e.target.value })} /></label>
            <label>Highlight <input type="color" value={st.highlight} onChange={(e) => set({ highlight: e.target.value })} /></label>
            <label>Outline <input type="color" value={st.outline} onChange={(e) => set({ outline: e.target.value })} /></label>
          </div>
          <label className="field"><span>Outline: {st.outlineWidth}</span>
            <input type="range" min={0} max={10} value={st.outlineWidth} onChange={(e) => set({ outlineWidth: +e.target.value })} /></label>
          <div className="checks">
            <label><input type="checkbox" checked={st.bold} onChange={(e) => set({ bold: e.target.checked })} /> Bold</label>
            <label><input type="checkbox" checked={st.upper} onChange={(e) => set({ upper: e.target.checked })} /> ALL CAPS</label>
          </div>
        </div>
      </div>
      <p className="muted small">The font must be installed on the computer that plays or burns the file.</p>
      <div className="actions"><button className="primary" onClick={go}>Download .ass</button><button onClick={onClose}>Cancel</button></div>
    </Modal>
  );
}

// ---------------------------------------------------------------------------- shortcuts
const SHORTCUTS: [string, string][] = [
  ["Space, K", "Play or pause"], ["← →", "Back or forward 1 second"], ["Shift + ← →, J, L", "Back or forward 5 seconds"],
  ["↑ ↓", "Previous or next line"], ["P", "Play the selected line"], ["Enter", "Edit the selected line's text"],
  ["Esc", "Stop editing text, clear selection"], ["[  ]", "Set start or end to the playhead"], ["S", "Split the line at the playhead"],
  ["M", "Join with the next line"], ["N", "Add a line after"], ["Delete", "Delete the selected line"], ["+, −", "Zoom the timeline in or out"],
  ["Ctrl/Cmd + Z", "Undo"], ["Shift + Ctrl/Cmd + Z", "Redo"], ["Ctrl/Cmd + S", "Save"],
  ["Drag on timeline", "Scrub the audio"], ["Drag a line's edge", "Change its start or end"], ["Alt + drag a line", "Move the whole line"],
];
function Shortcuts({ onClose }: { onClose: () => void }) {
  return (
    <div className="modal-bg" onClick={onClose}>
      <div className="modal" role="dialog" aria-modal="true" aria-label="Keyboard shortcuts" onClick={(e) => e.stopPropagation()}>
        <div className="panel-head"><h2>Keyboard shortcuts</h2><button className="icon" onClick={onClose} aria-label="Close" autoFocus>✕</button></div>
        <p className="muted small">Shortcuts act on the selected line, or the line under the playhead if none is selected.</p>
        <dl className="keys">{SHORTCUTS.map(([k, d]) => (
          <div key={k}><dt>{k.split(/(?: (\+) |(,) )/).filter(Boolean).map((t, i) => (t === "+" || t === "," ? <span key={i}>{t === "+" ? "+" : "or"}</span>
            : t.startsWith("Drag") || t.includes("drag") ? <span key={i}>{t}</span> : <kbd key={i}>{t}</kbd>))}</dt><dd>{d}</dd></div>
        ))}</dl>
      </div>
    </div>
  );
}

// ---------------------------------------------------------------------------- seek bar
function SeekBar({ total, time, cues, onSeek }: { total: number; time: number; cues: Cue[]; onSeek: (t: number) => void }) {
  const el = useRef<HTMLDivElement>(null);
  const [hover, setHover] = useState<number | null>(null);
  const at = (x: number) => { const r = el.current!.getBoundingClientRect(); return Math.max(0, Math.min(1, (x - r.left) / r.width)) * total; };
  function down(e: React.PointerEvent) {
    if (!total) return;
    onSeek(at(e.clientX));
    const t = e.currentTarget as HTMLElement; capture(t, e.pointerId);
    const move = (m: PointerEvent) => onSeek(at(m.clientX));
    const up = () => { t.removeEventListener("pointermove", move); t.removeEventListener("pointerup", up); };
    t.addEventListener("pointermove", move); t.addEventListener("pointerup", up);
  }
  const pct = (t: number) => `${total ? (t / total) * 100 : 0}%`;
  return (
    <div className="seek" ref={el} onPointerDown={down} onPointerMove={(e) => total && setHover(at(e.clientX))} onPointerLeave={() => setHover(null)}
      role="slider" aria-label="Seek" aria-valuemin={0} aria-valuemax={Math.round(total)} aria-valuenow={Math.round(time)} aria-valuetext={fmt(time)} tabIndex={-1}>
      <div className="seek-track">
        {cues.map((c) => <span key={c.id} className="seek-cue" style={{ left: pct(c.start), width: pct(c.end - c.start) }} />)}
        <span className="seek-fill" style={{ width: pct(time) }} />
      </div>
      <span className="seek-thumb" style={{ left: pct(time) }} />
      {hover != null && <span className="seek-tip" style={{ left: pct(hover) }}>{fmt(hover)}</span>}
    </div>
  );
}

// ---------------------------------------------------------------------------- line list row
type RowProps = {
  cue: Cue; n: number; isLast: boolean; active: boolean; selected: boolean; follow: boolean;
  onSelect: (id: number) => void; onPlay: (id: number) => void;
  onTimes: (id: number, s: number, e: number) => void; onText: (id: number, t: string) => void;
  onRemove: (id: number) => void; onAdd: (id: number) => void; onMerge: (id: number) => void; onSplit: (id: number) => void;
  timeRef: React.MutableRefObject<number>; readOnly: boolean;
};
const CueRow = memo(function CueRow(p: RowProps) {
  const el = useRef<HTMLLIElement>(null);
  const { cue: c } = p;
  useEffect(() => { if (p.follow) el.current?.scrollIntoView({ block: "nearest", behavior: "smooth" }); }, [p.follow]);
  useEffect(() => { if (p.selected && !p.follow) el.current?.scrollIntoView({ block: "nearest" }); }, [p.selected]); // eslint-disable-line
  return (
    <li ref={el} data-cue={c.id} className={`line ${p.active ? "active" : ""} ${p.selected ? "sel" : ""} ${c.text.trim() ? "" : "empty"}`}
      onFocus={() => p.onSelect(c.id)} onClick={() => p.onSelect(c.id)}>
      <button className="n" onClick={(e) => { e.stopPropagation(); p.onPlay(c.id); }} title="Play this line (P)" aria-label={`Play line ${p.n}`}>
        <span className="n-num">{p.n}</span>
        <svg className="n-play" viewBox="0 0 24 24" width="12" height="12" aria-hidden><path d="M8 5v14l11-7z" fill="currentColor" /></svg>
      </button>
      <span className="times">
        <TimeInput readOnly={p.readOnly} label="Start" value={c.start} onChange={(v) => p.onTimes(c.id, v, c.end)} onUseNow={() => p.onTimes(c.id, p.timeRef.current, c.end)} />
        <TimeInput readOnly={p.readOnly} label="End" value={c.end} onChange={(v) => p.onTimes(c.id, c.start, v)} onUseNow={() => p.onTimes(c.id, c.start, p.timeRef.current)} />
        <span className="len muted">{(c.end - c.start).toFixed(1)}s</span>
      </span>
      <AutoText readOnly={p.readOnly} value={c.text} onCommit={(t) => p.onText(c.id, t)} label={`Line ${p.n} text`} />
      {!p.readOnly && <span className="line-tools">
        <Tool label="Split at playhead (S)" onClick={() => p.onSplit(c.id)} d="M12 3v18M5 8l-3 4 3 4M19 8l3 4-3 4" />
        {!p.isLast && <Tool label="Join with next line (M)" onClick={() => p.onMerge(c.id)} d="M12 4v7m0 0-3-3m3 3 3-3M12 20v-7m0 0-3 3m3-3 3 3M4 12h16" />}
        <Tool label="Add a line after (N)" onClick={() => p.onAdd(c.id)} d="M12 5v14M5 12h14" />
        <Tool label="Delete line (Delete)" onClick={() => p.onRemove(c.id)} d="M5 7h14M10 7V4h4v3M7 7l1 13h8l1-13" danger />
      </span>}
    </li>
  );
});

function Tool({ label, onClick, d, danger }: { label: string; onClick: () => void; d: string; danger?: boolean }) {
  return (
    <button className={`tool ${danger ? "danger" : ""}`} title={label} aria-label={label}
      onClick={(e) => { e.stopPropagation(); onClick(); }}>
      <svg viewBox="0 0 24 24" width="15" height="15" aria-hidden><path d={d} fill="none" stroke="currentColor" strokeWidth="1.8"
        strokeLinecap="round" strokeLinejoin="round" /></svg>
    </button>
  );
}

function TimeInput({ label, value, onChange, onUseNow, readOnly }: { readOnly: boolean; label: string; value: number; onChange: (v: number) => void; onUseNow: () => void }) {
  const [txt, setTxt] = useState(fmt(value));
  const [bad, setBad] = useState(false);
  useEffect(() => { setTxt(fmt(value)); setBad(false); }, [value]);
  const commit = () => {
    const v = parseTime(txt);
    if (isNaN(v)) { setBad(true); return; }
    if (Math.abs(v - value) > 0.004) onChange(v); else setTxt(fmt(value));
  };
  return (
    <span className={`tin ${bad ? "bad" : ""}`}>
      <input aria-label={`${label} time`} readOnly={readOnly} value={txt} inputMode="decimal" spellCheck={false}
        onChange={(e) => { setTxt(e.target.value); setBad(false); }} onBlur={commit}
        onKeyDown={(e) => {
          if (e.key === "Enter") { e.currentTarget.blur(); }
          if (e.key === "Escape") { setTxt(fmt(value)); setBad(false); }
          if (e.key === "ArrowUp" || e.key === "ArrowDown") { e.preventDefault(); if (!readOnly) onChange(value + (e.key === "ArrowUp" ? 1 : -1) * (e.shiftKey ? 1 : 0.1)); }
        }} />
      {!readOnly && <button className="now" onClick={(e) => { e.stopPropagation(); onUseNow(); }} title={`Set ${label.toLowerCase()} to the playhead (${label === "Start" ? "[" : "]"})`}
        aria-label={`Set ${label.toLowerCase()} to the playhead`}>
        <svg viewBox="0 0 24 24" width="12" height="12" aria-hidden><path d="M12 3v18M8 3h8" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" /></svg>
      </button>}
    </span>
  );
}

/** Typing stays local; the words update when you leave the line (so word ids and timings don't churn per keystroke). */
function AutoText({ value, onCommit, label, readOnly }: { readOnly: boolean; value: string; onCommit: (v: string) => void; label: string }) {
  const el = useRef<HTMLTextAreaElement>(null);
  const [txt, setTxt] = useState(value);
  const focused = useRef(false);
  useEffect(() => { if (!focused.current) setTxt(value); }, [value]);
  useLayoutEffect(() => { const t = el.current; if (t) { t.style.height = "0"; t.style.height = t.scrollHeight + "px"; } }, [txt]);
  return <textarea ref={el} rows={1} readOnly={readOnly} value={txt} aria-label={label} placeholder="Type what's said" spellCheck
    onFocus={() => { focused.current = true; }}
    onChange={(e) => setTxt(e.target.value.replace(/\n/g, " "))}
    onBlur={() => { focused.current = false; if (txt.trim() !== value.trim()) onCommit(txt); }} />;
}

// ---------------------------------------------------------------------------- timeline
type TLProps = {
  cues: Cue[]; time: number; total: number; peaks: Float32Array | null; view: number; t0: number; sel: number | null;
  setT0: (t: number) => void; zoom: (v: number, around?: number) => void; onSeek: (t: number) => void; onSelect: (id: number) => void;
  onTimes: (id: number, s: number, e: number, record?: boolean) => void;
  onShift: (id: number, dt: number, record?: boolean) => void; readOnly: boolean;
};
function Timeline(p: TLProps) {
  const box = useRef<HTMLDivElement>(null);
  const canvas = useRef<HTMLCanvasElement>(null);
  const [w, setW] = useState(800);
  const H = 92;
  const pps = w / p.view; // pixels per second
  const live = useRef(p); live.current = p;

  useLayoutEffect(() => {
    const ro = new ResizeObserver(([e]) => setW(Math.max(200, e.contentRect.width)));
    if (box.current) ro.observe(box.current);
    return () => ro.disconnect();
  }, []);

  // waveform for the visible window only
  useEffect(() => {
    const cv = canvas.current; if (!cv) return;
    const dpr = devicePixelRatio || 1;
    cv.width = w * dpr; cv.height = H * dpr;
    const g = cv.getContext("2d")!; g.scale(dpr, dpr); g.clearRect(0, 0, w, H);
    const pk = p.peaks; const mid = H / 2;
    g.fillStyle = "#5b6275";
    if (!pk) { g.fillRect(0, mid - 0.5, Math.min(w, (p.total - p.t0) * pps), 1); return; }
    for (let x = 0; x < w; x += 2) {
      const a = Math.floor((p.t0 + x / pps) * PEAKS_PER_SEC), b = Math.max(a + 1, Math.floor((p.t0 + (x + 2) / pps) * PEAKS_PER_SEC));
      let m = 0; for (let i = a; i < b && i < pk.length; i++) if (pk[i] > m) m = pk[i];
      const h = Math.max(1, m * (H - 12));
      g.fillRect(x, mid - h / 2, 1.4, h);
    }
  }, [p.peaks, p.t0, p.total, pps, w]);

  // wheel or trackpad: scroll sideways; ctrl/cmd + wheel (or pinch) zooms around the pointer
  useEffect(() => {
    const el = box.current!;
    const on = (e: WheelEvent) => {
      const q = live.current, x = e.clientX - el.getBoundingClientRect().left;
      if (e.ctrlKey || e.metaKey) { e.preventDefault(); q.zoom(q.view * Math.exp(e.deltaY * 0.01), q.t0 + (x / el.clientWidth) * q.view); }
      else if (Math.abs(e.deltaX) > Math.abs(e.deltaY) || e.shiftKey) {
        e.preventDefault(); q.setT0(q.t0 + ((e.shiftKey ? e.deltaY : e.deltaX) * q.view) / el.clientWidth);
      }
    };
    el.addEventListener("wheel", on, { passive: false });
    return () => el.removeEventListener("wheel", on);
  }, []);

  // press and drag anywhere (except a line's edges, or with Alt held) scrubs the playhead
  function scrub(e: React.PointerEvent) {
    const el = box.current!, r = el.getBoundingClientRect();
    const at = (x: number) => Math.max(0, Math.min(live.current.total, live.current.t0 + (x - r.left) / pps));
    p.onSeek(at(e.clientX));
    capture(el, e.pointerId);
    const move = (m: PointerEvent) => p.onSeek(at(m.clientX));
    const up = () => { el.removeEventListener("pointermove", move); el.removeEventListener("pointerup", up); };
    el.addEventListener("pointermove", move); el.addEventListener("pointerup", up);
  }

  function onBlkDown(e: React.PointerEvent, c: Cue, mode: "move" | "start" | "end") {
    e.stopPropagation(); p.onSelect(c.id);
    if (p.readOnly || (mode === "move" && !e.altKey)) { scrub(e); return; }
    const x0 = e.clientX; let first = true;
    const el = e.currentTarget as HTMLElement; capture(el, e.pointerId);
    const move = (m: PointerEvent) => {
      if (first && Math.abs(m.clientX - x0) < 2) return;
      const dt = (m.clientX - x0) / pps;
      if (mode === "move") { // move every word in the line; stops at the neighbours
        const cur = live.current.cues.find((x) => x.id === c.id);
        if (cur) p.onShift(c.id, c.start + dt - cur.start, first);
      } else p.onTimes(c.id, mode === "start" ? c.start + dt : c.start, mode === "end" ? c.end + dt : c.end, first);
      first = false;
    };
    const up = () => { el.removeEventListener("pointermove", move); el.removeEventListener("pointerup", up); };
    el.addEventListener("pointermove", move); el.addEventListener("pointerup", up);
  }

  const step = [1, 2, 5, 10, 15, 30, 60, 120].find((s) => s * pps >= 80) ?? 300;
  const ticks: number[] = [];
  for (let t = Math.ceil(p.t0 / step) * step; t <= Math.min(p.total, p.t0 + p.view); t += step) ticks.push(t);
  const vis = p.cues.filter((c) => c.end >= p.t0 && c.start <= p.t0 + p.view);
  const ph = (p.time - p.t0) * pps;
  const endX = (p.total - p.t0) * pps;

  return (
    <div className="ed-timeline">
      <div className="tl" ref={box} onPointerDown={scrub}>
        <div className="ruler">{ticks.map((t) => <span key={t} style={{ left: (t - p.t0) * pps }}>{clockShort(t)}</span>)}</div>
        <canvas ref={canvas} style={{ width: w, height: H }} />
        {endX < w && <span className="tl-end" style={{ left: Math.max(0, endX) }} />}
        {vis.map((c) => (
          <div key={c.id} className={`blk ${p.sel === c.id ? "sel" : ""} ${c.start <= p.time && p.time < c.end ? "on" : ""}`}
            style={{ left: (c.start - p.t0) * pps, width: Math.max(6, (c.end - c.start) * pps) }}
            onPointerDown={(e) => onBlkDown(e, c, "move")} title={`${c.text}\nDrag edges to retime. Alt + drag to move.`}>
            <span className="h l" onPointerDown={(e) => onBlkDown(e, c, "start")} />
            <span className="blk-text">{c.text}</span>
            <span className="h r" onPointerDown={(e) => onBlkDown(e, c, "end")} />
          </div>
        ))}
        {ph >= 0 && ph <= w && <i className="tl-head" style={{ left: ph }} />}
      </div>
      <Overview total={p.total} t0={p.t0} view={p.view} time={p.time} cues={p.cues} setT0={p.setT0} />
    </div>
  );
}

/** Whole-file strip under the timeline: the box is the part shown above; drag it to move the view. */
function Overview({ total, t0, view, time, cues, setT0 }: { total: number; t0: number; view: number; time: number; cues: Cue[]; setT0: (t: number) => void }) {
  const el = useRef<HTMLDivElement>(null);
  if (!total) return null;
  const pct = (t: number) => `${Math.max(0, Math.min(100, (t / total) * 100))}%`;
  function down(e: React.PointerEvent) {
    const r = el.current!.getBoundingClientRect();
    const at = (x: number) => setT0(((x - r.left) / r.width) * total - view / 2);
    at(e.clientX);
    const t = e.currentTarget as HTMLElement; capture(t, e.pointerId);
    const move = (m: PointerEvent) => at(m.clientX);
    const up = () => { t.removeEventListener("pointermove", move); t.removeEventListener("pointerup", up); };
    t.addEventListener("pointermove", move); t.addEventListener("pointerup", up);
  }
  const w = Math.min(view, total);
  return (
    <div className="overview" ref={el} onPointerDown={down} aria-hidden>
      {cues.map((c) => <span key={c.id} className="ov-cue" style={{ left: pct(c.start), width: pct(c.end - c.start) }} />)}
      <span className="ov-win" style={{ left: pct(Math.min(t0, total - w)), width: pct(w) }} />
      <span className="ov-head" style={{ left: pct(time) }} />
    </div>
  );
}

// ---------------------------------------------------------------------------- helpers
const capture = (el: HTMLElement, id: number) => { try { el.setPointerCapture(id); } catch { /* synthetic or ended pointer */ } };
const round2 = (x: number) => Math.round(x * 100) / 100;
const clockShort = (s: number) => `${Math.floor(s / 60)}:${String(Math.floor(s % 60)).padStart(2, "0")}`;

/** Loudest sample per 10 ms, decoded at 8 kHz so a 1-hour file stays around 100 MB while decoding. */
async function computePeaks(blob: Blob) {
  const ctx = new OfflineAudioContext(1, 1, 8000);
  const buf = await ctx.decodeAudioData(await blob.arrayBuffer());
  const d = buf.getChannelData(0), per = buf.sampleRate / PEAKS_PER_SEC, n = Math.ceil(d.length / per);
  const out = new Float32Array(n);
  let top = 0;
  for (let i = 0; i < n; i++) {
    let m = 0; const end = Math.min(d.length, (i + 1) * per);
    for (let j = Math.floor(i * per); j < end; j++) { const v = d[j] < 0 ? -d[j] : d[j]; if (v > m) m = v; }
    out[i] = m; if (m > top) top = m;
  }
  if (top > 0) for (let i = 0; i < n; i++) out[i] = Math.min(1, out[i] / (top * 0.9));
  return out;
}
