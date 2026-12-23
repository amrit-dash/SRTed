import { lazy, StrictMode, Suspense, useEffect, useState } from "react";
import { createRoot } from "react-dom/client";
import { onAuthStateChanged, signInWithPopup, signOut, User } from "firebase/auth";
import { doc, getDoc } from "firebase/firestore";
import { auth, db, google } from "./firebase";
import Home from "./Home";
import { link, usePath } from "./nav";
import "./styles.css";

const Admin = lazy(() => import("./Admin")); // admin code only loads for admins
const Editor = lazy(() => import("./Editor")); // editor loads when someone opens a file

type Access = { approved: boolean; admin: boolean };

function App() {
  const [user, setUser] = useState<User | null | undefined>(undefined);
  const [access, setAccess] = useState<Access | null>(null);
  const path = usePath();
  const isAdmin = path.startsWith("/admin");
  const editId = path.match(/^\/edit\/([\w-]+)/)?.[1];

  useEffect(() => onAuthStateChanged(auth, setUser), []);
  useEffect(() => {
    setAccess(null);
    if (!user?.email) return;
    const e = user.email.toLowerCase();
    Promise.all([getDoc(doc(db, "allowlist", e)), getDoc(doc(db, "admins", e))])
      .then(([a, b]) => setAccess({ approved: a.exists() || b.exists(), admin: b.exists() }))
      .catch(() => setAccess({ approved: false, admin: false }));
  }, [user]);

  return (
    <div className="shell">
      <header className="top">
        <a href="/" onClick={link} className="brand"><img src="/icon.svg" alt="" width="28" height="28" />
          SRTed</a>
        <nav>
          <ThemeSwitch />
          {access && (
            <a href="/" onClick={link} className={!isAdmin ? "on" : ""} aria-current={!isAdmin ? "page" : undefined}>Subtitles</a>
          )}
          {access?.admin && <a href="/admin" onClick={link} className={isAdmin ? "on" : ""} aria-current={isAdmin ? "page" : undefined}>Admin</a>}
          {user && (
            <button className="quiet" onClick={() => signOut(auth)} title={user.email ?? ""}>
              {user.photoURL && <img src={user.photoURL} alt="" width="24" height="24" className="avatar" referrerPolicy="no-referrer" />}
              Sign out
            </button>
          )}
        </nav>
      </header>
      <main>
        {user === undefined ? <Skeleton />
          : !user ? <SignIn />
          : !access ? <Skeleton />
          : isAdmin ? (access.admin ? <Suspense fallback={<Skeleton />}><Admin /></Suspense>
            : <Notice title="Admins only" text="Your account can't open this page." />)
          : editId ? <Suspense fallback={<Skeleton />}><Editor jobId={editId} user={user} admin={access.admin} /></Suspense>
          : <Home user={user} approved={access.approved} />}
      </main>
    </div>
  );
}

const LINES = [
  { t: "Ye mujhe traffic police wale ne bataya.", cls: "l1" },
  { t: "Main bina helmet ke pakda gaya tha.", cls: "l2" },
  { t: "I was beaten up because I spoke Kannada.", cls: "l3" },
];
// Speech bursts in the demo loop (percent of the 9s cycle); bars inside them are tall, the rest is room noise.
const BURSTS = [[6, 30], [40, 62], [72, 94]];
const BARS = Array.from({ length: 72 }, (_, i) => {
  const p = (i / 72) * 100;
  const speech = BURSTS.some(([a, b]) => p >= a && p <= b);
  const h = speech ? 30 + Math.abs(Math.sin(i * 1.7) * 55) + (i % 3) * 5 : 4 + (i % 4) * 2;
  return { h, speech };
});

