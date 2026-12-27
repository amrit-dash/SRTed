import { useEffect, useMemo, useRef, useState } from "react";
import { User } from "firebase/auth";
import { collection, doc, limit, onSnapshot, orderBy, query, where } from "firebase/firestore";
import { getBlob, ref, uploadBytesResumable } from "firebase/storage";
import { call, db, Job, LANGS, MODEL_FALLBACK, ModelInfo, ModelSettings, Output, OUTPUTS, storage } from "./firebase";
import { link } from "./nav";
import { Access, keyInUse, Profile, startingPrefs } from "./profile";
import { captions, Doc, toSrt } from "./doc";
import { roleOf, ShareDialog, ShareIcon, shareJob } from "./Share";

const TYPES: Record<string, string> = {
  wav: "audio/wav", mp3: "audio/mpeg", m4a: "audio/mp4", m4b: "audio/mp4", aac: "audio/aac", ogg: "audio/ogg",
  opus: "audio/ogg", flac: "audio/flac", mp4: "video/mp4", mov: "video/quicktime", mkv: "video/x-matroska",
  webm: "video/webm",
};
const ACCEPT = Object.keys(TYPES).map((x) => "." + x).join(",");
type CreateReq = { storagePath: string; fileName: string; output: Output; language: string; sttModel: string; translateModel: string; pauseSplit: number };
const createJob = call<CreateReq, { jobId: string }>("createJob");
const deleteJob = call<{ jobId: string }, { deleted: boolean }>("deleteJob");

export function useModels() {
  const [m, setM] = useState<ModelSettings>(MODEL_FALLBACK);
  useEffect(() => {
    if (import.meta.env.DEV && location.search.includes("preview")) return setM(DEMO_MODELS); // local screenshots only
    return onSnapshot(doc(db, "settings", "models"), (s) => s.exists() && setM(s.data() as ModelSettings));
  }, []);
  return m;
}

export const langName = (id?: string) => LANGS.find(([x]) => x === id)?.[1] ?? id ?? "";

/** The steps a job runs, in order, with the model each one uses. lo/hi = the worker's progress range for the step. */
type Step = { id: string; label: string; model: string; lo: number; hi: number };
export function stepsFor(output: Output, stt: string, tr: string, lang?: string): Step[] {
  const s: Step[] = [
    { id: "preparing", label: "Read audio", model: "ffmpeg", lo: 0, hi: 3 },
    { id: "transcribing", label: "Speech to text", model: stt, lo: 3, hi: 60 },
    { id: "aligning", label: "Timing", model: "MMS aligner", lo: 60, hi: 75 },
    { id: "verifying", label: "Check", model: stt, lo: 75, hi: 92 },
  ];
  if (output === "english") s.push({ id: "converting", label: "Translate", model: tr, lo: 92, hi: 99 });
  if (output === "native") s.push({ id: "converting", label: "Script", model: `Sarvam transliterate`, lo: 92, hi: 99 });
  return s;
}

/** Path of the browser-edited copy next to the original SRT. */
export const editedPath = (job: Job) => `outputs/${job.uid}/${job.id}/edited.srt`;

export async function downloadSrt(job: Job) {
  let text: string;
  try { // the word document (with every edit) wins, then an older edited SRT, then the original
    const d = JSON.parse(await (await getBlob(ref(storage, `outputs/${job.uid}/${job.id}/doc.json`))).text()) as Doc;
    text = toSrt(captions(d, "sentences"));
  } catch {
    try { text = await (await getBlob(ref(storage, editedPath(job)))).text(); }
    catch { text = await (await getBlob(ref(storage, job.outputPath!))).text(); }
  }
  saveBlob(new Blob([text], { type: "application/x-subrip" }), job.outputPath!.split("/").pop()!);
}
export function saveBlob(blob: Blob, name: string) {
  const a = document.createElement("a");
  a.href = URL.createObjectURL(blob);
  a.download = name;
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 1000);
}

