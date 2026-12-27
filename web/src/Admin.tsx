import { useEffect, useState } from "react";
import { collection, limit, onSnapshot, orderBy, query } from "firebase/firestore";
import { call, db, Job } from "./firebase";
import { JobRow } from "./Home";
import { link } from "./nav";

type Config = {
  allowlist: string[];
  adminKeyUsers: string[]; // approved people who may run files on the admin key
  admins: string[];
};
const getConfig = call<void, Config>("adminGetConfig");
const setKeyAccess = call<{ email: string; allow: boolean }>("adminSetKeyAccess");
const setAccess = call<{ list: "allowlist" | "admins"; email: string; add: boolean }>("adminSetAccess");

export default function Admin() {
  const [cfg, setCfg] = useState<Config | null>(null);
  const [err, setErr] = useState("");
  const [jobs, setJobs] = useState<Job[]>([]);
  const [max, setMax] = useState(30);
  const reload = () => import.meta.env.DEV && location.search.includes("preview") ? Promise.resolve(setCfg(DEMO_CFG)) : getConfig().then(setCfg).catch((e) => setErr(e.message));

  useEffect(() => { reload(); }, []);
  useEffect(() => {
    if (import.meta.env.DEV && location.search.includes("preview")) return;
    const q = query(collection(db, "jobs"), orderBy("createdAt", "desc"), limit(max));
    return onSnapshot(q, (s) => setJobs(s.docs.map((d) => ({ id: d.id, ...d.data() }) as Job)), (e) => setErr(e.message));
  }, [max]);

  return (
    <div className="admin">
      <h1 className="pane-title">Admin</h1>
      <p className="muted">The admin key and models are in <a href="/settings" onClick={link}>Settings</a>.</p>
      {err && <p className="error">{err}</p>}
      <div className="admin-grid">
          {cfg ? <>
            <ListCard title="Approved people" hint="These Google accounts can upload files. They use their own Sarvam key unless you switch on the admin key for them."
              list="allowlist" emails={cfg.allowlist} keyUsers={cfg.adminKeyUsers} admins={cfg.admins} onChange={reload} />
            <ListCard title="Admins" hint="Admins can open, edit, share and delete everyone's files, change the admin key and models, and approve people. They can always use the admin key."
              list="admins" emails={cfg.admins} onChange={reload} />
          </> : <div className="card skeleton"><div /><div /></div>}
      </div>
      <section className="admin-jobs">
        <div className="queue-head"><h2 className="pane-title sm">Files from everyone</h2></div>
        {jobs.length === 0 ? <div className="card"><p className="muted">No files yet.</p></div>
          : <ul className="jobs">{jobs.map((j) => <JobRow key={j.id} job={j} showEmail />)}</ul>}
        {jobs.length >= max && <div className="actions"><button onClick={() => setMax(max + 30)}>Show older files</button></div>}
      </section>
    </div>
  );
}

function ListCard(p: { title: string; hint: string; list: "allowlist" | "admins"; emails: string[]; keyUsers?: string[]; admins?: string[]; onChange: () => void }) {
  const [email, setEmail] = useState("");
  const [err, setErr] = useState("");
  const [busy, setBusy] = useState(false);
  const run = (e: string, add: boolean) => act(async () => {
    await setAccess({ list: p.list, email: e, add });
    if (add) setEmail("");
  });
  async function act(fn: () => Promise<unknown>) {
    setErr(""); setBusy(true);
    try {
      await fn();
      await p.onChange();
    } catch (x: any) {
      setErr(x.message);
    } finally { setBusy(false); }
  }
  return (
    <section className="card">
      <h2>{p.title}</h2>
      <p className="muted small">{p.hint}</p>
      <ul className="emails">
        {p.emails.map((e) => (
          <li key={e}>
            <span>{e}</span>
            {p.keyUsers && (
              <label className="switch key-switch" title={p.admins?.includes(e) ? "Admins can always use the admin key" : undefined}>
                <span className="small">Admin key</span>
                <input type="checkbox" role="switch" aria-label={`${e} can use the admin key`} disabled={busy || p.admins?.includes(e)}
                  checked={p.keyUsers.includes(e) || !!p.admins?.includes(e)}
                  onChange={(x) => { const allow = x.target.checked; act(() => setKeyAccess({ email: e, allow })); }} />
                <span className="knob" aria-hidden />
              </label>
            )}
            <button className="link" onClick={() => run(e, false)} disabled={busy}>Remove</button>
          </li>
        ))}
        {p.emails.length === 0 && <li className="muted">Nobody yet. Add an email below.</li>}
      </ul>
      <form className="row" onSubmit={(e) => { e.preventDefault(); run(email, true); }}>
        <input type="email" placeholder="name@gmail.com" value={email} onChange={(e) => setEmail(e.target.value)} aria-label="Email to add" />
        <button disabled={!email || busy}>Add</button>
      </form>
      {err && <p className="error small">{err}</p>}
    </section>
  );
}

const DEMO_CFG: Config = { // local screenshots only
  allowlist: ["editor@example.com", "friend@example.com", "preview@example.com"], adminKeyUsers: ["editor@example.com"], admins: ["preview@example.com"],
};
