// Formatting helpers shared by every view.

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
const pad = (n) => String(n).padStart(2, "0");

export const fmt = (n) => Math.round(n || 0).toLocaleString("en-US");

export const plural = (n, one, many) => `${fmt(n)} ${n === 1 ? one : many}`;

export function fb(bytes) {
  if (bytes == null) return "—";
  const b = Math.max(0, Math.round(bytes));
  if (b < 1024) return `${b} B`;
  const kb = Math.round(b / 1024);
  if (kb < 1024) return `${kb} KB`;
  if (b < 1073741824) return `${(b / 1048576).toFixed(1)} MB`;
  return `${(b / 1073741824).toFixed(2)} GB`;
}

/** Splits a byte size into [number, unit] for the large figures. */
export function fbp(bytes) {
  const s = fb(bytes || 0);
  const i = s.lastIndexOf(" ");
  return [s.slice(0, i), s.slice(i + 1)];
}

export function clock(ms) {
  if (!ms) return "";
  const d = new Date(ms);
  return `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
}

export function mmss(ms) {
  const s = Math.max(0, Math.floor((ms || 0) / 1000));
  return `${Math.floor(s / 60)}:${pad(s % 60)}`;
}

/** Keeps the end of a long path, starting at a folder boundary when possible. */
export function tail(p, n) {
  if (!p || p.length <= n) return p || "";
  let s = p.slice(p.length - n + 1);
  const i = s.indexOf("\\");
  if (i > 0 && s.length - i > 12) s = s.slice(i);
  return "…" + s;
}

export const esc = (s) =>
  String(s ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");

export function basename(p) {
  const s = String(p || "").replace(/[\\/]+$/, "");
  const i = Math.max(s.lastIndexOf("\\"), s.lastIndexOf("/"));
  return i >= 0 ? s.slice(i + 1) : s;
}

function startOfDay(ms) {
  const d = new Date(ms);
  return new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime();
}

function dayDiff(ms) {
  return Math.round((startOfDay(ms) - startOfDay(Date.now())) / 86400000);
}

/** "Today, 12:00:04", "Yesterday, 23:34:23" or "11 Dec 2026, 12:00:02". */
export function whenLabel(ms) {
  const d = new Date(ms);
  const diff = dayDiff(ms);
  const t = clock(ms);
  if (diff === 0) return `Today, ${t}`;
  if (diff === -1) return `Yesterday, ${t}`;
  return `${d.getDate()} ${MONTHS[d.getMonth()]} ${d.getFullYear()}, ${t}`;
}

/** "13:52" today, "yesterday" or "12 Dec", for short "Checked ..." labels. */
export function shortWhen(ms) {
  const d = new Date(ms);
  const diff = dayDiff(ms);
  if (diff === 0) return `${pad(d.getHours())}:${pad(d.getMinutes())}`;
  if (diff === -1) return "yesterday";
  return `${d.getDate()} ${MONTHS[d.getMonth()]}`;
}

/** "Today at 12:00", "Tomorrow at 12:00" or "15 Dec at 12:00". */
export function nextLabel(ms) {
  const d = new Date(ms);
  const hm = `${pad(d.getHours())}:${pad(d.getMinutes())}`;
  const diff = dayDiff(ms);
  if (diff === 0) return `Today at ${hm}`;
  if (diff === 1) return `Tomorrow at ${hm}`;
  return `${d.getDate()} ${MONTHS[d.getMonth()]} at ${hm}`;
}

/** Parses "yyyy-MM-dd HH:mm:ss" as local time. */
export function parseStamp(s) {
  const m = /^(\d{4})-(\d{2})-(\d{2})[ T](\d{2}):(\d{2}):(\d{2})/.exec(s || "");
  if (!m) return null;
  return new Date(+m[1], +m[2] - 1, +m[3], +m[4], +m[5], +m[6]).getTime();
}

/** Inline Lucide icon from the sprite in index.html. */
export const ic = (name, cls = "") => `<svg class="i${cls ? " " + cls : ""}" aria-hidden="true"><use href="#i-${name}"/></svg>`;

export const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
