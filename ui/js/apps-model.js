// Installed apps: category names, size totals and folder display helpers, shared by the
// Installed apps view and by the app locations in Cleanup.

import { esc, ic } from "./format.js";

/** The four categories an app can add to recurring cleanup. App data is never one of them. */
export const CATS = [
  { key: "cache", name: "Cache" },
  { key: "logs", name: "Logs" },
  { key: "crash", name: "Crash reports" },
  { key: "temp", name: "Temp files" },
];

export const CAT_KEYS = CATS.map((c) => c.key);

export const CAT_NAME = { cache: "Cache", logs: "Logs", crash: "Crash reports", temp: "Temp files", data: "App data" };

/** Folder access as the engine judged it from the folder's permissions. */
export const ACCESS = {
  ok: { label: "Accessible", cls: "", detail: "WinCleaner can list and delete the files in this folder." },
  admin: {
    label: "Requires admin",
    cls: "w",
    detail: "Listing this folder needs administrator rights. Turn on Admin mode to include it.",
  },
  denied: { label: "Access denied", cls: "d", detail: "Windows denies access to this folder, even with administrator rights." },
};

export const RULE_TEXT = {
  steam: "Hand-checked folder rule for Steam",
  epic: "Hand-checked folder rule for Epic Games Launcher",
  battlenet: "Hand-checked folder rule for Battle.net",
  obs: "Hand-checked folder rule for OBS Studio",
  spotify: "Hand-checked folder rule for Spotify",
  zoom: "Hand-checked folder rule for Zoom",
  telegram: "Hand-checked folder rule for Telegram Desktop",
  nvidia: "Hand-checked folder rule for NVIDIA App",
  npm: "Hand-checked folder rule for npm, installed with Node.js",
  pip: "Hand-checked folder rule for pip, installed with Python",
  store: "Microsoft Store package folders",
  generic: "Known Chromium, Electron, WebView2, CEF and logs folder layouts, found by the app’s name, install folder and .exe names",
};

/** Browsers whose profile folders the Browser cache location in Cleanup cleans. */
export const BROWSER_NAME = { chrome: "Chrome", edge: "Edge", firefox: "Firefox" };

export const appIconUrl = (name) => (name ? `/icons/${encodeURIComponent(name)}` : null);

/**
 * App icon markup. A missing icon file falls back to a neutral app tile (see installIconFallback).
 * size is the rendered size in pixels.
 */
export function appIconHTML(icon, size = 32, cls = "") {
  const c = `aic${cls ? " " + cls : ""}`;
  const style = size === 32 ? "" : ` style="width:${size}px;height:${size}px"`;
  if (!icon) return `<span class="${c} fb" aria-hidden="true"${style}>${ic("app-window")}</span>`;
  return `<img class="${c}" src="${appIconUrl(icon)}" alt="" width="${size}" height="${size}" decoding="async" data-fallback="${c} fb"${style}>`;
}

/** Replaces app icons that fail to load with the neutral tile. */
export function installIconFallback() {
  document.addEventListener(
    "error",
    (e) => {
      const img = e.target;
      if (!(img instanceof HTMLImageElement) || !img.dataset.fallback) return;
      const span = document.createElement("span");
      span.className = img.dataset.fallback;
      span.setAttribute("aria-hidden", "true");
      if (img.getAttribute("style")) span.setAttribute("style", img.getAttribute("style"));
      span.innerHTML = ic("app-window");
      img.replaceWith(span);
    },
    true
  );
}

/** "Cache", "Cache and Logs", "Cache, Logs and Temp files". */
export function joinNames(names) {
  if (names.length <= 1) return names[0] || "";
  return `${names.slice(0, -1).join(", ")} and ${names[names.length - 1]}`;
}

/** A folder record as listed: the folder, or the folder and the name pattern it matches. */
export function recordPath(f) {
  return f.kind === "dir" || !f.pattern ? f.path : `${f.path}\\${f.pattern}`;
}

