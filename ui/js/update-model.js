// Update center: the package groups, version text, app icon matching and queue totals. No DOM.

import { fmt, plural } from "./format.js";

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
const pad = (n) => String(n).padStart(2, "0");
const SEP_RE = /[.\-+_ ]/;

export const SOURCE = {
  winget: { label: "winget", icon: "package" },
  msstore: { label: "Microsoft Store", icon: "store" },
};

export const sourceOf = (s) => SOURCE[String(s || "").toLowerCase()] || { label: s || "winget", icon: "package" };

export const LIVE = ["preparing", "downloading", "installing"];
export const isLive = (s) => !!s && (s.state === "running" || s.state === "stopping");
export const currentItem = (s) => (s ? s.items.find((it) => LIVE.includes(it.state)) || null : null);

/**
 * The packages of a check, grouped: available (listed first), batch (what Update all installs:
 * available without shortened ids), picked (updated only when picked one by one), and the
 * packages a rule hides. A skipped version hides a package only while that version is offered.
 */
export function splitPackages(result, rules) {
  const out = { available: [], batch: [], picked: [], skipped: [], ignored: [] };
  if (!result || !Array.isArray(result.packages)) return out;
  const skipped = (rules && rules.skipped) || {};
  const ignored = (rules && rules.ignored) || {};
  for (const p of result.packages) {
    if (ignored[p.key]) out.ignored.push(p);
    else if (skipped[p.key] && skipped[p.key].version === p.available) out.skipped.push(p);
    else if (p.explicit) out.picked.push(p);
    else {
      out.available.push(p);
      if (!p.truncated) out.batch.push(p);
    }
  }
  return out;
}

export const badgeCount = (split) => split.available.length + split.picked.length;

/** [shared start, changed rest] of the new version, split where a version part begins. */
export function versionDiff(from, to) {
  const a = String(from || "");
  const b = String(to || "");
  if (!/\d/.test(a)) return ["", b];
  let i = 0;
  while (i < a.length && i < b.length && a[i] === b[i]) i++;
  if (i >= b.length) return [b, ""];
  // 1.0 → 1.0.1: the old version ends at a separator of the new one, so the new part starts after it.
  if (i === a.length && SEP_RE.test(b[i])) i++;
  while (i > 0 && !SEP_RE.test(b[i - 1])) i--;
  return [b.slice(0, i), b.slice(i)];
}

// ---------------------------------------------------------------- app icons

const NOISE_RE = /\((?:x64|x86|arm64|64-bit|32-bit|user|machine)\)|\b(?:x64|x86|arm64|64-bit|32-bit)\b|\bv?\d+(?:\.\d+)+\b|[®™©]/gi;

/** A name reduced to letters and digits, without architecture and version numbers. */
export function normName(s) {
  return String(s || "")
    .toLowerCase()
    .replace(NOISE_RE, " ")
    .replace(/[^\p{L}\p{N}]+/gu, "");
}

export function buildAppIndex(inventory) {
  const exact = new Map();
  const list = [];
  for (const a of inventory || []) {
    const n = normName(a.name);
    if (!n) continue;
    if (!exact.has(n)) exact.set(n, []);
    exact.get(n).push(a);
    list.push([n, a]);
  }
  return { exact, list, memo: new Map() };
}

/**
 * The installed app a package belongs to, for its icon and install folder: the same name first,
 * then a name starting the other (5+ letters). Ties prefer the same version, then the same kind,
 * then the name closest in length.
 */
export function matchApp(pkg, index) {
  if (!index || !pkg) return null;
  if (index.memo.has(pkg.key)) return index.memo.get(pkg.key);
  const n = normName(String(pkg.name || "").replace(/…$/, ""));
  let cands = n && index.exact.has(n) ? index.exact.get(n).map((a) => [n, a]) : [];
  if (!cands.length && n.length >= 5) {
    cands = index.list.filter(([an]) => an.length >= 5 && (an.startsWith(n) || n.startsWith(an)));
  }
  let best = null;
  let bestScore = -Infinity;
  const store = String(pkg.source || "").toLowerCase() === "msstore";
  for (const [an, a] of cands) {
    const score =
      (a.version && a.version === pkg.installed ? 2 : 0) + ((a.source === "store") === store ? 1 : 0) - Math.abs(an.length - n.length) / 1000;
    if (score > bestScore) {
      best = a;
      bestScore = score;
    }
  }
  index.memo.set(pkg.key, best);
  return best;
}

