import { useEffect, useState } from "react";

/** Tiny client-side router: four routes (/, /settings, /admin, /edit/:id) don't need a library. */
export function navigate(to: string) {
  if (to === location.pathname) return;
  history.pushState(null, "", to);
  dispatchEvent(new PopStateEvent("popstate"));
  scrollTo(0, 0);
}

export function usePath() {
  const [p, setP] = useState(location.pathname);
  useEffect(() => {
    const on = () => setP(location.pathname);
    addEventListener("popstate", on);
    return () => removeEventListener("popstate", on);
  }, []);
  return p;
}

/** onClick for <a href>: same-tab navigation without a reload, but keeps cmd/ctrl-click for new tabs. */
export function link(e: React.MouseEvent<HTMLAnchorElement>) {
  if (e.metaKey || e.ctrlKey || e.shiftKey || e.button !== 0) return;
  e.preventDefault();
  navigate(e.currentTarget.getAttribute("href")!);
}
