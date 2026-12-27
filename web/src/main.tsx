import { lazy, StrictMode, Suspense, useEffect, useState } from "react";
import { createRoot } from "react-dom/client";
import { onAuthStateChanged, signInWithPopup, signOut, User } from "firebase/auth";
import { doc, getDoc } from "firebase/firestore";
import { auth, db, google } from "./firebase";
import Home from "./Home";
import { link, usePath } from "./nav";
import { Access, useProfile } from "./profile";
import "./styles.css";

const Admin = lazy(() => import("./Admin")); // admin code only loads for admins
const Settings = lazy(() => import("./Settings"));
const Editor = lazy(() => import("./Editor")); // editor loads when someone opens a file

function App() {
  const [user, setUser] = useState<User | null | undefined>(undefined);
  const [access, setAccess] = useState<Access | null>(null);
  const path = usePath();
  const profile = useProfile(user);
  const isAdmin = path.startsWith("/admin"), isSettings = path.startsWith("/settings");
  const tab = isAdmin ? "admin" : isSettings ? "settings" : "home";
  const editId = path.match(/^\/edit\/([\w-]+)/)?.[1];

  useEffect(() => onAuthStateChanged(auth, setUser), []);
  useEffect(() => {
    setAccess(null);
    if (!user?.email) return;
    const e = user.email.toLowerCase();
    Promise.all([getDoc(doc(db, "allowlist", e)), getDoc(doc(db, "admins", e))])
      .then(([a, b]) => setAccess({ approved: a.exists() || b.exists(), admin: b.exists(), adminKey: b.exists() || a.data()?.adminKey === true }))
      .catch(() => setAccess({ approved: false, admin: false, adminKey: false }));
  }, [user]);

  return (
    <div className="shell">
      <header className="top">
        <a href="/" onClick={link} className="brand"><img src="/icon.svg" alt="" width="28" height="28" />
          SRTed</a>
        <nav>
          {access && <NavLink to="/" on={tab === "home"}>Subtitles</NavLink>}
          {access && <NavLink to="/settings" on={tab === "settings"}>Settings</NavLink>}
          {access?.admin && <NavLink to="/admin" on={tab === "admin"}>Admin</NavLink>}
          {user && (
            <button className="quiet" onClick={() => signOut(auth)} title={user.email ?? ""}>
              {user.photoURL && <img src={user.photoURL} alt="" width="24" height="24" className="avatar" referrerPolicy="no-referrer" />}
              <span className="so-label">Sign out</span>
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
          : isSettings ? <Suspense fallback={<Skeleton />}><Settings access={access} profile={profile} /></Suspense>
          : editId ? <Suspense fallback={<Skeleton />}><Editor jobId={editId} user={user} admin={access.admin} /></Suspense>
          : !profile ? <Skeleton />
          : <Home user={user} access={access} profile={profile} />}
      </main>
    </div>
  );
}

function NavLink({ to, on, children }: { to: string; on: boolean; children: string }) {
  return <a href={to} onClick={link} className={on ? "on" : ""} aria-current={on ? "page" : undefined}>{children}</a>;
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

function Notice({ title, text }: { title: string; text: string }) {
  return <section className="card notice"><h2>{title}</h2><p className="muted">{text}</p></section>;
}

function Skeleton() {
  return <div className="card skeleton" aria-busy="true"><div /><div /><div /></div>;
}

// Local-only screenshots of signed-in screens: ?preview, ?preview=admin|settings|settings-admin|signin|shared|viewer|editor.
// Add &nokey for someone who has no Sarvam key yet.
const preview = import.meta.env.DEV && new URLSearchParams(location.search).get("preview");
const fake = { uid: "preview", email: "preview@example.com" } as User;
function Preview({ name }: { name: string }) {
  const profile = useProfile(fake);
  const admin = name === "admin" || name === "settings-admin";
  const access: Access = { approved: name !== "shared", admin, adminKey: admin };
  const tab = name.startsWith("settings") ? "settings" : name === "admin" ? "admin" : "home";
  if (!profile) return null;
  return (
    <div className="shell"><header className="top"><a className="brand"><img src="/icon.svg" alt="" width="28" height="28" />SRTed</a>
      {name !== "signin" && <nav><NavLink to="/" on={tab === "home"}>Subtitles</NavLink><NavLink to="/settings" on={tab === "settings"}>Settings</NavLink>
        {admin && <NavLink to="/admin" on={tab === "admin"}>Admin</NavLink>}<button className="quiet"><span className="so-label">Sign out</span></button></nav>}</header>
      <main><Suspense fallback={null}>{name === "admin" ? <Admin /> : tab === "settings" ? <Settings access={access} profile={profile} />
        : name === "signin" ? <SignIn /> : name === "viewer" ? <Editor jobId="demo-view" user={fake} /> : name === "editor" ? <Editor jobId="demo" user={fake} />
        : <Home user={fake} access={access} profile={profile} />}</Suspense></main></div>
  );
}
createRoot(document.getElementById("root")!).render(
  <StrictMode>{preview !== false && preview !== null ? <Preview name={preview} /> : <App />}</StrictMode>,
);