// ---------------------------------------------------------------- queue items

const RESULT = {
  updated: { label: "Updated", cls: "ok", icon: "circle-check" },
  failed: { label: "Failed", cls: "err", icon: "circle-alert" },
  cancelled: { label: "Cancelled", cls: "mute", icon: "circle-stop" },
  // short: the narrow result column of an Available row.
  notApplicable: { label: "Already up to date", short: "Up to date", cls: "mute", icon: "circle-check" },
};
const RESTART = { label: "Restart needed", cls: "warn", icon: "rotate-ccw" };

/** How a finished item looks: label, class and icon. */
export function resultOf(it) {
  if (!it || !it.result) return null;
  if (it.result === "updated" && it.restart) return RESTART;
  return RESULT[it.result] || RESULT.failed;
}

/** "48.2 of 114.6 MB". */
export function sizePair(bytes, total) {
  const gb = total >= 1073741824;
  const div = gb ? 1073741824 : 1048576;
  const d = gb ? 2 : 1;
  return `${(bytes / div).toFixed(d)} of ${(total / div).toFixed(d)} ${gb ? "GB" : "MB"}`;
}

const mbText = (bytes) => (bytes >= 1073741824 ? `${(bytes / 1073741824).toFixed(2)} GB` : `${(bytes / 1048576).toFixed(1)} MB`);

/** What the app being installed is doing now. */
export function phaseText(it) {
  if (!it) return "";
  if (it.stalled) return "No progress for 20 minutes";
  switch (it.state) {
    case "queued":
      return "Queued";
    case "preparing":
      // A package without a download line stays in preparing while its installer runs.
      return it.approval ? "Waiting for Windows approval" : "Preparing";
    case "downloading":
      if (it.bytes && it.total) return `Downloading ${sizePair(Math.min(it.bytes, it.total), it.total)}`;
      if (it.bytes) return `Downloading ${mbText(it.bytes)}`;
      if (typeof it.percent === "number") return `Downloading ${it.percent}%`;
      return "Downloading";
    case "installing":
      if (it.approval) return "Waiting for Windows approval";
      if (typeof it.percent === "number" && String(it.source).toLowerCase() === "msstore") return `Installing ${it.percent}%`;
      return "Installing";
    default:
      return "";
  }
}

/** Ring fill from 0 to 1 when the progress is measured; null shows the spinning ring. */
export function ringFraction(it) {
  if (!it || it.stalled) return null;
  if (it.state === "downloading" && it.bytes && it.total) return Math.min(1, it.bytes / it.total);
  if (it.state === "installing" && !it.approval && typeof it.percent === "number" && String(it.source).toLowerCase() === "msstore") return it.percent / 100;
  return null;
}

export function sessionTotals(s) {
  const t = { apps: 0, done: 0, updated: 0, failed: 0, cancelled: 0, restart: 0, notApplicable: 0, queued: 0 };
  for (const it of (s && s.items) || []) {
    t.apps++;
    if (it.result) t.done++;
    if (it.result === "updated") t.updated++;
    else if (it.result === "failed") t.failed++;
    else if (it.result === "cancelled") t.cancelled++;
    else if (it.result === "notApplicable") t.notApplicable++;
    if (it.restart) t.restart++;
    if (it.state === "queued") t.queued++;
  }
  return t;
}

/** "6 apps updated", "5 apps updated, 1 failed", "2 apps already up to date" or "Updates stopped". */
export function endText(t) {
  if (!t.updated && !t.failed && t.cancelled) return "Updates stopped";
  if (!t.updated && !t.failed && t.notApplicable) return `${plural(t.notApplicable, "app", "apps")} already up to date`;
  const apps = `${fmt(t.updated)} ${t.updated === 1 ? "app" : "apps"} updated`;
  return t.failed ? `${apps}, ${fmt(t.failed)} failed` : apps;
}

/** "today, 14:02", "yesterday, 19:41" or "12 Dec, 14:02". */
export function dayTime(ms) {
  const d = new Date(ms);
  const day = (x) => new Date(x.getFullYear(), x.getMonth(), x.getDate()).getTime();
  const diff = Math.round((day(d) - day(new Date())) / 86400000);
  const hm = `${pad(d.getHours())}:${pad(d.getMinutes())}`;
  if (diff === 0) return `today, ${hm}`;
  if (diff === -1) return `yesterday, ${hm}`;
  return `${d.getDate()} ${MONTHS[d.getMonth()]}, ${hm}`;
}