function SignIn() {
  const [err, setErr] = useState("");
  return (
    <section className="hero">
      <div className="hero-copy">
        <h1>Your subtitles, SRTed.</h1>
        <p className="tag2">Subtitle for “SRTed”: <span className="cc">sorted.</span></p>
        <p className="lede">AI subtitles for stand-up and Hinglish videos. Each line shows while it's spoken and clears for the
          laugh. Hinglish, English, or the language's own script. Play it back, fix any line, then download the SRT.</p>
        <button className="primary big" onClick={() => signInWithPopup(auth, google).catch((e) => setErr(e.message))}>
          <svg viewBox="0 0 18 18" width="18" height="18" aria-hidden><path fill="#4285F4" d="M17.64 9.2c0-.64-.06-1.25-.16-1.84H9v3.48h4.84a4.14 4.14 0 0 1-1.8 2.72v2.26h2.92a8.78 8.78 0 0 0 2.68-6.62z"/><path fill="#34A853" d="M9 18c2.43 0 4.47-.8 5.96-2.18l-2.92-2.26c-.8.54-1.84.86-3.04.86-2.34 0-4.32-1.58-5.03-3.7H.96v2.33A9 9 0 0 0 9 18z"/><path fill="#FBBC05" d="M3.97 10.72a5.4 5.4 0 0 1 0-3.44V4.95H.96a9 9 0 0 0 0 8.1l3.01-2.33z"/><path fill="#EA4335" d="M9 3.58c1.32 0 2.5.45 3.44 1.35l2.58-2.58A9 9 0 0 0 .96 4.95l3.01 2.33C4.68 5.16 6.66 3.58 9 3.58z"/></svg>
          Sign in with Google
        </button>
        {err && <p className="error">{err}</p>}
      </div>
      <div className="screen hero-screen" aria-hidden>
        <div className="wave">
          {BARS.map((b, i) => <span key={i} className={b.speech ? "s" : ""} style={{ height: `${b.h}%` }} />)}
          <i className="playhead" />
        </div>
        <div className="caption">{LINES.map((l) => <span key={l.cls} className={l.cls}>{l.t}</span>)}</div>
      </div>
    </section>
  );
}

type Theme = "system" | "light" | "dark";
const ICONS: Record<Theme, string> = {
  system: "M4 5h16v11H4zM9 20h6M12 16v4",
  light: "M12 4V2m0 20v-2m8-8h2M2 12h2m13.66-5.66 1.41-1.41M4.93 19.07l1.41-1.41m0-11.32L4.93 4.93m14.14 14.14-1.41-1.41M12 7a5 5 0 1 0 0 10 5 5 0 0 0 0-10z",
  dark: "M20 14.5A8 8 0 0 1 9.5 4a8 8 0 1 0 10.5 10.5z",
};
function ThemeSwitch() {
  const [t, setT] = useState<Theme>(() => {
    try { const v = localStorage.getItem("theme"); return v === "light" || v === "dark" ? v : "system"; } catch { return "system"; }
  });
  useEffect(() => {
    const el = document.documentElement;
    if (t === "system") delete el.dataset.theme; else el.dataset.theme = t;
    try { t === "system" ? localStorage.removeItem("theme") : localStorage.setItem("theme", t); } catch { /* private mode */ }
  }, [t]);
  return (
    <span className="theme" role="group" aria-label="Theme">
      {(["system", "light", "dark"] as Theme[]).map((k) => (
        <button key={k} aria-pressed={t === k} onClick={() => setT(k)} title={k === "system" ? "Match my device" : k === "light" ? "Light" : "Dark"}
          aria-label={k === "system" ? "Match my device" : `${k[0].toUpperCase()}${k.slice(1)} theme`}>
          <svg viewBox="0 0 24 24" width="15" height="15" aria-hidden><path d={ICONS[k]} fill="none" stroke="currentColor" strokeWidth="1.8"
            strokeLinecap="round" strokeLinejoin="round" /></svg>
        </button>
      ))}
    </span>
  );
}

function Notice({ title, text }: { title: string; text: string }) {
  return <section className="card notice"><h2>{title}</h2><p className="muted">{text}</p></section>;
}

function Skeleton() {
  return <div className="card skeleton" aria-busy="true"><div /><div /><div /></div>;
}

// Local-only screenshots of signed-in screens: ?preview, ?preview=admin, ?preview=signin
const preview = import.meta.env.DEV && new URLSearchParams(location.search).get("preview");
const fake = { uid: "preview", email: "preview@example.com" } as User;
createRoot(document.getElementById("root")!).render(
  <StrictMode>{preview !== false && preview !== null ? (
    <div className="shell"><header className="top"><a className="brand"><img src="/icon.svg" alt="" width="28" height="28" />SRTed</a><nav><ThemeSwitch /></nav></header>
      <main><Suspense fallback={null}>{preview === "admin" ? <Admin /> : preview === "signin" ? <SignIn /> : preview === "shared" ? <Home user={fake} approved={false} /> : preview === "viewer" ? <Editor jobId="demo-view" user={fake} /> : preview === "editor" ? <Editor jobId="demo" user={fake} />
        : <Home user={fake} />}</Suspense></main></div>
  ) : <App />}</StrictMode>,
);
