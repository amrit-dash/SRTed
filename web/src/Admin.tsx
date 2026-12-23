import { useEffect, useState } from "react";
import { collection, limit, onSnapshot, orderBy, query } from "firebase/firestore";
import { call, db, Job, ModelInfo } from "./firebase";
import { JobRow, ModelSelect, useModels } from "./Home";

type Config = {
  sarvam: { last4: string; updatedBy?: string } | null;
  allowlist: string[];
  admins: string[];
};
const getConfig = call<void, Config>("adminGetConfig");
const setKey = call<{ key: string }, { last4: string }>("adminSetSarvamKey");
const setAccess = call<{ list: "allowlist" | "admins"; email: string; add: boolean }>("adminSetAccess");
const fetchModels = call<void, { stt: number; translate: number }>("adminFetchModels");
const setDefaults = call<{ stt: string; translate: string }>("adminSetDefaults");

export default function Admin() {
  const [cfg, setCfg] = useState<Config | null>(null);
  const [err, setErr] = useState("");
  const [jobs, setJobs] = useState<Job[]>([]);
  const [max, setMax] = useState(30);
  const reload = () => getConfig().then(setCfg).catch((e) => setErr(e.message));

  useEffect(() => { reload(); }, []);
  useEffect(() => {
    const q = query(collection(db, "jobs"), orderBy("createdAt", "desc"), limit(max));
    return onSnapshot(q, (s) => setJobs(s.docs.map((d) => ({ id: d.id, ...d.data() }) as Job)), (e) => setErr(e.message));
  }, [max]);

  return (
    <div className="admin">
      <h1 className="pane-title">Admin</h1>
      {err && <p className="error">{err}</p>}
      <div className="admin-grid">
        <div className="col">
          {cfg ? <KeyCard cfg={cfg} onSaved={reload} /> : <div className="card skeleton"><div /><div /></div>}
          <ModelsCard />
        </div>
        <div className="col">
          {cfg ? <>
            <ListCard title="Approved people" hint="These Google accounts can upload files and download subtitles."
              list="allowlist" emails={cfg.allowlist} onChange={reload} />
            <ListCard title="Admins" hint="Admins can open, edit, share and delete everyone's files, change the key and models, and approve people."
              list="admins" emails={cfg.admins} onChange={reload} />
          </> : <div className="card skeleton"><div /><div /></div>}
        </div>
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

function KeyCard({ cfg, onSaved }: { cfg: Config; onSaved: () => void }) {
  const [key, setK] = useState("");
  const [state, setState] = useState<{ busy?: boolean; err?: string; ok?: string }>({});
  async function save() {
    setState({ busy: true });
    try {
      const r = await setKey({ key });
      setK("");
      setState({ ok: `Saved. The key ending in ${r.last4} is now in use.` });
      onSaved();
    } catch (e: any) {
      setState({ err: e.message });
    }
  }
  const s = cfg.sarvam;
  return (
    <section className="card">
      <h2>Sarvam API key</h2>
      <p className="muted small">
        {s ? <>In use: the key ending in <b>{s.last4}</b>{s.updatedBy ? `, saved by ${s.updatedBy}` : ""}. </>
          : "The key set during setup is in use. "}
        Keys are kept in Google Secret Manager and never shown in full. Create one at{" "}
        <a href="https://dashboard.sarvam.ai" target="_blank" rel="noreferrer">dashboard.sarvam.ai</a>;
        Samvaad (Voice Agents) keys won't work.
      </p>
      <form className="row" onSubmit={(e) => { e.preventDefault(); save(); }}>
        <input type="password" placeholder="Paste a new key" value={key} onChange={(e) => setK(e.target.value)}
          autoComplete="off" aria-label="New Sarvam API key" />
        <button className="primary" disabled={!key || state.busy}>{state.busy ? "Testing key…" : "Test and save"}</button>
      </form>
      {state.err && <p className="error small">{state.err}</p>}
      {state.ok && <p className="ok small">{state.ok}</p>}
    </section>
  );
}

function ModelsCard() {
  const m = useModels() as ReturnType<typeof useModels> & { fetchedAt?: { toDate(): Date }; fetchedBy?: string };
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState<{ err?: string; ok?: string }>({});
  const [stt, setStt] = useState<string | null>(null);
  const [tr, setTr] = useState<string | null>(null);
  const curStt = stt ?? m.defaults.stt, curTr = tr ?? m.defaults.translate;
  const dirty = curStt !== m.defaults.stt || curTr !== m.defaults.translate;

  async function refresh() {
    setBusy(true); setMsg({});
    try {
      const r = await fetchModels();
      setMsg({ ok: `Checked ${r.stt} speech and ${r.translate} translation models.` });
    } catch (e: any) { setMsg({ err: e.message }); } finally { setBusy(false); }
  }
  async function save() {
    setMsg({});
    try { await setDefaults({ stt: curStt, translate: curTr }); setStt(null); setTr(null); setMsg({ ok: "Defaults saved." }); }
    catch (e: any) { setMsg({ err: e.message }); }
  }

  return (
    <section className="card">
      <div className="panel-head">
        <h2>Models</h2>
        <button onClick={refresh} disabled={busy}>{busy ? "Checking models…" : "Fetch models"}</button>
      </div>
      <p className="muted small">
        {m.fetchedAt ? `Last checked ${m.fetchedAt.toDate().toLocaleString()}${m.fetchedBy ? ` by ${m.fetchedBy}` : ""}. `
          : "Not checked yet. "}
        Fetching asks Sarvam which models exist, tries each one, and saves the ones that work. People can still pick a
        different model per file under Models.
      </p>
      <div className="model-grid two">
        <label className="field">
          <span>Default speech to text</span>
          <ModelSelect compact={false} label="Default speech to text" list={m.stt} value={curStt} onChange={setStt} />
          <span className="muted small">Used unless a file picks another</span>
        </label>
        <label className="field">
          <span>Default translation</span>
          <ModelSelect compact={false} label="Default translation" list={m.translate} value={curTr} onChange={setTr} />
          <span className="muted small">Used for English translation</span>
        </label>
      </div>
      {dirty && <div className="actions"><button className="primary" onClick={save}>Save defaults</button></div>}
      {msg.err && <p className="error small">{msg.err}</p>}
      {msg.ok && <p className="ok small">{msg.ok}</p>}
      <ModelTable title="Speech to text" list={m.stt} />
      <ModelTable title="Translation" list={m.translate} />
    </section>
  );
}

function ModelTable({ title, list }: { title: string; list: ModelInfo[] }) {
  const ok = list.filter((x) => x.available), no = list.filter((x) => !x.available);
  return (
    <details className="mtable">
      <summary>
        <span className="mt-title">{title}</span>
        <span className="mt-sum small">
          <span className="ok">{ok.length} work</span>
          <span className="muted">of {list.length} {list.length === 1 ? "model" : "models"}</span>
          {ok.length > 0 && <span className="mt-chips">{ok.map((x) => <span key={x.id} className="chip">{x.id}</span>)}</span>}
        </span>
        <span className="chev" aria-hidden />
      </summary>
      <ul>
        {[...ok, ...no].map((x) => (
          <li key={x.id}>
            <span className={`dot ${x.available ? "on" : ""}`} aria-hidden />
            <span className="mid">{x.id}</span>
            <span className={`mstate small ${x.available ? "ok" : "muted"}`}>{x.available ? "Works" : "Can't use"}</span>
            {!x.available && <span className="mreason muted small" title={x.reason}>{plainReason(x.id, x.reason)}</span>}
          </li>
        ))}
      </ul>
    </details>
  );
}

function ListCard(p: { title: string; hint: string; list: "allowlist" | "admins"; emails: string[]; onChange: () => void }) {
  const [email, setEmail] = useState("");
  const [err, setErr] = useState("");
  const [busy, setBusy] = useState(false);
  async function run(e: string, add: boolean) {
    setErr(""); setBusy(true);
    try {
      await setAccess({ list: p.list, email: e, add });
      if (add) setEmail("");
      p.onChange();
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
          <li key={e}><span>{e}</span><button className="link" onClick={() => run(e, false)} disabled={busy}>Remove</button></li>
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

/** Sarvam's raw errors are long; say what they mean for this app. Full text stays in the tooltip. */
function plainReason(id: string, r?: string) {
  if (!r) return "Sarvam didn't accept a test file.";
  if (/realtime|stream/i.test(id + r)) return "Live streaming only. This app sends whole files.";
  if (/language/i.test(r)) return "Needs a fixed language, so it can't handle mixed Hinglish.";
  if (/deprecat/i.test(r)) return "Retired by Sarvam.";
  if (/invalid model|not supported|supported models/i.test(r)) return "Not offered for file uploads.";
  return r.length > 90 ? r.slice(0, 88) + "…" : r;
}