/** Files other people shared with this account, live. null while loading. */
function useShared(user: User) {
  const [shared, setShared] = useState<Job[] | null>(null);
  const [err, setErr] = useState("");
  useEffect(() => {
    if (import.meta.env.DEV && user.uid === "preview") return setShared(DEMO_SHARED); // local screenshots only
    const q = query(collection(db, "jobs"), where("sharedWith", "array-contains", user.email!.toLowerCase()), orderBy("createdAt", "desc"), limit(50));
    return onSnapshot(q, (s) => setShared(s.docs.map((d) => ({ id: d.id, ...d.data() }) as Job)), (e) => { setErr(e.message); setShared([]); });
  }, [user.uid, user.email]);
  return { shared, err };
}

function SharedList({ jobs, user }: { jobs: Job[]; user: User }) {
  return (
    <>
      <div className="queue-head"><h1 className="pane-title">Shared with you</h1><span className="muted small">{jobs.length} total</span></div>
      <ul className="jobs">{jobs.map((j) => <JobRow key={j.id} job={j} user={user} />)}</ul>
    </>
  );
}

export default function Home({ user, access, profile }: { user: User; access: Access; profile: Profile }) {
  const { shared, err } = useShared(user);
  if (access.approved) return <Workspace user={user} access={access} profile={profile} shared={shared ?? []} sharedErr={err} />;
  // No upload rights: only what's been shared with them.
  if (shared === null) return <div className="card skeleton" aria-busy="true"><div /><div /><div /></div>;
  if (!shared.length) return (
    <section className="card notice"><h2>Nothing shared with you yet</h2>
      <p className="muted">You're signed in as {user.email}. Ask the person to share their file with this exact email and it
        appears here. To upload your own files, ask the admin to approve you, then reload.</p>
      {err && <p className="error small">{err}</p>}</section>
  );
  return <section className="queue only-shared"><SharedList jobs={shared} user={user} /></section>;
}

