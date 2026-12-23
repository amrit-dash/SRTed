import { useEffect, useState } from "react";
import { call, Job } from "./firebase";

export type Role = "owner" | "admin" | "edit" | "view";
type ShareReq = { jobId: string; email: string; role: "view" | "edit" | null };
export const shareJob = call<ShareReq, { ok: boolean }>("shareJob");

/** What this person can do with a file, or null if they have no access. Admins can open, edit and share any file. */
export function roleOf(job: Job, user: { uid: string; email?: string | null }, admin = false): Role | null {
  const e = user.email?.toLowerCase() ?? "";
  if (job.uid === user.uid) return "owner";
  if (admin) return "admin";
  if (job.editors?.includes(e)) return "edit";
  return job.sharedWith?.includes(e) ? "view" : null;
}

export function Modal({ title, onClose, children }: { title: string; onClose: () => void; children: React.ReactNode }) {
  useEffect(() => {
    const on = (e: KeyboardEvent) => { if (e.key === "Escape") onClose(); };
    addEventListener("keydown", on);
    return () => removeEventListener("keydown", on);
  }, [onClose]);
  return (
    <div className="modal-bg" onClick={onClose}>
      <div className="modal" role="dialog" aria-modal="true" aria-label={title} onClick={(e) => e.stopPropagation()}>
        <div className="panel-head"><h2>{title}</h2><button className="icon" onClick={onClose} aria-label="Close">✕</button></div>
        {children}
      </div>
    </div>
  );
}

export const ShareIcon = () => (
  <svg viewBox="0 0 24 24" width="17" height="17" aria-hidden><path d="M10 11a4 4 0 1 0 0-8 4 4 0 0 0 0 8zM3 20c0-3.5 3-6 7-6 1.4 0 2.7.3 3.8.9M18 14v6M15 17h6"
    fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" /></svg>
);

/** People list for one file. The job comes from a live listener, so the list updates itself after every change. */
export function ShareDialog({ job, onClose }: { job: Job; onClose: () => void }) {
  const [email, setEmail] = useState("");
  const [role, setRole] = useState<"edit" | "view">("edit");
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState("");
  const [added, setAdded] = useState("");
  const [copied, setCopied] = useState(false);
  const people = job.sharedWith ?? [];
  const url = `${location.origin}/edit/${job.id}`;

  async function set(who: string, r: "view" | "edit" | null) {
    setBusy(true); setErr("");
    try { await shareJob({ jobId: job.id, email: who, role: r }); return true; }
    catch (e: any) { setErr(e?.message ?? String(e)); return false; }
    finally { setBusy(false); }
  }
  async function add() {
    const who = email.trim().toLowerCase();
    setAdded("");
    if (await set(who, role)) { setEmail(""); setAdded(who); }
  }
  async function copy() {
    try { await navigator.clipboard.writeText(url); setCopied(true); setTimeout(() => setCopied(false), 2000); }
    catch { setErr(`Couldn't copy. The link is ${url}`); }
  }

  return (
    <Modal title="Share" onClose={onClose}>
      <p className="muted small">{job.fileName}</p>
      <form className="row share-add" onSubmit={(e) => { e.preventDefault(); add(); }}>
        <input type="email" required placeholder="name@gmail.com" value={email} onChange={(e) => setEmail(e.target.value)} aria-label="Google email to share with" autoFocus />
        <select value={role} onChange={(e) => setRole(e.target.value as "edit" | "view")} aria-label="Access">
          <option value="edit">Can edit</option><option value="view">Can view</option>
        </select>
        <button className="primary" disabled={!email.trim() || busy}>Share</button>
      </form>
      {err && <p className="error small" role="alert">{err}</p>}
      {added && !err && <p className="ok small" role="status">Shared with {added}. No email is sent, so copy the link and send it to them.</p>}
      <ul className="emails share-people">
        <li><span>{job.email}</span><span className="muted small">Owner</span></li>
        {people.map((p) => (
          <li key={p}>
            <span>{p}</span>
            <span className="share-acts">
              <select className="compact" value={job.editors?.includes(p) ? "edit" : "view"} disabled={busy} aria-label={`Access for ${p}`}
                onChange={(e) => set(p, e.target.value as "edit" | "view")}>
                <option value="edit">Can edit</option><option value="view">Can view</option>
              </select>
              <button className="link" disabled={busy} onClick={() => set(p, null)} aria-label={`Remove ${p}`}>Remove</button>
            </span>
          </li>
        ))}
      </ul>
      <p className="muted small">They sign in with that Google account and see only the files shared with them. Editors can fix text
        and timing. Viewers can play and download. Neither can delete or reshare this file. Site admins can open, edit and share any file.</p>
      <div className="actions"><button onClick={copy}>{copied ? "Copied" : "Copy link"}</button></div>
    </Modal>
  );
}