/** Escaped path that wraps after each backslash instead of inside folder names. */
export function pathHTML(p) {
  return esc(p).replace(/\\/g, "\\<wbr>");
}

export function bucketOf(result, cat) {
  if (!result) return null;
  if (cat === "data") return result.data || null;
  return (result.cats && result.cats[cat]) || null;
}

/** Known bytes and files of one category, how many folders it has and how many could not be read. */
export function bucketInfo(bucket) {
  const folders = (bucket && bucket.folders) || [];
  let admin = 0;
  let denied = 0;
  for (const f of folders) {
    if (f.access === "admin") admin++;
    else if (f.access === "denied") denied++;
  }
  return {
    bytes: (bucket && bucket.bytes) || 0,
    files: (bucket && bucket.files) || 0,
    unknown: (bucket && bucket.unknown) || 0,
    count: folders.length,
    admin,
    denied,
  };
}

export function hasCleanupFolders(result) {
  return !!result && CAT_KEYS.some((k) => bucketInfo(bucketOf(result, k)).count > 0);
}

/** All known bytes of the four cleanup categories, the size the app list shows. */
export function cleanupTotals(result) {
  const t = { bytes: 0, files: 0, unknown: 0, count: 0 };
  for (const k of CAT_KEYS) {
    const i = bucketInfo(bucketOf(result, k));
    t.bytes += i.bytes;
    t.files += i.files;
    t.unknown += i.unknown;
    t.count += i.count;
  }
  return t;
}

/** Known bytes and files of the checked categories. */
export function selectedTotals(result, cats) {
  const t = { bytes: 0, files: 0, unknown: 0, n: 0 };
  for (const k of CAT_KEYS) {
    if (!cats[k]) continue;
    t.n++;
    const i = bucketInfo(bucketOf(result, k));
    t.bytes += i.bytes;
    t.files += i.files;
    t.unknown += i.unknown;
  }
  return t;
}

export const noCats = () => ({ cache: false, logs: false, crash: false, temp: false });

export function sameCats(a, b) {
  return CAT_KEYS.every((k) => !!a[k] === !!b[k]);
}

/** Where a folder rule comes from, in words, for the folder detail sheet. */
export function sourceText(f, rule) {
  if (f.src === "updater") return "Update downloads folder named in the app’s resources\\app-update.yml";
  const pattern = f.pattern || "";
  if (/\\WER\\Report(Archive|Queue)$/i.test(f.path) && pattern) {
    const exe = pattern.replace(/^App(Crash|Hang)_/i, "").replace(/_\*$/, "");
    return `Windows Error Reporting reports for ${exe}`;
  }
  if (/\\CrashDumps$/i.test(f.path) && pattern) return `Windows crash dumps for ${pattern.replace(/\.\*\.dmp$/i, "")}`;
  return RULE_TEXT[rule] || "Known folder layout";
}

const lower = (p) => String(p || "").toLowerCase().replace(/\\+$/, "");
const inside = (child, parent) => child === parent || child.startsWith(parent + "\\");

/**
 * The other cleanup location that also covers this folder, from the current cleanup locations:
 * a built-in location, or another app added to cleanup. WinCleaner cleans such a folder once.
 */
export function sharedWith(detect, appId, f) {
  if (!detect || !Array.isArray(detect.targets)) return null;
  const p = lower(f.path);
  const pat = f.pattern || "";
  for (const t of detect.targets) {
    if (t.kind === "app") {
      if (t.appId === appId) {
        const c = (t.covered || []).find((x) => lower(x.path) === p && (x.pattern || "") === pat);
        if (c) return c.by;
        continue;
      }
      for (const r of [...(t.records || []), ...(t.covered || [])]) {
        const rp = lower(r.path);
        if ((rp === p && (r.pattern || "") === pat) || (r.kind === "dir" && inside(p, rp)) || (f.kind === "dir" && inside(rp, p))) return t.label;
      }
    } else if (t.key !== "recycleBin") {
      for (const tp of t.paths || []) if (inside(p, lower(tp))) return t.label;
    }
  }
  return null;
}