type WorkspaceProps = { user: User; access: Access; profile: Profile; shared: Job[]; sharedErr: string };
function Workspace({ user, access, profile, shared, sharedErr }: WorkspaceProps) {
  const start0 = startingPrefs(profile.prefs); // the person's defaults; anything changed below is for this file only
  const keySource = keyInUse(access, profile);
  const [file, setFile] = useState<File | null>(null);
  const [output, setOutput] = useState<Output>(start0.output);
  const [lang, setLang] = useState(start0.language);
  const [upload, setUpload] = useState<number | null>(null);
  const [err, setErr] = useState("");
  const [jobs, setJobs] = useState<Job[] | null>(null);
  const [drag, setDrag] = useState(false);
  const models = useModels();
  const [stt, setStt] = useState<string | null>(null);
  const [tr, setTr] = useState<string | null>(null);
  const [splitOn, setSplitOn] = useState(start0.pauseSplit > 0);
  const [pause, setPause] = useState(start0.pauseSplit || 0.6);
  const input = useRef<HTMLInputElement>(null);
  const picker = useRef<HTMLDetailsElement>(null);
  const works = (list: ModelInfo[], id: string | null) => (list.some((m) => m.id === id && m.available) ? id : null);
  const sttModel = stt ?? works(models.stt, start0.stt) ?? models.defaults.stt;
  const trModel = tr ?? works(models.translate, start0.translate) ?? models.defaults.translate;
  const chosen = OUTPUTS.find((o) => o.id === output)!;

  useEffect(() => {
    if (import.meta.env.DEV && user.uid === "preview") return setJobs(DEMO_JOBS); // local screenshots only
    const q = query(collection(db, "jobs"), where("uid", "==", user.uid), orderBy("createdAt", "desc"), limit(25));
    return onSnapshot(q, (s) => setJobs(s.docs.map((d) => ({ id: d.id, ...d.data() }) as Job)), (e) => setErr(e.message));
  }, [user.uid]);

  function pick(f?: File | null) {
    setErr("");
    if (!f) return;
    const ext = f.name.split(".").pop()?.toLowerCase() ?? "";
    if (!TYPES[ext]) return setErr(`.${ext} files aren't supported. Use one of: ${Object.keys(TYPES).join(", ")}.`);
    if (f.size > 2 * 1024 ** 3) return setErr("This file is over 2 GB. Export the audio only and upload that.");
    setFile(f);
  }

  async function start() {
    if (!file) return;
    setErr("");
    const ext = file.name.split(".").pop()!.toLowerCase();
    const path = `uploads/${user.uid}/${Date.now()}-${file.name.replace(/[^\w.\- ]/g, "_")}`;
    try {
      setUpload(0);
      const task = uploadBytesResumable(ref(storage, path), file, { contentType: TYPES[ext] });
      task.on("state_changed", (s) => setUpload(s.bytesTransferred / s.totalBytes));
      await task;
      await createJob({ storagePath: path, fileName: file.name, output, language: lang, sttModel, translateModel: trModel, pauseSplit: splitOn ? pause : 0 });
      setFile(null);
    } catch (e: any) {
      setErr(e?.message ?? String(e));
    } finally {
      setUpload(null);
    }
  }

  const steps = stepsFor(output, sttModel, trModel, lang);
  const running = jobs?.filter((j) => j.status !== "done" && j.status !== "error").length ?? 0;

  return (
    <div className="workspace">
      <aside className="composer" aria-label="New subtitles">
        <h1 className="pane-title">New subtitles</h1>

        <section className="cage">
          <h2 className="cage-title"><span className="num">1</span>File</h2>
          <div
            className={`drop ${drag ? "over" : ""} ${file ? "has" : ""}`}
            onClick={() => input.current?.click()}
            onDragOver={(e) => { e.preventDefault(); setDrag(true); }}
            onDragLeave={() => setDrag(false)}
            onDrop={(e) => { e.preventDefault(); setDrag(false); pick(e.dataTransfer.files[0]); }}
            role="button" tabIndex={0} aria-label="Choose a file"
            onKeyDown={(e) => (e.key === "Enter" || e.key === " ") && input.current?.click()}
          >
            <input ref={input} type="file" accept={ACCEPT} hidden onChange={(e) => pick(e.target.files?.[0])} />
            <span className="drop-icon" aria-hidden>
              <svg viewBox="0 0 24 24" width="20" height="20">
                <path d="M12 16V4m0 0-4.5 4.5M12 4l4.5 4.5M4 15v3a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2v-3" fill="none"
                  stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" />
              </svg>
            </span>
            {file ? (
              <span className="drop-text"><strong className="fname">{file.name}</strong>
                <span className="muted small">{mb(file.size)}. Click to choose a different file.</span></span>
            ) : (
              <span className="drop-text"><strong>Drop a video or audio file</strong>
                <span className="muted small">or click to browse. MP4, MOV, WAV, MP3, M4A, M4B and more, up to 2 GB.</span></span>
            )}
          </div>
        </section>

        <section className="cage">
          <details className="collapse" ref={picker}>
            <summary>
              <h2 className="cage-title"><span className="num">2</span>Subtitle text</h2>
              <span className="summary-pick">
                <span className="pick-name">{chosen.title}{output === "native" ? `, ${langName(lang)}` : ""}</span>
                <span className="chev" aria-hidden />
              </span>
            </summary>
            <fieldset className="outputs">
              <legend className="sr">Subtitle text</legend>
              {OUTPUTS.map((o) => (
                <label key={o.id} className={`opt ${output === o.id ? "on" : ""}`}>
                  <input type="radio" name="out" checked={output === o.id}
                    onChange={() => { setOutput(o.id); if (o.id !== "native" && picker.current) picker.current.open = false; }} />
                  <span className="radio" aria-hidden />
                  <span className="opt-body">
                    <span className="opt-title">{o.title}</span>
                    <span className="muted small">{o.hint}</span>
                  </span>
                </label>
              ))}
            </fieldset>
          </details>
          <div className="strip" aria-label="Example line"><span className="sub">{chosen.example}</span></div>
          {output === "native" && (
            <label className="field inline">
              <span>Script</span>
              <select value={lang} onChange={(e) => setLang(e.target.value)}>
                {LANGS.map(([id, name]) => <option key={id} value={id}>{name}</option>)}
              </select>
            </label>
          )}
        </section>

        <section className="cage">
          <h2 className="cage-title"><span className="num">3</span>Line breaks</h2>
          <label className="switch">
            <span className="switch-text">
              <span className="switch-title">Split at pauses</span>
              <span className="muted small">New line when the speaker stops, even mid-sentence</span>
            </span>
            <input type="checkbox" role="switch" checked={splitOn} onChange={(e) => setSplitOn(e.target.checked)} />
            <span className="knob" aria-hidden />
          </label>
          <div className={`pause ${splitOn ? "" : "off"}`}>
            <PauseDiagram pause={pause} />
            <div className="pause-row">
              <input type="range" min={0.3} max={2} step={0.1} value={pause} disabled={!splitOn}
                onChange={(e) => setPause(+e.target.value)} aria-label="Pause length that starts a new line" />
              <span className="pause-val">{pause.toFixed(1)}s</span>
            </div>
            <p className="muted small">{splitOn
              ? `A laugh, beat or silence of ${pause.toFixed(1)} seconds or more ends the line, even mid-sentence. ${pause <= 0.4 ? "Short: many quick lines." : pause >= 1.2 ? "Long: only big laughs and silences split lines." : "Good for comedy and talk."}`
              : "Lines only break at full stops, question marks and very long sentences."}</p>
          </div>
        </section>

        <section className="cage">
          <h2 className="cage-title"><span className="num">4</span>Models for this file</h2>
          <ol className="route">
            {steps.map((s) => (
              <li key={s.id}>
                <span className="route-dot" aria-hidden />
                <span className="route-label">{s.label}</span>
                {s.id === "transcribing" ? (
                  <ModelSelect label="Speech to text model" list={models.stt} value={sttModel} onChange={setStt} />
                ) : s.id === "converting" && output === "english" ? (
                  <ModelSelect label="Translation model" list={models.translate} value={trModel} onChange={setTr} />
                ) : (
                  <span className="route-model">{s.id === "verifying" ? `${s.model} again` : s.model}</span>
                )}
              </li>
            ))}
          </ol>
        </section>

        <div className="go">
          {!keySource && <p className="banner">Add your Sarvam API key before making subtitles. <a href="/settings" onClick={link}>Open Settings</a></p>}
          <button className="primary big wide" disabled={!file || upload !== null || !keySource} onClick={start}>
            {upload !== null ? `Uploading ${Math.round(upload * 100)}%` : "Generate SRT"}
          </button>
          {upload !== null && <div className="bar"><div style={{ width: `${upload * 100}%` }} /></div>}
          {keySource && <p className="muted small">Uses {keySource === "own" ? <>your Sarvam key ending in {profile.key!.last4}</> : "the admin's Sarvam key"}. <a href="/settings" onClick={link}>Change</a></p>}
          <p className="muted small">The original file is deleted once the SRT is ready. A small audio copy stays 30 days so you
            can edit the subtitles.</p>
          {err && <p className="error small" role="alert">{err}</p>}
        </div>
      </aside>

      <section className="queue" aria-label="Your subtitles">
        <div className="queue-head">
          <h1 className="pane-title">Your subtitles</h1>
          {jobs && jobs.length > 0 && (
            <span className="muted small">{running > 0 ? `${running} in progress, ` : ""}{jobs.length} total</span>
          )}
        </div>
        {jobs === null ? <div className="card skeleton"><div /><div /><div /></div>
          : jobs.length === 0 ? <Empty />
          : <ul className="jobs">{jobs.map((j) => <JobRow key={j.id} job={j} user={user} />)}</ul>}
        {sharedErr && <p className="error small" role="alert">Couldn't load files shared with you: {sharedErr}</p>}
        {shared.length > 0 && <div className="shared-block"><SharedList jobs={shared} user={user} /></div>}
      </section>
    </div>
  );
}

/** Two spoken phrases with a gap between them; the gap is drawn to scale against the chosen pause length. */
function PauseDiagram({ pause }: { pause: number }) {
  const gap = 1.0; // the example laugh is 1 second long
  const splits = gap >= pause;
  return (
    <div className="pdiag" aria-hidden>
      <div className="pd-row">
        <span className="pd-word" style={{ flex: 3 }} />
        <span className="pd-gap" style={{ flex: gap * 2.2 }}><span>laugh 1.0s</span></span>
        <span className="pd-word" style={{ flex: 2.4 }} />
      </div>
      <div className="pd-row subs">
        {splits ? <>
          <span className="pd-sub" style={{ flex: 3 }}>Line 1</span>
          <span style={{ flex: gap * 2.2 }} />
          <span className="pd-sub" style={{ flex: 2.4 }}>Line 2</span>
        </> : <span className="pd-sub" style={{ flex: 3 + gap * 2.2 + 2.4 }}>One line, shown through the laugh</span>}
      </div>
    </div>
  );
}

function Empty() {
  return (
    <div className="card empty">
      <div className="mini-screen" aria-hidden><span className="sub">Drop a set. Get it SRTed.</span></div>
      <p className="muted">Choose a file and press Generate SRT. Each file shows its progress and the model used at every step.
        When it's done you can play it back, fix lines and timing, and download.</p>
    </div>
  );
}

export function ModelSelect(p: {
  label: string; list: { id: string; available: boolean }[]; value: string; onChange: (v: string) => void; compact?: boolean;
}) {
  const ok = useMemo(() => p.list.filter((m) => m.available), [p.list]);
  return (
    <select className={p.compact === false ? "" : "compact"} aria-label={p.label} value={p.value} onChange={(e) => p.onChange(e.target.value)}>
      {ok.map((m) => <option key={m.id} value={m.id}>{m.id}</option>)}
    </select>
  );
}

/** The worker writes updatedAt every minute. If it goes quiet for 10 minutes, the worker was killed
 *  (for example it ran out of memory) and can't report that itself, so show the file as stopped. */
const STALL_MS = 10 * 60 * 1000;
function withStall(job: Job): Job {
  if (job.status === "done" || job.status === "error") return job;
  const beat = (job.updatedAt ?? job.startedAt ?? job.createdAt)?.toDate().getTime();
  if (!beat || Date.now() - beat < STALL_MS) return job;
  return { ...job, status: "error", error: "Processing stopped unexpectedly (the server ran out of memory or was restarted). Delete this file and upload it again." };
}

/** user: the person looking at the row (home page). showEmail: admin page, with full control over everyone's files. */
export function JobRow({ job: raw, showEmail, user }: { job: Job; showEmail?: boolean; user?: User }) {
  const job = withStall(raw);
  const role = user ? roleOf(job, user) : "owner";
  const mine = role === "owner";
  const [sharing, setSharing] = useState(false);
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const label = OUTPUTS.find((o) => o.id === job.output)?.title ?? job.output;
  const r = job.report;
  const active = job.status !== "done" && job.status !== "error";
  const steps = stepsFor(job.output, job.sttModel ?? "saaras:v3", job.translateModel ?? "mayura:v1", job.language);
  const p = job.status === "done" ? 100 : job.progress ?? 0;
  const cur = steps.findIndex((s) => s.id === job.stage);

  const [delErr, setDelErr] = useState("");
  const [deleting, setDeleting] = useState(false);
  async function download() {
    setBusy(true);
    try { await downloadSrt(job); } finally { setBusy(false); }
  }
  async function remove() {
    if (!confirm(`Delete "${job.fileName}"? This removes the subtitles, your edits and the audio copy. It can't be undone.`)) return;
    setDeleting(true); setDelErr("");
    try { await deleteJob({ jobId: job.id }); } // the list updates itself when the document goes
    catch (e: any) { setDelErr(e?.message ?? String(e)); setDeleting(false); }
  }
  async function leave() {
    if (!confirm(`Remove "${job.fileName}" from your list? ${job.email} can share it with you again.`)) return;
    setDeleting(true); setDelErr("");
    try { await shareJob({ jobId: job.id, email: user!.email!, role: null }); }
    catch (e: any) { setDelErr(e?.message ?? String(e)); setDeleting(false); }
  }
  const people = job.sharedWith?.length ?? 0;
  const share = mine && (
    <button className="icon ghost" onClick={() => setSharing(true)} title={people ? `Shared with ${people}` : "Share"} aria-label={`Share ${job.fileName}`}>
      <ShareIcon />
    </button>
  );
  const trash = !mine ? (
    <button className="icon ghost" onClick={leave} disabled={deleting} title="Remove from my list" aria-label={`Remove ${job.fileName} from my list`}>✕</button>
  ) : !active && (
    <button className="icon ghost" onClick={remove} disabled={deleting} title="Delete this file" aria-label={`Delete ${job.fileName}`}>
      <svg viewBox="0 0 24 24" width="17" height="17" aria-hidden><path d="M5 7h14M10 7V4h4v3M7 7l1 13h8l1-13M10 11v6M14 11v6" fill="none"
        stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" /></svg>
    </button>
  );

  return (
    <li className={`card job st-${job.status} ${deleting ? "going" : ""}`}>
      <div className="job-main">
        <div className="job-info">
          <strong className="fname">{job.fileName}</strong>
          <span className="muted small">
            {label}{job.output === "native" ? ` (${langName(job.language)})` : ""}
            {showEmail ? ` for ${job.email}` : ""}
            {!mine ? `, from ${job.email}, ${role === "edit" ? "can edit" : "view only"}` : ""}
            {job.createdAt ? `, ${ago(job.createdAt.toDate())}` : ""}
            {mine && people > 0 ? `, shared with ${people}` : ""}
          </span>
        </div>
        {job.status === "done" ? (
          <div className="job-actions">
            <a className="btn" href={`/edit/${job.id}`} onClick={link}>
              <svg viewBox="0 0 24 24" width="16" height="16" aria-hidden><path d="M4 20h4L19 9l-4-4L4 16v4zM14 6l4 4"
                fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinejoin="round" /></svg>
              {role === "view" ? "Play" : "Play and edit"}</a>
            <button className="primary" onClick={download} disabled={busy}>
              <svg viewBox="0 0 24 24" width="16" height="16" aria-hidden><path d="M12 4v11m0 0 4.5-4.5M12 15l-4.5-4.5M4 19h16"
                fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" /></svg>
              {busy ? "Downloading…" : "Download SRT"}</button>
            {share}{trash}
          </div>
        ) : job.status === "error" ? <div className="job-actions"><span className="badge bad">Failed</span>{trash}</div>
          : <span className="pct-big" aria-label={`${Math.round(p)} percent`}>{Math.round(p)}<small>%</small></span>}
      </div>

      <ol className={`track st-${job.status}`} aria-label="Steps and models">
        {steps.map((s, i) => {
          const f = job.status === "done" ? 1 : job.status === "error" ? (i < cur ? 1 : 0)
            : Math.max(0, Math.min(1, (p - s.lo) / (s.hi - s.lo)));
          const state = job.status === "error" && i === cur ? "fail" : f >= 1 ? "done" : active && i === Math.max(cur, 0) ? "now" : "todo";
          return (
            <li key={s.id} className={state}>
              <span className="seg"><span style={{ width: `${f * 100}%` }} /></span>
              <span className="seg-label">{s.label}</span>
              <span className="seg-model">{s.model}</span>
            </li>
          );
        })}
      </ol>

      {job.status === "error" && <p className="error small">{job.error}</p>}
      {delErr && <p className="error small" role="alert">{delErr}</p>}
      {sharing && <ShareDialog job={raw} onClose={() => setSharing(false)} />}
      {r && (
        <div className="report small">
          <span><b>{r.subtitles}</b> lines</span>
          <span><b>{clock(r.duration)}</b> long</span>
          {r.spot_check != null && <span title="Random lines re-transcribed at their exact times; how closely the words matched">
            <b>{Math.round(r.spot_check * 100)}%</b> timing match</span>}
          {r.pauseSplit != null && <span>{r.pauseSplit > 0 ? <>breaks at <b>{r.pauseSplit}s</b> pauses</> : "breaks at punctuation only"}</span>}
          {r.removed > 0 && <span><b>{r.removed}</b> stray line{r.removed > 1 ? "s" : ""} removed</span>}
          {r.review.length > 0 && (
            <button className="link" onClick={() => setOpen(!open)} aria-expanded={open}>
              {open ? "Hide" : "Show"} {r.review.length} line{r.review.length > 1 ? "s" : ""} to check
            </button>
          )}
        </div>
      )}
      {open && r && (
        <ul className="review">
          {r.review.map((x, i) => (
            <li key={i}>
              <span className="tc">{clock(x.start)}</span>
              <span>
                “{x.text}”{" "}
                {x.action === "removed" ? <span className="muted">was removed: {x.reason}.</span>
                  : <span className="muted">may be off. The audio around it sounds like: “{x.heard_around || x.heard_here || "unclear"}”</span>}
              </span>
            </li>
          ))}
        </ul>
      )}
    </li>
  );
}

const mb = (b: number) => (b > 1024 ** 3 ? `${(b / 1024 ** 3).toFixed(2)} GB` : `${(b / 1024 ** 2).toFixed(1)} MB`);
export function clock(s: number) {
  const m = Math.floor(s / 60);
  return `${m}:${String(Math.floor(s % 60)).padStart(2, "0")}`;
}
function ago(d: Date) {
  const s = (Date.now() - d.getTime()) / 1000;
  if (s < 60) return "just now";
  if (s < 3600) return `${Math.floor(s / 60)} min ago`;
  if (s < 86400) return `${Math.floor(s / 3600)} h ago`;
  return d.toLocaleDateString(undefined, { day: "numeric", month: "short" });
}

const ts = (minAgo: number) => ({ toDate: () => new Date(Date.now() - minAgo * 60000) });
const DEMO_JOBS: Job[] = import.meta.env.DEV ? [
  { id: "a", uid: "preview", email: "", fileName: "Tuesday set.wav", output: "hinglish", sttModel: "saaras:v3", status: "running", stage: "transcribing", progress: 34, createdAt: ts(1) },
  { id: "b", uid: "preview", email: "", fileName: "Standup set, Bengaluru.mp4", output: "english", sttModel: "saaras:v3", translateModel: "mayura:v1", status: "running", stage: "aligning", progress: 68, createdAt: ts(6) },
  { id: "c", uid: "preview", sharedWith: ["one@example.com", "two@example.com"], editors: ["one@example.com"], email: "", fileName: "Open mic, final cut.mp4", output: "hinglish", sttModel: "saaras:v3", status: "done", progress: 100, outputPath: "x", createdAt: ts(40),
    report: { subtitles: 247, duration: 690, on_screen: 410, checked: 31, removed: 1, spot_check: 0.96, pauseSplit: 0.6,
      review: [{ start: 312, text: "Kya hai?", action: "flag", heard_around: "Bhai! Really!" }] } },
  { id: "d", uid: "preview", email: "", fileName: "podcast-ep12.m4a", output: "native", language: "ta-IN", sttModel: "saarika:v2.5", status: "error", stage: "transcribing", error: "Sarvam rejected the API key.", createdAt: ts(300) },
] : [];
const DEMO_MODELS: ModelSettings = {
  stt: [{ id: "saarika:v2.5", available: true }, { id: "saaras:v3", available: true },
    { id: "saaras:v3-realtime", available: false, reason: "Invalid model 'saaras:v3-realtime'. Supported models: 'saarika:v2.5', 'saaras:v3', 'saaras:v4'." },
    { id: "saaras:v4", available: true }, { id: "saarika:v1", available: false, reason: "Model saarika:v1 is deprecated." }],
  translate: [{ id: "mayura:v1", available: true }, { id: "sarvam-translate:v1", available: false, reason: "source_language_code 'auto' is not supported for this model; pass a language code." }],
  defaults: { stt: "saaras:v3", translate: "mayura:v1" },
};
const DEMO_SHARED: Job[] = import.meta.env.DEV ? [
  { ...DEMO_JOBS[2], id: "s1", uid: "other", email: "friend@example.com", fileName: "Open mic, Lucknow.mp3", editors: ["preview@example.com"], sharedWith: ["preview@example.com"] },
  { ...DEMO_JOBS[2], id: "s2", uid: "other", email: "friend@example.com", fileName: "Podcast cut.mp3", sharedWith: ["preview@example.com"] },
] : [];
