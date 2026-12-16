/* Zero-FOUC theme bootstrapper loaded synchronously in <head> (CSP script-src 'self').
 * Kept in exact parity with packages/ui/src/themes/catalog.ts (enforced by catalog.test.ts). */
(() => {
  const SCHEMES = {
    default: ["#fafaf9", "#111110"],
    catppuccin: ["#eff1f5", "#1e1e2e"],
    gruvbox: ["#fbf1c7", "#282828"],
    "tokyo-night": ["#e1e2e7", "#1a1b26"],
    solarized: ["#fdf6e3", "#002b36"],
    "rose-pine": ["#faf4ed", "#191724"],
    everforest: ["#fdf6e3", "#2d353b"],
    dracula: [null, "#282a36"],
    nord: [null, "#2e3440"],
    "one-dark": [null, "#282c34"],
    monokai: [null, "#272822"],
  };
  let scheme = "default";
  let mode = "system";
  try {
    const s = localStorage.getItem("boky.scheme");
    if (s && Object.hasOwn(SCHEMES, s)) scheme = s;
    const m = localStorage.getItem("boky.theme");
    if (m === "light" || m === "dark") mode = m;
  } catch {
    // storage unavailable
  }
  const el = document.documentElement;
  if (scheme === "default") el.removeAttribute("data-scheme");
  else el.setAttribute("data-scheme", scheme);
  if (mode === "system") el.removeAttribute("data-theme");
  else el.setAttribute("data-theme", mode);

  const pair = SCHEMES[scheme];
  const prefersDark =
    typeof window.matchMedia === "function" &&
    window.matchMedia("(prefers-color-scheme: dark)").matches;
  const isDark =
    pair[0] === null || mode === "dark" || (mode === "system" && prefersDark);
  const bg = isDark ? pair[1] : pair[0];
  if (bg && document.head) {
    const metas = document.head.querySelectorAll('meta[name="theme-color"]');
    for (let i = 1; i < metas.length; i += 1) metas[i].remove();
    const meta = metas[0] || document.createElement("meta");
    meta.setAttribute("name", "theme-color");
    meta.removeAttribute("media");
    meta.setAttribute("content", bg);
    if (!meta.parentNode) document.head.appendChild(meta);
  }
})();
