import { useEffect, useState } from "react";
import { call, LANGS, ModelInfo, Output, OUTPUTS } from "./firebase";
import { ModelSelect, useModels } from "./Home";
import { link } from "./nav";
import { Access, isPreview, keyInUse, Prefs, Profile, startingPrefs } from "./profile";
import { ThemeSwitch } from "./Theme";

const setMyKey = call<{ key: string }, { last4: string }>("setMyKey");
const removeMyKey = call<void>("removeMyKey");
const setMyPrefs = call<Prefs>("setMyPrefs");
const getConfig = call<void, { sarvam: { last4: string; updatedBy?: string } | null }>("adminGetConfig");
const setAdminKey = call<{ key: string }, { last4: string }>("adminSetSarvamKey");
const fetchModels = call<void, { stt: number; translate: number }>("adminFetchModels");
const setDefaults = call<{ stt: string; translate: string }>("adminSetDefaults");

export default function Settings({ access, profile }: { access: Access; profile: Profile | null }) {
  return (
    <div className="settings">
      <h1 className="pane-title">Settings</h1>
      <section className="card setting-row">
        <div><h2>Appearance</h2><p className="muted small">Saved on this device.</p></div>
        <ThemeSwitch />
      </section>
      {!profile ? <div className="card skeleton" aria-busy="true"><div /><div /></div> : <>
        {(access.approved || profile.key) && <MyKeyCard access={access} profile={profile} />}
        {access.approved ? <PrefsCard key={JSON.stringify(profile.prefs ?? null)} saved={profile.prefs} />
          : <section className="card"><p className="muted">Once an admin approves your account, you can add your Sarvam key and choose defaults here.</p></section>}
      </>}
      {access.admin && <>
        <h2 className="pane-title sm group">For everyone</h2>
        <AdminKeyCard />
        <ModelsCard />
      </>}
    </div>
  );
}

function MyKeyCard({ access, profile }: { access: Access; profile: Profile }) {
  const [key, setKey] = useState("");
  const [state, setState] = useState<{ busy?: "save" | "remove"; err?: string; ok?: string }>({});
  const mine = profile.key, inUse = keyInUse(access, profile);
  async function save() {
    setState({ busy: "save" });
    try {
      const r = await setMyKey({ key });
      setKey("");
      setState({ ok: `Saved. New files use your key ending in ${r.last4}.` });
    } catch (e: any) { setState({ err: e.message }); }
  }
  async function remove() {
    if (!confirm(access.adminKey ? "Remove your key? New files will use the admin key." : "Remove your key? You can't make new subtitles until you add one again.")) return;
    setState({ busy: "remove" });
    try { await removeMyKey(); setState({ ok: "Your key was removed." }); } catch (e: any) { setState({ err: e.message }); }
  }
  return (
    <section className="card">
      <h2>Your Sarvam key</h2>
      <p className="small">
        {inUse === "own" ? <>New files use your key ending in <b>{mine!.last4}</b>.</>
          : inUse === "admin" ? <>New files use the <b>admin key</b>. If you add your own key, it's used instead.</>
          : access.approved ? <b>Add a key to start making subtitles.</b> : "Your account can't upload files, but your saved key is still here."}
      </p>
      <p className="muted small">
        Create one at <a href="https://dashboard.sarvam.ai" target="_blank" rel="noreferrer">dashboard.sarvam.ai</a>; Samvaad (Voice Agents)
        keys won't work. Sarvam bills the key's owner. Your key is encrypted before it's stored and never shown again, to you or to admins.
      </p>
      {access.approved && <form className="row" onSubmit={(e) => { e.preventDefault(); save(); }}>
        <input type="password" placeholder={mine ? "Paste a new key to replace it" : "Paste your key"} value={key} onChange={(e) => setKey(e.target.value)}
          autoComplete="off" aria-label="Your Sarvam API key" />
        <button className="primary" disabled={!key || !!state.busy}>{state.busy === "save" ? "Testing key…" : "Test and save"}</button>
      </form>}
      {mine && <div className="actions"><button onClick={remove} disabled={!!state.busy}>{state.busy === "remove" ? "Removing…" : "Remove my key"}</button></div>}
      {state.err && <p className="error small" role="alert">{state.err}</p>}
      {state.ok && <p className="ok small" role="status">{state.ok}</p>}
    </section>
  );
}

