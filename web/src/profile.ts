import { useEffect, useState } from "react";
import { User } from "firebase/auth";
import { doc, onSnapshot } from "firebase/firestore";
import { db, Output } from "./firebase";

/** What the signed-in account may do. adminKey: may run files on the admin key (admins always may). */
export type Access = { approved: boolean; admin: boolean; adminKey: boolean };
/** null model = follow the site default. pauseSplit 0 = split at punctuation only. */
export type Prefs = { output: Output; language: string; stt: string | null; translate: string | null; pauseSplit: number };
export type Profile = { key?: { last4: string }; prefs?: Prefs };

/** Local screenshots of signed-in screens (?preview=...), dev builds only. */
export const isPreview = () => import.meta.env.DEV && location.search.includes("preview");

/** users/{uid}, live. The key itself is never here, only its last 4 characters. null while loading. */
export function useProfile(user: User | null | undefined): Profile | null {
  const [p, setP] = useState<Profile | null>(null);
  useEffect(() => {
    setP(null);
    if (!user) return;
    if (isPreview()) return setP(location.search.includes("nokey") ? {} : { key: { last4: "4fK9" } });
    return onSnapshot(doc(db, "users", user.uid), (s) => setP((s.data() as Profile) ?? {}), () => setP({}));
  }, [user?.uid]);
  return p;
}

/** Same order as pickKeySource in functions/src/keys.ts, which has the final say. */
export const keyInUse = (a: Access, p: Profile): "own" | "admin" | null =>
  !a.approved ? null : p.key ? "own" : a.adminKey ? "admin" : null;

export const startingPrefs = (p?: Prefs): Prefs =>
  ({ output: p?.output ?? "hinglish", language: p?.language ?? "hi-IN", stt: p?.stt ?? null, translate: p?.translate ?? null, pauseSplit: p?.pauseSplit ?? 0.6 });
