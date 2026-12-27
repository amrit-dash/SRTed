import { useEffect, useState } from "react";

type Theme = "system" | "light" | "dark";
const ICONS: Record<Theme, string> = {
  system: "M4 5h16v11H4zM9 20h6M12 16v4",
  light: "M12 4V2m0 20v-2m8-8h2M2 12h2m13.66-5.66 1.41-1.41M4.93 19.07l1.41-1.41m0-11.32L4.93 4.93m14.14 14.14-1.41-1.41M12 7a5 5 0 1 0 0 10 5 5 0 0 0 0-10z",
  dark: "M20 14.5A8 8 0 0 1 9.5 4a8 8 0 1 0 10.5 10.5z",
};
export function ThemeSwitch() {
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