function PrefsCard({ saved }: { saved?: Prefs }) {
  const m = useModels();
  const [p, setP] = useState<Prefs>(() => startingPrefs(saved));
  const [state, setState] = useState<{ busy?: boolean; err?: string }>({});
  const set = (x: Partial<Prefs>) => setP({ ...p, ...x });
  const works = (list: ModelInfo[], id: string | null) => (list.some((x) => x.id === id && x.available) ? id : null);
  const now: Prefs = { ...p, stt: works(m.stt, p.stt), translate: works(m.translate, p.translate) };
  const dirty = JSON.stringify(p) !== JSON.stringify(startingPrefs(saved));
  async function save() {
    setState({ busy: true });
    try { await setMyPrefs(now); setState({}); } catch (e: any) { setState({ err: e.message }); }
  }
  return (
    <section className="card">
      <h2>Your defaults</h2>
      <p className="muted small">Where each new file starts. You can still change any of these per file.</p>
      <div className="model-grid">
        <label className="field"><span>Subtitle text</span>
          <select value={p.output} onChange={(e) => set({ output: e.target.value as Output })}>
            {OUTPUTS.map((o) => <option key={o.id} value={o.id}>{o.title}</option>)}
          </select></label>
        <label className="field"><span>Script for native text</span>
          <select value={p.language} onChange={(e) => set({ language: e.target.value })}>
            {LANGS.map(([id, name]) => <option key={id} value={id}>{name}</option>)}
          </select></label>
        <MyModel label="Speech to text" list={m.stt} site={m.defaults.stt} value={now.stt} onChange={(stt) => set({ stt })} />
        <MyModel label="Translation" list={m.translate} site={m.defaults.translate} value={now.translate} onChange={(translate) => set({ translate })} />
        <label className="field"><span>Split lines at pauses</span>
          <select value={p.pauseSplit} onChange={(e) => set({ pauseSplit: +e.target.value })}>
            <option value={0}>Off, only at punctuation</option>
            {Array.from({ length: 18 }, (_, i) => (i + 3) / 10).map((v) => <option key={v} value={v}>{v.toFixed(1)} seconds or longer</option>)}
          </select></label>
      </div>
      {dirty && <div className="actions"><button className="primary" onClick={save} disabled={state.busy}>{state.busy ? "Saving…" : "Save defaults"}</button></div>}
      {state.err && <p className="error small" role="alert">{state.err}</p>}
    </section>
  );
}

function MyModel(p: { label: string; list: ModelInfo[]; site: string; value: string | null; onChange: (v: string | null) => void }) {
  return (
    <label className="field"><span>{p.label}</span>
      <select value={p.value ?? ""} onChange={(e) => p.onChange(e.target.value || null)}>
        <option value="">Site default ({p.site})</option>
        {p.list.filter((x) => x.available).map((x) => <option key={x.id} value={x.id}>{x.id}</option>)}
      </select></label>
  );
}

function AdminKeyCard() {
  const [cfg, setCfg] = useState<{ sarvam: { last4: string; updatedBy?: string } | null } | null>(null);
  const [loadErr, setLoadErr] = useState("");
  const load = () => isPreview() ? setCfg({ sarvam: { last4: "7Qx2", updatedBy: "preview@example.com" } }) : void getConfig().then(setCfg).catch((e) => setLoadErr(e.message));
  useEffect(load, []);
  const [key, setK] = useState("");
  const [state, setState] = useState<{ busy?: boolean; err?: string; ok?: string }>({});
  async function save() {
    setState({ busy: true });
    try {
      const r = await setAdminKey({ key });
      setK("");
      setState({ ok: `Saved. The key ending in ${r.last4} is now in use.` });
      load();
    } catch (e: any) {
      setState({ err: e.message });
    }
  }
  const s = cfg?.sarvam;
  return (
    <section className="card">
      <h2>Admin Sarvam key</h2>
      <p className="muted small">
        Admins, and approved people you allow on the <a href="/admin" onClick={link}>Admin</a> page, use this key when they have no key of their own.{" "}
        {!cfg ? "" : s ? <>In use: the key ending in <b>{s.last4}</b>{s.updatedBy ? `, saved by ${s.updatedBy}` : ""}. </>
          : "The key set during setup is in use. "}
        It is kept in Google Secret Manager and never shown in full. Create one at{" "}
        <a href="https://dashboard.sarvam.ai" target="_blank" rel="noreferrer">dashboard.sarvam.ai</a>;
        Samvaad (Voice Agents) keys won't work.
      </p>
      <form className="row" onSubmit={(e) => { e.preventDefault(); save(); }}>
        <input type="password" placeholder="Paste a new key" value={key} onChange={(e) => setK(e.target.value)}
          autoComplete="off" aria-label="New admin Sarvam API key" />
        <button className="primary" disabled={!key || state.busy}>{state.busy ? "Testing key…" : "Test and save"}</button>
      </form>
      {loadErr && <p className="error small">{loadErr}</p>}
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
        <h2>Models for everyone</h2>
        <button onClick={refresh} disabled={busy}>{busy ? "Checking models…" : "Fetch models"}</button>
      </div>
      <p className="muted small">
        {m.fetchedAt ? `Last checked ${m.fetchedAt.toDate().toLocaleString()}${m.fetchedBy ? ` by ${m.fetchedBy}` : ""}. `
          : "Not checked yet. "}
        Fetching asks Sarvam which models exist, tries each one, and saves the ones that work. People can still
        pick their own defaults, or a different model per file.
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

/** Sarvam's raw errors are long; say what they mean for this app. Full text stays in the tooltip. */
function plainReason(id: string, r?: string) {
  if (!r) return "Sarvam didn't accept a test file.";
  if (/realtime|stream/i.test(id + r)) return "Live streaming only. This app sends whole files.";
  if (/language/i.test(r)) return "Needs a fixed language, so it can't handle mixed Hinglish.";
  if (/deprecat/i.test(r)) return "Retired by Sarvam.";
  if (/invalid model|not supported|supported models/i.test(r)) return "Not offered for file uploads.";
  return r.length > 90 ? r.slice(0, 88) + "…" : r;
}
