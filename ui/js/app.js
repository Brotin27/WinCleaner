// WinCleaner window: Cleanup (one location at a time), Installed apps, Run history and Schedule.

import { api, startLifetime } from "./api.js";
import { fmt, plural, fb, fbp, clock, mmss, tail, esc, basename, whenLabel, ic, sleep } from "./format.js";
import { ORDER, TARGETS, REASON_TEXT, BROWSER_SHORT, RESULTS, FILTERS } from "./targets.js";
import { createRun, applyLines, settleRun, runFromHistory } from "./run-model.js";
import { createLogView } from "./log-view.js";
import { createGlyph } from "./glyph.js";
import { createSheets } from "./dialogs.js";
import { createSound } from "./sound.js";
import { createSettings } from "./settings.js";
import { createInstalledApps } from "./apps.js";
import { createUpdates } from "./updates.js";
import { createUpdateCenter } from "./update-center.js";
import { CATS, CAT_NAME, appIconUrl, joinNames, recordPath, pathHTML, installIconFallback } from "./apps-model.js";

const gsap = window.gsap;
const RM = matchMedia("(prefers-reduced-motion: reduce)").matches;
const $ = (id) => document.getElementById(id);
const app = $("app");
const EMPTY = Object.freeze([]);
const RING = 182.2;

const STATE_SUFFIX = { stopped: ", stopped", failed: ", failed", interrupted: ", interrupted", running: ", in progress" };
const STATE_LABEL = { running: "Running", stopped: "Stopped", failed: "Failed", interrupted: "Interrupted" };
const STATE_DOT = { running: "var(--accent)", stopped: "var(--orange)", failed: "var(--red)", interrupted: "var(--label-tertiary)" };
const VIEW_TITLES = { cleanup: "Cleanup", apps: "Installed apps", updates: "Update center", schedule: "Schedule", history: "Run history" };

const S = {
  config: null,
  detect: null,
  task: null,
  history: [],
  logsDir: "",
  view: "cleanup",
  mode: "idle", // idle: latest scan | run: visible run | saved: a run from history
  prevMode: "idle",
  live: null,
  scanRun: null,
  saved: null,
  sel: "userTemp",
  tab: "log",
  filter: "all",
  follow: true,
  newCount: 0,
  freshRunId: null,
  elevating: false,
  adminWorker: false,
};

const sound = createSound();
const sheets = createSheets($("scrim"));
const glyph = createGlyph($("dGl"));

// ---------------------------------------------------------------- notice

let noticeTimer = 0;
function notify(text, kind = "info") {
  const n = $("notice");
  n.setAttribute("role", kind === "err" ? "alert" : "status");
  n.setAttribute("aria-live", kind === "err" ? "assertive" : "polite");
  $("noticeT").textContent = text;
  $("noticeI").setAttribute("href", kind === "err" ? "#i-circle-alert" : "#i-circle-check");
  n.className = `notice ${kind}`;
  n.hidden = false;
  gsap.killTweensOf(n);
  if (!RM) gsap.fromTo(n, { autoAlpha: 0, y: 10 }, { autoAlpha: 1, y: 0, duration: 0.25, ease: "power2.out" });
  clearTimeout(noticeTimer);
  noticeTimer = setTimeout(() => {
    const hide = () => {
      n.hidden = true;
      gsap.set(n, { clearProps: "opacity,visibility,transform" });
    };
    if (RM) hide();
    else gsap.to(n, { autoAlpha: 0, y: 6, duration: 0.2, onComplete: hide });
  }, 4200);
}

/** Screen-reader announcement for run starts and ends (the big numbers are not live). */
function announce(text) {
  const el = $("srStatus");
  el.textContent = "";
  setTimeout(() => {
    el.textContent = text;
  }, 60);
}

const settings = createSettings({ S, sound, sheets, notify });

// ---------------------------------------------------------------- state helpers

const metaOf = (key) => (S.detect && S.detect.targets.find((t) => t.key === key)) || null;
const isEligible = (key) => {
  const m = metaOf(key);
  return !m || m.eligible !== false;
};

// Cleanup locations: the six built-in ones, then the apps added in Installed apps (app-<id>).
// A one-time app data reset has a location of its own (reset-<id>).
const isAppKey = (key) => key.startsWith("app-");
const isResetKey = (key) => key.startsWith("reset-");
const appIdOf = (key) => key.slice(key.indexOf("-") + 1);

const isIncluded = (key) => {
  if (!S.config) return false;
  if (isAppKey(key)) {
    const e = S.config.apps && S.config.apps[appIdOf(key)];
    return !!e && e.enabled !== false;
  }
  if (isResetKey(key)) return true;
  return !!(S.config.targets && S.config.targets[key]);
};
const liveRunning = () => !!(S.live && !S.live.ended);
const profileOn = (p) => S.config.browserProfiles[p.key] !== false;

function detectKeys() {
  const apps = S.detect ? S.detect.targets.filter((t) => t.kind === "app").map((t) => t.key) : [];
  return ORDER.concat(apps);
}

function runKeys(run) {
  if (!run) return null;
  const keys = Object.keys(run.meta);
  if (keys.length) return keys;
  if (run.action === "reset" && run.appId) return [`reset-${run.appId}`];
  const seen = Object.keys(run.targets);
  return seen.length ? seen : null;
}

/** The locations listed: today's for the latest scan, the run's own for a run. */
function locKeys() {
  if (S.mode === "idle") return detectKeys();
  return runKeys(shownRun()) || detectKeys();
}

/** Name and icons of a location; app locations use the app's own icon. */
function tinfo(key, run = shownRun()) {
  if (TARGETS[key]) return TARGETS[key];
  const meta = (run && run.meta[key]) || metaOf(key) || {};
  return { name: meta.label || (isResetKey(key) ? "App data" : "App"), app: true, src: appIconUrl(meta.icon) };
}

function rowIcon(t) {
  if (!t.app) return `<span class="ic" style="color:var(${t.color})">${ic(t.icon)}</span>`;
  const img = t.src
    ? `<img src="${t.src}" alt="" width="22" height="22" decoding="async" data-fallback="tapp-fb">`
    : `<span class="tapp-fb">${ic("app-window")}</span>`;
  return `<span class="ic tapp">${img}</span>`;
}

/** Saves a settings change; on failure undoes it in the window and says why. */
function persist(patch, revert) {
  return api.saveConfig(patch).catch((e) => {
    if (revert) {
      revert();
      updRows(true);
      updHero();
      updHead();
      if (S.tab === "scope") renderScope();
    }
    notify(e.message, "err");
  });
}

const restoreKey = (obj, key, before) => {
  if (before === undefined) delete obj[key];
  else obj[key] = before;
};

function shownRun() {
  if (S.mode === "saved") return S.saved ? S.saved.run : null;
  if (S.mode === "run") return S.live;
  return S.scanRun;
}

function setHTML(el, html) {
  if (el._html !== html) {
    el._html = html;
    el.innerHTML = html;
  }
}

/** Location state for the shown run: act, done, wait, stop, excl, confirm, skip, lock or none. */
function tState(run, key) {
  const ts = run && run.targets[key];
  if (ts) {
    switch (ts.state) {
      case "active":
        return run.ended ? "stop" : "act";
      case "done":
        return "done";
      case "stopped":
        return "stop";
      case "excluded":
        return "excl";
      case "skipped":
        return ts.reason === "confirm" ? "confirm" : "lock";
      default:
        return run.ended ? "skip" : "wait";
    }
  }
  if (!isEligible(key)) return "lock";
  if (!run) return "none";
  return run.ended ? "skip" : "wait";
}

function lockReason(run, key) {
  const ts = run && run.targets[key];
  const meta = metaOf(key);
  return (ts && ts.reason) || (meta && meta.reason) || "admin";
}

function workTargets(run) {
  return (runKeys(run) || ORDER).filter((k) => {
    const st = run.targets[k] && run.targets[k].state;
    return st && st !== "excluded" && st !== "skipped";
  });
}

function idleTotals() {
  const run = S.scanRun;
  let bytes = 0;
  let files = 0;
  let locs = 0;
  for (const key of detectKeys()) {
    if (!isIncluded(key) || !isEligible(key)) continue;
    locs++;
    const ts = run && run.targets[key];
    if (ts) {
      bytes += ts.foundBytes;
      files += ts.found;
    }
  }
  return { bytes, files, locs };
}

// ---------------------------------------------------------------- number tweens

const heroVal = { v: 0 };
const detVal = { v: 0 };

function paintHero() {
  const [n, u] = fbp(heroVal.v);
  $("gN").textContent = n;
  $("gU").textContent = u;
}

function paintDet() {
  const [n, u] = fbp(detVal.v);
  $("dN").textContent = n;
  $("dU").textContent = u;
}

function tweenNum(obj, to, paint, instant) {
  if (instant || RM) {
    gsap.killTweensOf(obj);
    obj.v = to;
    paint();
  } else if (obj.v !== to) {
    gsap.to(obj, { v: to, duration: 0.35, ease: "power1.out", overwrite: true, onUpdate: paint });
  }
}

// ---------------------------------------------------------------- hero

let actKey = "";

function setActions(key) {
  if (key === actKey) return;
  actKey = key;
  const g = $("gAct");
  if (key === "idle") {
    g.innerHTML =
      '<button class="btn btn-gray btn-sm" type="button" data-act="scan" title="Scan (Ctrl+R)">Scan</button>' +
      '<button class="btn btn-filled btn-sm" type="button" data-act="clean" title="Clean now (Ctrl+Enter)">Clean now</button>';
  } else if (key === "stop") {
    g.innerHTML = '<button class="btn btn-gray btn-sm" type="button" data-act="stop">Stop</button>';
  } else if (key === "stopping") {
    g.innerHTML = '<button class="btn btn-gray btn-sm" type="button" disabled>Stop</button>';
  } else if (key === "done") {
    g.innerHTML = '<button class="btn btn-filled btn-sm" type="button" data-act="done">Done</button>';
  } else {
    g.innerHTML = "";
  }
}

function updHero(instant = false) {
  const run = shownRun();
  let title = "";
  let icon = null;
  let color = "";
  let aside = "";
  let num = 0;
  let lbl = "";
  let acts = "none";
  let track = null;
  let bottom = "";

  if (S.mode === "idle") {
    const t = idleTotals();
    title = "Reclaimable storage";
    icon = "hard-drive";
    color = "var(--accent)";
    num = t.bytes;
    if (run && !run.ended) aside = '<span class="spin mini"></span>Updating';
    else if (run && run.endedAt) aside = `Scanned ${clock(run.endedAt).slice(0, 5)}`;
    bottom = run ? `${plural(t.files, "file", "files")} in ${plural(t.locs, "location", "locations")}` : "Not scanned yet";
    acts = "idle";
  } else if (S.mode === "saved") {
    const auto = run.mode === "auto";
    const reset = run.action === "reset";
    title = (reset ? "App data reset" : auto ? "Scheduled run" : "Manual run") + (STATE_SUFFIX[run.state] || "");
    icon = reset ? "rotate-ccw" : auto ? "calendar-clock" : "mouse-pointer-click";
    color = "var(--label-secondary)";
    num = run.totals.freed;
    lbl = "freed";
    aside = run.endedAt && run.startedAt ? `Took ${mmss(run.endedAt - run.startedAt)}` : "";
    const planned = (run.plan && run.plan.files) || run.totals.proc;
    track = planned ? run.totals.proc / planned : 1;
    bottom = `${fmt(run.totals.del)} of ${plural(planned, "file", "files")} deleted`;
  } else {
    const scan = run.action === "scan";
    const reset = run.action === "reset";
    num = scan ? run.totals.foundBytes : run.totals.freed;
    lbl = scan ? "found" : "freed";
    if (!run.ended) {
      const active = run.active ? tinfo(run.active, run).name : null;
      if (run.stopRequested) title = "Stopping";
      else if (active) title = `${scan ? "Scanning" : reset ? "Resetting" : "Cleaning"} ${active}`;
      else title = scan ? "Starting scan" : "Listing files";
      aside = mmss(Date.now() - (run.startedAt || Date.now()));
      acts = run.stopRequested ? "stopping" : "stop";
    } else {
      aside = `Took ${mmss((run.endedAt || Date.now()) - (run.startedAt || Date.now()))}`;
      acts = "done";
      if (run.state === "completed") {
        title = scan ? "Scan complete" : reset ? "Reset complete" : "Completed";
        icon = "circle-check";
        color = "var(--green)";
      } else if (run.state === "stopped") {
        title = "Stopped";
        icon = "circle-stop";
        color = "var(--orange)";
      } else {
        title = "Failed";
        icon = "circle-alert";
        color = "var(--red)";
      }
    }
    if (scan) {
      const work = workTargets(run);
      const finished = work.filter((k) => ["done", "stopped"].includes(run.targets[k].state)).length;
      track = run.ended && run.state === "completed" ? 1 : work.length ? finished / work.length : 0;
      bottom = `${plural(run.totals.found, "file", "files")} found`;
    } else {
      const planned = (run.plan && run.plan.files) || 0;
      track = planned ? run.totals.proc / planned : run.ended ? 1 : 0;
      bottom = run.plan ? `${fmt(run.totals.proc)} of ${plural(planned, "file", "files")}` : listingText(run);
    }
  }

  $("gTxt").textContent = title;
  $("gSpin").hidden = !!icon;
  $("gIc").hidden = !icon;
  if (icon) {
    setHTML($("gIc"), ic(icon));
    $("gIc").style.color = color;
  }
  setHTML($("gEl"), aside);
  $("gL").textContent = lbl;
  tweenNum(heroVal, num, paintHero, instant);
  $("gTrack").hidden = track === null;
  if (track !== null) $("gFill").style.width = `${Math.min(100, Math.max(0, track * 100))}%`;
  $("gPT").textContent = bottom;
  setActions(acts);
  const done = S.mode === "saved" || (S.mode === "run" && run.ended && run.state === "completed");
  app.classList.toggle("done", done);
}

function listingText(run) {
  const n = run.listing ? Object.values(run.listing).reduce((a, b) => a + b, 0) : 0;
  return n ? `Listing files, ${fmt(n)} so far` : "Listing files";
}

function bounceHero() {
  if (!RM) gsap.fromTo("#gh", { scale: 0.98 }, { scale: 1, duration: 0.5, ease: "elastic.out(1,.5)", clearProps: "transform" });
}

function celebrate() {
  if (RM) return;
  gsap.fromTo($("gNum"), { scale: 1 }, { scale: 1.07, duration: 0.16, yoyo: true, repeat: 1, ease: "power2.out", transformOrigin: "0% 80%" });
  gsap
    .timeline()
    .to("#appIcon", { scaleX: 1.16, scaleY: 0.8, duration: 0.12, ease: "power2.in" })
    .to("#appIcon", { scaleX: 0.94, scaleY: 1.1, duration: 0.12, ease: "power2.out" })
    .to("#appIcon", { scaleX: 1, scaleY: 1, duration: 0.6, ease: "elastic.out(1,.4)" });
}

// ---------------------------------------------------------------- location list

let rowCache = {};
let rowsSig = "";

/** Builds the location rows, only when the listed locations or their names changed. */
function buildRows() {
  const run = shownRun();
  const infos = locKeys().map((key) => [key, tinfo(key, run)]);
  const sig = infos.map(([key, t]) => `${key}:${t.name}:${t.src || ""}`).join("|");
  if (sig === rowsSig) return false;
  rowsSig = sig;
  rowCache = {};
  $("tList").innerHTML = infos
    .map(([key, t]) => {
      // A reset is not something to include or exclude: its row has no switch.
      const sw = isResetKey(key)
        ? "<span></span>"
        : `<label class="switch"><input type="checkbox" role="switch" aria-label="Include ${esc(t.name)} in cleanup"><span></span></label>`;
      return (
        `<li class="trow" role="option" tabindex="-1" data-k="${esc(key)}" aria-selected="false">` +
        rowIcon(t) +
        `<div style="min-width:0"><div class="tt">${esc(t.name)}</div><div class="ts tnum"></div></div>${sw}</li>`
      );
    })
    .join("");
  return true;
}

/** Keeps the selection on a location the list shows. */
function ensureSel() {
  const keys = locKeys();
  if (keys.includes(S.sel)) return;
  S.sel = keys.find((k) => isEligible(k) && isIncluded(k)) || keys[0];
}

function syncSelection() {
  for (const li of $("tList").children) {
    const on = li.dataset.k === S.sel;
    li.setAttribute("aria-selected", String(on));
    li.tabIndex = on ? 0 : -1;
  }
}

function rowSub(key) {
  const run = shownRun();
  const st = tState(run, key);
  const ts = run && run.targets[key];
  if (st === "lock") return `<span class="w">${esc(REASON_TEXT[lockReason(run, key)] || "Unavailable")}</span>`;

  if (S.mode === "idle") {
    if (st === "act") return `<span class="spin mini"></span>${plural(ts.found, "file", "files")} found`;
    if (st === "done") return ts.found ? `${fb(ts.foundBytes)}, ${plural(ts.found, "file", "files")}` : "Empty";
    if (st === "wait") return "Waiting";
    if (st === "stop") return ts && ts.found ? `${fb(ts.foundBytes)}, scan stopped` : "Scan stopped";
    return "Not scanned";
  }

  const scan = run.action === "scan";
  switch (st) {
    case "act":
      return scan
        ? `<span class="spin mini"></span>${plural(ts.found, "file", "files")} found`
        : `<span class="spin mini"></span>${fmt(ts.proc)} of ${plural(ts.total, "file", "files")}`;
    case "done": {
      if (scan) {
        if (!ts.found && !ts.den && !ts.fail) return "Empty";
        let h = `${ic("check", "ok")}Found ${fb(ts.foundBytes)}`;
        if (ts.den) h += ` <span class="d">${fmt(ts.den)} denied</span>`;
        return h;
      }
      if (!ts.proc && !ts.den && !ts.fail) return "Empty";
      let h = `${ic("check", "ok")}Freed ${fb(ts.freed)}`;
      if (ts.use) h += ` <span class="w">${fmt(ts.use)} in use</span>`;
      if (ts.den) h += ` <span class="d">${fmt(ts.den)} denied</span>`;
      if (ts.fail) h += ` <span class="d">${fmt(ts.fail)} failed</span>`;
      return h;
    }
    case "wait":
      return !scan && ts && run.plan ? `Waiting, ${plural(ts.total, "file", "files")}` : "Waiting";
    case "excl":
      return '<span class="m">Not included</span>';
    case "confirm":
      return '<span class="m">Skipped, not confirmed</span>';
    case "stop":
      if (ts && (scan ? ts.found : ts.proc)) return scan ? `Stopped, found ${fb(ts.foundBytes)}` : `Stopped, freed ${fb(ts.freed)}`;
      return "Stopped";
    case "skip":
      return '<span class="m">Not processed</span>';
    default:
      return "";
  }
}

function updRows(force = false) {
  const run = shownRun();
  for (const li of $("tList").children) {
    const key = li.dataset.k;
    const ts = run && run.targets[key];
    const st = tState(run, key);
    const sig = [S.mode, run && run.runId, st, ts && ts.proc, ts && ts.found, ts && ts.freed, run && run.ended, run && !!run.plan, isIncluded(key), isEligible(key)].join("|");
    if (!force && rowCache[key] === sig) continue;
    rowCache[key] = sig;
    li.querySelector(".ts").innerHTML = rowSub(key);
    const inp = li.querySelector("input");
    if (!inp) continue;
    inp.checked = S.mode === "saved" ? !!(ts ? ts.included : isIncluded(key)) && st !== "lock" : isIncluded(key) && isEligible(key);
    inp.disabled = !isEligible(key) || S.mode === "saved" || liveRunning();
  }
}

function setIncluded(key, on) {
  if (isAppKey(key)) {
    const id = appIdOf(key);
    const entry = S.config.apps && S.config.apps[id];
    if (!entry) return;
    const before = entry.enabled;
    entry.enabled = on;
    persist({ apps: { [id]: { enabled: on } } }, () => {
      entry.enabled = before;
    });
  } else {
    const before = S.config.targets[key];
    S.config.targets[key] = on;
    persist({ targets: { [key]: on } }, () => restoreKey(S.config.targets, key, before));
  }
  updRows(true);
  updHero();
  updHead();
  if (S.tab === "scope") renderScope();
}

// ---------------------------------------------------------------- detail header

function includedProfileNames(meta, fromRun) {
  const out = [];
  for (const b of (meta && meta.browsers) || []) {
    const inc = (b.profiles || []).filter((p) => (fromRun ? p.included : profileOn(p)));
    if (inc.length) out.push(`${b.name}, ${inc.length === 1 ? inc[0].name : plural(inc.length, "profile", "profiles")}`);
  }
  return out;
}

function locationText(key, run) {
  const fromRun = !!(run && run.meta[key] && S.mode !== "idle");
  const meta = (fromRun && run.meta[key]) || metaOf(key);
  if (!meta) return "";
  if (isAppKey(key) || isResetKey(key)) {
    const n = (meta.records && meta.records.length) || (meta.paths || []).length;
    if (isResetKey(key)) return n ? `App data, ${plural(n, "folder", "folders")}` : "App data";
    const names = joinNames(CATS.filter((c) => meta.categories && meta.categories[c.key]).map((c) => c.name));
    if (!names) return "No categories selected";
    return n ? `${names}, ${plural(n, "folder", "folders")}` : names;
  }
  if (key === "browserCache") {
    if (meta.profiles && !meta.browsers) return meta.profiles.join("; ") || "No profiles recorded";
    const names = includedProfileNames(meta, fromRun);
    return names.length ? names.join("; ") : "No browser profiles selected";
  }
  const paths = meta.paths || [];
  if (key === "recycleBin") {
    if (!paths.length) return "No Recycle Bin folders on fixed drives";
    if (paths.length === 1) return paths[0];
    return `${paths[0]} and ${plural(paths.length - 1, "more drive", "more drives")}`;
  }
  return paths[0] || "";
}

function firstPath(key) {
  const meta = metaOf(key);
  return (meta && meta.paths && meta.paths[0]) || null;
}

function canOpen(key) {
  // An app has several folders; its Scope tab lists them.
  if (isAppKey(key) || isResetKey(key)) return false;
  if (!isEligible(key)) return false;
  if (key === "recycleBin") {
    const meta = metaOf(key);
    return !!(meta && meta.paths && meta.paths.length);
  }
  return !!firstPath(key);
}

function renderHead() {
  const t = tinfo(S.sel);
  if (t.app) glyph.mountApp(t.src);
  else glyph.mount(t.glyph, t.color);
  $("dT").textContent = t.name;
  updHead(true);
}

function updHead(instant = false) {
  const run = shownRun();
  const key = S.sel;
  const ts = run && run.targets[key];
  const st = tState(run, key);
  const scanLike = S.mode === "idle" || (run && run.action === "scan");

  const loc = locationText(key, run);
  $("dP").textContent = loc;
  $("dP").title = loc;

  let perm;
  if (st === "lock") perm = `<span class="badge">${esc(REASON_TEXT[lockReason(run, key)] || "Unavailable")}</span>`;
  else if (!ts || st === "none") perm = `<span class="perm">${S.mode === "idle" ? "Not scanned" : ""}</span>`;
  else if (scanLike) perm = `<span class="perm tnum">${plural(ts.found, "file", "files")}</span>`;
  else perm = `<span class="perm tnum">${fmt(ts.proc)} of ${plural(ts.total || ts.proc, "file", "files")}</span>`;
  setHTML($("dPerm"), perm);
  $("bOpen").hidden = S.mode === "saved" || !canOpen(key);

  let v = 0;
  let sub = "";
  let muted = false;
  if (st === "lock") {
    sub = "Not processed";
    muted = true;
  } else if (S.mode === "idle") {
    v = (ts && ts.foundBytes) || 0;
    sub = isIncluded(key) ? "Reclaimable" : "Not included";
    muted = !isIncluded(key);
  } else if (run.action === "scan") {
    v = (ts && ts.foundBytes) || 0;
    sub = "Found";
  } else {
    v = (ts && ts.freed) || 0;
    if (st === "excl") sub = "Not included";
    else if (st === "confirm") sub = "Not confirmed";
    else sub = "Freed";
    muted = st === "excl" || st === "confirm";
  }
  $("dNum").classList.toggle("muted", muted);
  $("dS").textContent = sub;
  tweenNum(detVal, v, paintDet, instant);

  let p = 0;
  let color = "var(--accent)";
  let indet = false;
  if (st === "act") {
    if (scanLike) {
      indet = true;
      p = 0.25;
    } else {
      p = ts.total ? ts.proc / ts.total : 0;
    }
  } else if (st === "done" && S.mode !== "idle") {
    p = 1;
    color = "var(--green)";
  } else if (st === "stop") {
    p = ts && ts.total ? ts.proc / ts.total : 0;
    color = "var(--orange)";
  }
  $("dRing").setAttribute("stroke-dashoffset", String(RING * (1 - Math.min(1, p))));
  $("dRing").setAttribute("stroke", color);
  $("dRingSvg").classList.toggle("indet", indet);
  glyph.set(st === "act" ? "act" : st === "done" && S.mode !== "idle" ? "done" : "idle", !instant);
}

// ---------------------------------------------------------------- log

let fcache = null;

function currentList() {
  const run = shownRun();
  const ts = run && run.targets[S.sel];
  const src = (ts && ts.list) || EMPTY;
  if (S.filter === "all") return src;
  if (!fcache || fcache.src !== src || fcache.filter !== S.filter) fcache = { src, filter: S.filter, n: 0, out: [] };
  for (let i = fcache.n; i < src.length; i++) if (src[i].result === S.filter) fcache.out.push(src[i]);
  fcache.n = src.length;
  return fcache.out;
}

const rootCache = new WeakMap();

function rootsFor(run, key) {
  let m = rootCache.get(run);
  if (!m) {
    m = {};
    rootCache.set(run, m);
  }
  if (m[key]) return m[key];
  const meta = (run && run.meta[key]) || metaOf(key);
  const roots = [];
  if (key === "browserCache") {
    for (const b of (meta && meta.browsers) || []) {
      for (const p of b.profiles || []) {
        for (const d of p.dirs || []) roots.push([d.path, `${BROWSER_SHORT[b.id] || b.name}\\${p.name}\\${basename(d.path)}`]);
      }
    }
  } else if (isAppKey(key) || isResetKey(key)) {
    const recs = (meta && meta.records) || [];
    const paths = recs.length ? recs.map((r) => r.path) : (meta && meta.paths) || [];
    for (const p of paths) roots.push([p, basename(p)]);
  } else {
    for (const p of (meta && meta.paths) || []) roots.push([p, ""]);
  }
  roots.sort((a, b) => b[0].length - a[0].length);
  m[key] = roots.map(([p, label]) => [p.toLowerCase(), label, p.length]);
  return m[key];
}

function displayPath(run, r) {
  if (r.target === "recycleBin" && r.orig) return basename(r.orig) + (r.dir ? "\\" : "");
  const low = r.path.toLowerCase();
  for (const [root, label, len] of rootsFor(run, r.target)) {
    if (low.startsWith(root)) {
      const rest = r.path.slice(len).replace(/^\\+/, "");
      if (label) return rest ? `${label}\\${rest}` : label;
      return rest || r.path;
    }
  }
  return r.path;
}

function rowHTML(r, i, count) {
  const res = RESULTS[r.result] || RESULTS.failed;
  const name = displayPath(shownRun(), r);
  return (
    `<div class="dr" role="listitem" tabindex="0" data-i="${i}" aria-setsize="${count}" aria-posinset="${i + 1}">` +
    `<span class="lt tnum">${clock(r.ts)}</span>` +
    `<span class="lp" title="${esc(r.path)}"><bdi>${esc(tail(name, 80))}</bdi></span>` +
    `<span class="ls tnum">${r.size == null ? "—" : fb(r.size)}</span>` +
    `<span class="lres ${res.cls}">${ic(res.icon)}${r.loc ? "Folder " + res.label.toLowerCase() : res.label}</span></div>`
  );
}

const logView = createLogView($("lgBody"), $("lgEmpty"), {
  rowHTML,
  onOpen: (r) => r && openRecord(r),
  onScrollState: (atBottom) => {
    const run = shownRun();
    if (!run || run.ended || S.mode === "saved") return;
    if (atBottom && !S.follow) setFollow(true);
    else if (!atBottom && S.follow) {
      S.follow = false;
      updFollowBtn();
    }
  },
});

function emptyTextFor(run, key) {
  const st = tState(run, key);
  if (st === "lock") {
    const reason = lockReason(run, key);
    if (reason === "admin") return "Turn on Admin mode to include this location";
    if (reason === "notInstalled") return "This app is not installed on this PC any more";
    if (reason === "noFolders") return "None of the selected categories has folders on this PC";
    if (reason === "noCategories") return "No categories are selected for this app";
    if (reason === "noData") return "This app has no app data folders";
    return "This location could not be read";
  }
  if (st === "excl") return "Not included in this run";
  if (st === "confirm") return "The Recycle Bin was not emptied in this run";
  if (st === "wait") return "Waiting for this location";
  if (st === "act") return "Listing files";
  if (st === "skip") return "This location was not processed";
  return "No files in this location";
}

function setFilterOptions() {
  const run = shownRun();
  const kind = run && run.action !== "scan" && S.mode !== "idle" ? "clean" : "scan";
  const sel = $("dF");
  if (sel.dataset.kind === kind) return;
  sel.dataset.kind = kind;
  sel.innerHTML = FILTERS[kind].map(([v, l]) => `<option value="${v}">${l}</option>`).join("");
  S.filter = "all";
  fcache = null;
}

function updCount() {
  const run = shownRun();
  const ts = run && run.targets[S.sel];
  $("dCount").textContent = ts && ts.list.length ? plural(ts.list.length, "record", "records") : "";
}

function fullLog(position) {
  const run = shownRun();
  const ts = run && run.targets[S.sel];
  const list = currentList();
  updCount();
  let emptyText = "";
  if (S.mode === "saved" && S.saved && S.saved.loading) emptyText = "Loading log";
  else if (S.mode === "saved" && S.saved && !S.saved.hasLog) emptyText = "No file records were saved for this run";
  else if (!run) emptyText = "Scan to list the files in this location";
  else if (!list.length) emptyText = ts && ts.list.length ? "No matching records" : emptyTextFor(run, S.sel);
  logView.set(list, { emptyText, position: position || (following() ? "bottom" : "top") });
  S.newCount = 0;
  updNew();
}

function appendLog(batch) {
  updCount();
  if (S.tab !== "log") return;
  const list = currentList();
  if (logView.items !== list) {
    fullLog();
    return;
  }
  let mine = 0;
  for (const r of batch) if (r.target === S.sel && (S.filter === "all" || r.result === S.filter)) mine++;
  if (!mine) return;
  logView.grew({ follow: following(), animate: true });
  if (!following() && S.mode === "run") {
    S.newCount += mine;
    updNew();
  }
}

/** The log follows new records only for a visible run in progress. */
function following() {
  return S.follow && S.mode === "run" && liveRunning();
}

function updNew() {
  const b = $("bNew");
  if (!b) return;
  b.hidden = !S.newCount;
  b.textContent = `${fmt(S.newCount)} new`;
}

function updFollowBtn() {
  const b = $("bFollow");
  if (b) b.setAttribute("aria-pressed", String(S.follow));
}

function setFollow(on) {
  S.follow = on;
  updFollowBtn();
  if (on) {
    S.newCount = 0;
    updNew();
    logView.toBottom();
  }
}

// ---------------------------------------------------------------- footer

let ftSig = "";

function updFt() {
  const run = shownRun();
  const sig = [S.mode, run && run.runId, run && run.ended, run && run.state, run && run.logFile, S.saved && S.saved.hasLog, run && run.error].join("|");
  if (sig === ftSig) return;
  ftSig = sig;
  const f = $("dFt");
  if (!run) {
    f.innerHTML = "";
    return;
  }
  if (!run.ended && S.mode !== "saved") {
    f.innerHTML =
      `<button class="follow" id="bFollow" type="button" aria-pressed="${S.follow}"><span class="ic">${ic("arrow-down-to-line")}</span>Follow latest</button>` +
      '<button class="plain" id="bNew" type="button" hidden></button>' +
      `<span class="save">${ic("file-text")}<span>Writing to ${esc(run.logFile || "log")}</span></span>`;
    updNew();
    return;
  }
  const hasLog = S.mode === "saved" ? S.saved.hasLog : !!run.logFile;
  const fileBtn = hasLog && run.logFile
    ? `<button class="plain" type="button" data-act="showlog" title="Show in Explorer">${ic("file-text")}${esc(run.logFile)}</button>`
    : "";
  let right = "";
  if (run.state === "failed" && run.error) right = `<span class="save err">${ic("circle-alert")}<span>${esc(run.error)}</span></span>`;
  else if (S.mode === "saved") right = hasLog ? "" : '<span class="save">No log file for this run</span>';
  else if (run.action !== "scan") right = `<span class="save"><span class="ic" style="color:var(--green)">${ic("circle-check")}</span><span>Saved to Run history</span></span>`;
  else right = '<span class="save">Kept until the next scan</span>';
  f.innerHTML = fileBtn + right;
}

// ---------------------------------------------------------------- scope

function switchHTML(attrs, checked, disabled, label) {
  return `<label class="switch"><input type="checkbox" role="switch" ${attrs} ${checked ? "checked" : ""} ${disabled ? "disabled" : ""} aria-label="${esc(label)}"><span></span></label>`;
}

/** An app location: whether it is included, and the folders of its saved categories. */
function appScopeHTML(key) {
  const run = shownRun();
  const saved = S.mode === "saved";
  const meta = (S.mode !== "idle" && run && run.meta[key]) || metaOf(key) || {};
  const ts = run && run.targets[key];
  const id = appIdOf(key);
  const name = meta.label || "App";
  const ro = saved || liveRunning();
  const eligible = saved ? tState(run, key) !== "lock" : isEligible(key);
  const included = saved ? !!(ts && ts.included) : isIncluded(key);
  let h = '<div><div class="sc-g">';
  h += `<div class="sc-r"><div class="sc-t">Included in cleanup</div>${switchHTML('data-scope="include"', included && eligible, ro || !eligible, `Include ${name} in cleanup`)}</div>`;
  h += "</div></div>";

  const cats = CATS.filter((c) => meta.categories && meta.categories[c.key]);
  const recs = meta.records || [];
  const covered = meta.covered || [];
  const paths = meta.paths || [];
  let rows = "";
  if (recs.length || covered.length || !paths.length) {
    for (const c of cats) {
      let sub = recs
        .filter((r) => r.category === c.key)
        .map((r) => `<div class="sc-s path">${pathHTML(recordPath(r))}</div>`)
        .join("");
      for (const r of covered.filter((x) => x.category === c.key)) {
        sub += `<div class="sc-s path">${pathHTML(recordPath(r))}</div><div class="sc-s wrap sc-by">Cleaned with ${esc(r.by)}</div>`;
      }
      rows += `<div class="sc-r"><div style="min-width:0"><div class="sc-t">${c.name}</div>${sub || '<div class="sc-s wrap">No folders on this PC</div>'}</div></div>`;
    }
  } else {
    // Older history entries keep only the folder list.
    rows =
      `<div class="sc-r"><div style="min-width:0"><div class="sc-t">${esc(joinNames(cats.map((c) => c.name)) || "Folders")}</div>` +
      `${paths.map((p) => `<div class="sc-s path">${pathHTML(p)}</div>`).join("")}</div></div>`;
  }
  if (!rows) rows = '<div class="sc-r off"><div><div class="sc-s wrap">No categories selected</div></div></div>';
  h += `<div><div class="sc-h">Categories</div><div class="sc-g">${rows}</div></div>`;
  if (meta.running) h += `<p class="sc-note">${esc(name)} is running. Files it is using stay in place and are logged as In use.</p>`;

  if (!saved) {
    const gone = meta.reason === "notInstalled";
    h +=
      '<div><div class="sc-g"><div class="sc-r"><div style="min-width:0">' +
      `<div class="sc-t">${gone ? "App not found" : "Categories and folders"}</div>` +
      `<div class="sc-s wrap">${gone ? "This app is not installed on this PC any more." : "Change them in Installed apps."}</div></div>` +
      (gone
        ? `<button class="btn btn-gray btn-sm" type="button" data-act="removeapp" data-id="${esc(id)}"${ro ? " disabled" : ""}>Remove</button>`
        : `<button class="btn btn-gray btn-sm" type="button" data-act="editapp" data-id="${esc(id)}">Edit in Installed apps</button>`) +
      "</div></div></div>";
  }
  return h;
}

/** A one-time app data reset: what it is, and the app data folders it deleted from. */
function resetScopeHTML(key) {
  const run = shownRun();
  const meta = (run && run.meta[key]) || {};
  const recs = meta.records || [];
  const paths = recs.length ? recs.map((r) => r.path) : meta.paths || [];
  let h =
    '<div><div class="sc-g"><div class="sc-r"><div style="min-width:0"><div class="sc-t">One-time app data reset</div>' +
    '<div class="sc-s wrap">Confirmed in Installed apps. Clean now and scheduled runs never reset app data.</div></div></div></div></div>';
  const list = paths.length
    ? paths.map((p) => `<div class="sc-r"><div style="min-width:0"><div class="sc-s path">${pathHTML(p)}</div></div></div>`).join("")
    : '<div class="sc-r off"><div><div class="sc-s">No folders recorded</div></div></div>';
  h += `<div><div class="sc-h">App data folders</div><div class="sc-g">${list}</div></div>`;
  if (meta.running) {
    const name = esc(meta.label || "The app");
    h += run && !run.ended
      ? `<p class="sc-note">${name} is running. Files it is using stay in place and are logged as In use.</p>`
      : `<p class="sc-note">${name} was running. Files it was using stayed in place and are logged as In use.</p>`;
  }
  return h;
}

// A saved run shows the settings it ran with, taken from its log, not today's settings.
function scopeHTML() {
  const key = S.sel;
  if (isAppKey(key)) return appScopeHTML(key);
  if (isResetKey(key)) return resetScopeHTML(key);
  const t = TARGETS[key];
  const saved = S.mode === "saved";
  const run = shownRun();
  const ts = run && run.targets[key];
  const snap = saved && run ? run.meta[key] || null : null;
  const meta = snap && (snap.browsers || (snap.paths && snap.paths.length)) ? snap : metaOf(key);
  const ro = saved || liveRunning();
  const eligible = saved ? tState(run, key) !== "lock" : isEligible(key);
  const included = saved ? !!(ts && ts.included) : isIncluded(key);
  const askOn = saved && snap && typeof snap.ask === "boolean" ? snap.ask : S.config.recycleBinAsk;
  const items = (saved && snap && snap.items) || S.config.browserItems;
  const profileChecked = (p) => (saved && snap && snap.browsers ? !!p.included : profileOn(p));
  let h = '<div><div class="sc-g">';
  h += `<div class="sc-r"><div class="sc-t">Included in cleanup</div>${switchHTML('data-scope="include"', included && eligible, ro || !eligible, `Include ${t.name} in cleanup`)}</div>`;
  const paths = key === "browserCache" ? [] : (meta && meta.paths) || [];
  if (paths.length) {
    h += `<div class="sc-r"><div style="min-width:0"><div class="sc-t">${paths.length > 1 ? "Locations" : "Location"}</div>${paths.map((p) => `<div class="sc-s">${esc(p)}</div>`).join("")}</div></div>`;
  } else if (key === "recycleBin") {
    h += '<div class="sc-r"><div><div class="sc-t">Location</div><div class="sc-s wrap">No Recycle Bin folders on fixed drives</div></div></div>';
  }
  h += "</div></div>";

  if (key === "recycleBin") {
    h +=
      '<div><div class="sc-g"><div class="sc-r"><div><div class="sc-t">Ask before emptying</div>' +
      '<div class="sc-s wrap">Items in the Recycle Bin are deleted permanently.</div></div>' +
      `${switchHTML('data-scope="ask"', askOn, ro, "Ask before emptying")}</div></div></div>`;
  }

  if (key === "browserCache" && meta) {
    let rows = "";
    if (saved && snap && !snap.browsers && Array.isArray(snap.profiles)) {
      // Older history entries only list the profile names that were cleaned.
      for (const name of snap.profiles) {
        rows += `<div class="sc-r"><div style="min-width:0"><div class="sc-t">${esc(name)}</div></div>${switchHTML("", true, true, name)}</div>`;
      }
      if (!rows) rows = '<div class="sc-r off"><div><div class="sc-s">No profiles recorded</div></div></div>';
    }
    for (const b of rows ? [] : meta.browsers || []) {
      if (!b.installed) {
        rows += `<div class="sc-r off"><div><div class="sc-t">${esc(b.name)}</div><div class="sc-s">Not installed</div></div>${switchHTML("", false, true, b.name)}</div>`;
        continue;
      }
      for (const p of b.profiles) {
        rows +=
          `<div class="sc-r"><div style="min-width:0"><div class="sc-t">${esc(b.name)}</div><div class="sc-s wrap">${esc(p.name)}${p.dirs.length ? "" : ", no cache folders"}</div></div>` +
          `${switchHTML(`data-scope="profile" data-key="${esc(p.key)}"`, profileChecked(p), ro, `${b.name}, ${p.name}`)}</div>`;
      }
    }
    h += `<div><div class="sc-h">Browsers</div><div class="sc-g">${rows}</div></div>`;
    h +=
      '<div><div class="sc-h">Items</div><div class="sc-g">' +
      `<div class="sc-r"><div class="sc-t">Cached images and files</div>${switchHTML('data-scope="item" data-key="cache"', items.cache !== false, ro, "Cached images and files")}</div>` +
      `<div class="sc-r"><div class="sc-t">Code cache</div>${switchHTML('data-scope="item" data-key="codeCache"', items.codeCache !== false, ro, "Code cache")}</div>` +
      "</div></div>";
    h += '<p class="sc-note">Browsers can stay open. Files a browser is using stay in place and are logged as In use.</p>';
  }

  if (key === "windowsUpdate") {
    h += '<p class="sc-note">Windows Update keeps running. Files it is using stay in place and are logged as In use.</p>';
  }

  if (!saved && !eligible && meta && meta.reason === "admin") {
    h +=
      '<div><div class="sc-g"><div class="sc-r"><div><div class="sc-t">Administrator access</div>' +
      '<div class="sc-s wrap">Reading this location requires administrator rights.</div></div>' +
      `${S.detect && S.detect.isAdmin ? "" : '<button class="btn btn-gray btn-sm" type="button" data-act="admin">Admin mode</button>'}</div></div></div>`;
  }
  return h;
}

function renderScope() {
  $("dScope").innerHTML = scopeHTML();
}

let rescanTimer = 0;
function scheduleRescan() {
  clearTimeout(rescanTimer);
  rescanTimer = setTimeout(() => {
    if (S.mode === "idle" && !liveRunning() && !(S.scanRun && !S.scanRun.ended)) startRun("scan", { silent: true });
  }, 900);
}

// ---------------------------------------------------------------- tabs and selection

function setTab(t) {
  S.tab = t;
  for (const b of $("dTab").querySelectorAll("button")) {
    b.setAttribute("aria-selected", String(b.dataset.t === t));
    b.tabIndex = b.dataset.t === t ? 0 : -1;
  }
  $("dLog").hidden = t !== "log";
  $("dScope").hidden = t !== "scope";
  $("dFw").hidden = t !== "log";
  $("dCount").hidden = t !== "log";
  if (t === "scope") renderScope();
  else fullLog();
}

function select(key, focus = false) {
  if (key === S.sel) return;
  S.sel = key;
  fcache = null;
  syncSelection();
  const li = $("tList").querySelector(`[data-k="${CSS.escape(key)}"]`);
  if (focus && li) li.focus();
  else if (li) li.scrollIntoView({ block: "nearest" });
  renderHead();
  if (S.tab === "scope") renderScope();
  else fullLog();
  if (!RM) gsap.fromTo([".dh", "#dLog", "#dScope"], { autoAlpha: 0.2, y: 6 }, { autoAlpha: 1, y: 0, duration: 0.3, stagger: 0.04, ease: "power2.out", clearProps: "transform" });
}

function resetCaches() {
  rowCache = {};
  fcache = null;
  ftSig = "";
  actKey = "";
}

function showCleanup() {
  resetCaches();
  buildRows();
  ensureSel();
  setFilterOptions();
  $("dF").value = S.filter;
  syncSelection();
  updHero(true);
  updRows(true);
  renderHead();
  setTab(S.tab);
  updFt();
}

// ---------------------------------------------------------------- record sheet

let openRec = null;

function openRecord(r) {
  openRec = r;
  const res = RESULTS[r.result] || RESULTS.failed;
  const run = shownRun();
  const tile = $("rTile");
  tile.style.setProperty("--c", `var(${res.color})`);
  tile.innerHTML = ic(res.icon);
  $("rRes").textContent = r.loc ? (r.result === "denied" ? "Folder access denied" : "Folder could not be read") : res.label;
  $("rSub").textContent = `${tinfo(r.target, run).name}, ${clock(r.ts)}`;
  const rows = [["Path", r.path]];
  if (r.cat) rows.push(["Category", CAT_NAME[r.cat] || r.cat]);
  if (r.orig) rows.push(["Original", r.orig]);
  if (r.size != null) rows.push(["Size", `${fb(r.size)} (${fmt(r.size)} bytes)`]);
  if (r.freed) rows.push(["Freed", fb(r.freed)]);
  if (r.deletedAt) rows.push(["Deleted on", whenLabel(r.deletedAt)]);
  if (r.scope) rows.push(["Profile", profileLabel(run, r.scope)]);
  rows.push(["Result", r.loc ? "The folder and its contents were left in place" : res.detail]);
  if (r.code) rows.push(["Error", `${r.code}${r.msg ? ", " + r.msg : ""}`]);
  $("rKv").innerHTML = rows
    .map(([k, v]) => `<div class="kv"><dt>${k}</dt><dd${k === "Result" || k === "Error" ? ' class="wrap"' : ""}>${esc(v)}</dd></div>`)
    .join("");
  $("rShowL").textContent = r.result === "deleted" || r.result === "missing" ? "Open folder" : "Show in Explorer";
  sheets.open($("shRecord"), { initial: $("shRecord").querySelector("[data-close]") });
}

function profileLabel(run, scope) {
  const meta = (run && run.meta.browserCache) || metaOf("browserCache");
  for (const b of (meta && meta.browsers) || []) {
    for (const p of b.profiles || []) if (p.key === scope) return `${b.name}, ${p.name}`;
  }
  return scope;
}

$("rCopy").addEventListener("click", () => {
  if (!openRec) return;
  navigator.clipboard
    .writeText(openRec.path)
    .then(() => notify("Path copied", "ok"))
    .catch(() => notify("The path could not be copied", "err"));
});

$("rShow").addEventListener("click", () => {
  if (!openRec) return;
  api
    .openPath({ path: openRec.path, select: true })
    .then((d) => {
      if (!d.exact && openRec.result !== "deleted" && openRec.result !== "missing") notify("The file is gone, so its folder was opened", "info");
    })
    .catch((e) => notify(e.message, "err"));
});

// ---------------------------------------------------------------- Recycle Bin confirmation

function confirmRecycle() {
  return new Promise((resolve) => {
    const ts = S.scanRun && S.scanRun.ended && S.scanRun.targets.recycleBin;
    let text = "Its items will be deleted permanently. The other locations are cleaned either way.";
    if (ts && ts.state === "done") {
      text = ts.found
        ? `${plural(ts.found, "item", "items")}, ${fb(ts.foundBytes)}, will be deleted permanently. The other locations are cleaned either way.`
        : "The Recycle Bin looked empty at the last scan. The other locations are cleaned either way.";
    }
    $("cfP").textContent = text;
    $("cfAsk").checked = false;
    sheets.open($("shConfirm"), {
      initial: $("shConfirm").querySelector('[data-choice="cancel"]'),
      onClose: (choice) => resolve(choice === "empty" || choice === "skip" ? choice : "cancel"),
    });
  });
}

$("shConfirm").addEventListener("click", (e) => {
  const b = e.target.closest("[data-choice]");
  if (!b) return;
  const choice = b.dataset.choice;
  if ($("cfAsk").checked) {
    if (choice === "empty") {
      S.config.recycleBinAsk = false;
      persist({ recycleBinAsk: false }, () => {
        S.config.recycleBinAsk = true;
      });
    } else if (choice === "skip") {
      const before = S.config.targets.recycleBin;
      S.config.targets.recycleBin = false;
      persist({ targets: { recycleBin: false } }, () => restoreKey(S.config.targets, "recycleBin", before));
    }
  }
  sheets.close(choice);
});

// ---------------------------------------------------------------- runs

let starting = false;

function stopAndWait(run) {
  if (run.ended) return Promise.resolve();
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, 12000);
    const done = () => {
      clearTimeout(timer);
      resolve();
    };
    run.waiters = (run.waiters || []).concat(done);
    run.stopRequested = true;
    api.stopRun(run.runId).catch(done);
  });
}

function promote(run) {
  run.silent = false;
  S.live = run;
  S.mode = "run";
  S.follow = true;
  sound.cue("scan");
  if (S.view === "cleanup") {
    showCleanup();
    bounceHero();
  }
}

/** Starts a scan, a clean or an app data reset; returns the run, or null when none started. */
async function startRun(action, { silent = false, appId = null } = {}) {
  if (starting || liveRunning() || S.mode === "saved") return null;
  // Cleaning could delete the installers winget is using; scans only read.
  if (action !== "scan" && uc.isBusy()) {
    notify("Wait for the app updates to finish", "err");
    return null;
  }
  starting = true;
  try {
    const scan = S.scanRun;
    if (scan && !scan.ended && scan.silent) {
      if (silent) return null;
      if (action === "scan") {
        promote(scan);
        return scan;
      }
      await stopAndWait(scan);
    }
    if (S.mode === "run") {
      S.live = null;
      S.mode = "idle";
    }
    let confirmRecycleBin = false;
    if (action === "clean" && isIncluded("recycleBin") && isEligible("recycleBin") && S.config.recycleBinAsk) {
      const choice = await confirmRecycle();
      if (choice === "cancel") {
        if (S.view === "cleanup") showCleanup();
        return null;
      }
      confirmRecycleBin = choice === "empty";
    }
    const opts = { silent, confirmRecycleBin };
    // The reset was confirmed in its own sheet in Installed apps.
    if (action === "reset") Object.assign(opts, { appId, confirmReset: true });
    const data = await api.startRun(action, opts);
    return attach(data.run, { silent });
  } catch (e) {
    notify(e.message, "err");
    return null;
  } finally {
    starting = false;
  }
}

function attach(info, { silent = !!info.silent, restored = false } = {}) {
  const run = createRun({ runId: info.runId, action: info.action, kind: "live", silent });
  run.appId = info.appId || null;
  run.startedAt = Date.now();
  run.restored = restored;
  if (run.action === "scan") S.scanRun = run;
  if (!silent) {
    S.live = run;
    S.follow = true;
    S.newCount = 0;
    if (!restored) {
      sound.cue(run.action === "scan" ? "scan" : "clean");
      announce(run.action === "scan" ? "Scan started" : run.action === "reset" ? "App data reset started" : "Cleanup started");
    }
    if (S.mode === "saved") S.prevMode = "run";
    else S.mode = "run";
  }
  if (S.view === "cleanup" && run === shownRun()) {
    showCleanup();
    if (!silent && !restored) bounceHero();
  }
  poll(run);
  return run;
}

async function poll(run) {
  let fails = 0;
  try {
    while (!run.ended) {
      let data;
      try {
        data = await api.records(run.runId, run.lastSeq, 5000);
        fails = 0;
      } catch (e) {
        fails++;
        // The server answered but no longer knows this run: nothing more will come.
        const gone = e.status >= 400 && e.status < 500;
        // A busy PC can stall the server; give up only after about two minutes.
        if (gone || fails >= 40) {
          settleRun(run, "failed");
          run.error = gone ? e.message : "Lost contact with the cleanup engine.";
          run.endedAt = Date.now();
          break;
        }
        await sleep(Math.min(3000, 400 * fails));
        continue;
      }
      try {
        const lines = Array.isArray(data.lines) ? data.lines : [];
        if (lines.length) onRunData(run, applyLines(run, lines));
        else if (!data.live && !run.ended) {
          settleRun(run, data.state || "failed");
          run.endedAt = run.endedAt || Date.now();
        }
      } catch (err) {
        // A display problem must never leave a run looking active forever.
        console.error(err);
      }
      if (run.ended) break;
      await sleep(data.more ? 0 : 250);
    }
  } finally {
    try {
      onRunEnd(run);
    } catch (err) {
      console.error(err);
    }
  }
}

function onRunData(run, batch) {
  if (S.view !== "cleanup" || run !== shownRun()) return;
  // The run's own location list arrives with its first line.
  if (buildRows()) {
    ensureSel();
    syncSelection();
    renderHead();
    if (S.tab === "scope") renderScope();
    else fullLog();
  }
  updHero();
  updRows();
  updHead();
  updFt();
  if (S.tab === "log") appendLog(batch);
  if (S.sel === "recycleBin" && run.action === "clean" && batch.some((r) => r.target === "recycleBin" && r.result === "deleted")) glyph.drop();
}

function onRunEnd(run) {
  for (const f of run.waiters || []) f();
  run.waiters = [];
  if (!run.silent && !run.restored) {
    if (run.state === "completed") sound.cue("done");
    else if (run.state === "failed") sound.cue("error");
    const scan = run.action === "scan";
    const what = scan ? "Scan" : run.action === "reset" ? "App data reset" : "Cleanup";
    if (run.state === "completed") {
      announce(scan ? `Scan complete, ${fb(run.totals.foundBytes)} found` : `${what} complete, ${fb(run.totals.freed)} freed`);
    } else if (run.state === "stopped") {
      announce(`${what} stopped`);
    } else {
      announce(`${what} failed${run.error ? `: ${run.error}` : ""}`);
    }
  }
  if (run.action !== "scan") {
    S.freshRunId = run.runId;
    refreshHistory();
  }
  if (run.action === "reset") {
    ia.onResetEnd(run.appId);
    if (S.view !== "cleanup" && !run.restored) {
      const t = run.totals;
      const name = tinfo(`reset-${run.appId}`, run).name;
      const use = t.use ? `, ${plural(t.use, "file", "files")} in use` : "";
      notify(`App data reset for ${name} ${run.state === "completed" ? "complete" : run.state}: ${plural(t.del, "file", "files")} deleted${use}`, run.state === "failed" ? "err" : "ok");
    }
  } else if (run.action === "clean") {
    ia.onCleanEnd();
  }
  if (S.view === "cleanup" && run === shownRun()) {
    rowCache = {};
    ftSig = "";
    actKey = "";
    updHero();
    updRows(true);
    updHead();
    updFt();
    if (S.tab === "log") {
      if (logView.items !== currentList()) fullLog("keep");
      else logView.repaint();
    } else {
      renderScope();
    }
    if (run.state === "completed" && !run.silent && !run.restored) celebrate();
  } else if (S.view === "history") {
    renderHist();
  }
}

function stopVisible() {
  const run = S.live;
  if (!run || run.ended || run.stopRequested) return;
  run.stopRequested = true;
  updHero();
  api.stopRun(run.runId).catch((e) => {
    run.stopRequested = false;
    notify(e.message, "err");
    updHero();
  });
}

function dismissRun() {
  const run = S.live;
  S.live = null;
  S.mode = "idle";
  if (run && run.action === "scan") S.scanRun = run;
  showCleanup();
  if (!RM) gsap.fromTo("#gh", { autoAlpha: 0.4 }, { autoAlpha: 1, duration: 0.3 });
  if (run && run.action === "clean") startRun("scan", { silent: true });
}

// ---------------------------------------------------------------- history

function refreshHistory() {
  api
    .history()
    .then((d) => {
      S.history = d.history || [];
      if (S.view === "history" && S.mode !== "saved") renderHist();
    })
    .catch(() => {});
}

function renderHist() {
  const rows = $("htRows");
  if (!S.history.length) {
    rows.innerHTML =
      '<div class="ht-empty"><strong>No cleanup runs yet</strong>Manual and scheduled cleanups and app data resets appear here with their file logs.</div>';
    return;
  }
  rows.innerHTML = S.history
    .map((h, i) => {
      const auto = h.mode === "auto";
      const reset = h.action === "reset";
      const run = runFromHistory(h);
      const started = run.startedAt;
      const exc = (h.inUse ?? h.skippedLocked ?? 0) + (h.denied || 0) + (h.failed || 0);
      let excHTML;
      if (h.state && h.state !== "completed") {
        const known = Object.hasOwn(STATE_DOT, h.state);
        excHTML = `<span class="dot" style="background:${known ? STATE_DOT[h.state] : "var(--label-tertiary)"}"></span>${known ? STATE_LABEL[h.state] : esc(h.state)}`;
      } else {
        excHTML = exc ? `<span class="dot" style="background:var(--orange)"></span>${fmt(exc)}` : "None";
      }
      return (
        `<button class="ht-row${h.runId && h.runId === S.freshRunId ? " fresh" : ""}" type="button" data-i="${i}">` +
        `<span class="ht-mode"><span class="ic">${ic(reset ? "rotate-ccw" : auto ? "calendar-clock" : "mouse-pointer-click")}</span>${reset ? "Reset" : auto ? "Auto" : "Manual"}</span>` +
        `<span class="ht-when"><span class="tnum">${started ? whenLabel(started) : esc(h.timestamp || "")}</span>` +
        `${reset && h.appName ? `<span class="ht-app">${esc(h.appName)}</span>` : ""}</span>` +
        `<span class="r tnum">${fmt(h.deletedFiles)}</span>` +
        `<span class="r tnum b">${fb(h.freedBytes || 0)}</span>` +
        `<span class="r tnum ht-exc">${excHTML}</span>` +
        `<span class="ic chev">${ic("chevron-right")}</span></button>`
      );
    })
    .join("");
}

function pickSavedTarget(run) {
  const keys = runKeys(run) || ORDER;
  const withExc = keys.find((k) => {
    const ts = run.targets[k];
    return ts && ts.use + ts.den + ts.fail > 0;
  });
  if (withExc) return withExc;
  const worked = keys.find((k) => run.targets[k] && run.targets[k].state === "done" && run.targets[k].proc > 0);
  return worked || keys.find((k) => run.targets[k] && run.targets[k].included) || keys[0];
}

async function openSaved(entry) {
  if (entry.runId && S.live && entry.runId === S.live.runId) {
    go("cleanup");
    return;
  }
  const hasLog = !!(entry.runId && entry.logAvailable);
  const token = {};
  if (S.mode !== "saved") S.prevMode = S.mode;
  S.saved = { entry, token, hasLog, loading: hasLog, run: runFromHistory(entry) };
  S.mode = "saved";
  S.view = "cleanup";
  S.tab = "log";
  S.filter = "all";
  S.sel = pickSavedTarget(S.saved.run);
  setNav("history");
  showView("cleanup");
  $("pTitle").textContent = S.saved.run.startedAt ? whenLabel(S.saved.run.startedAt) : "Saved run";
  $("bBack").hidden = false;
  app.classList.add("saved");
  $("dF").dataset.kind = "";
  showCleanup();
  if (!RM) gsap.fromTo(["#gh", "#tList", "#dp"], { autoAlpha: 0, y: 10 }, { autoAlpha: 1, y: 0, duration: 0.35, stagger: 0.06, ease: "power2.out", clearProps: "transform" });
  if (!hasLog) return;

  const run = createRun({ runId: entry.runId, action: entry.action === "reset" ? "reset" : "clean", kind: "saved" });
  run.appId = entry.appId || null;
  try {
    for (;;) {
      const d = await api.records(entry.runId, run.lastSeq, 20000);
      if (!S.saved || S.saved.token !== token) return;
      applyLines(run, d.lines);
      if (!d.more || !d.lines.length) break;
    }
  } catch {
    if (!S.saved || S.saved.token !== token) return;
    S.saved.loading = false;
    S.saved.hasLog = false;
    showCleanup();
    notify("The log for this run could not be read", "err");
    return;
  }
  if (!run.ended || entry.state === "interrupted") settleRun(run, entry.state || run.state);
  run.mode = entry.mode || run.mode;
  run.startedAt = run.startedAt || entry.startedAt;
  run.endedAt = run.endedAt || entry.endedAt || null;
  S.saved.run = run;
  S.saved.loading = false;
  const ts = run.targets[S.sel];
  if (!ts || !ts.list.length) S.sel = pickSavedTarget(run);
  showCleanup();
}

// ---------------------------------------------------------------- navigation

function setNav(view) {
  for (const b of document.querySelectorAll(".sb-item")) {
    if (b.dataset.nav === view) b.setAttribute("aria-current", "page");
    else b.removeAttribute("aria-current");
  }
}

function showView(view) {
  $("vMain").hidden = view !== "cleanup";
  $("vApps").hidden = view !== "apps";
  $("vUpd").hidden = view !== "updates";
  $("vSched").hidden = view !== "schedule";
  $("vHist").hidden = view !== "history";
  $("pTitle").textContent = VIEW_TITLES[view];
}

function leaveSaved() {
  if (S.mode !== "saved") return;
  S.mode = S.prevMode === "run" && S.live ? "run" : "idle";
  S.saved = null;
  app.classList.remove("saved");
  $("bBack").hidden = true;
  $("dF").dataset.kind = "";
  // Admin mode may have been turned on while a saved run was open; scan with the new rights.
  if (S.mode === "idle" && !S.scanRun) setTimeout(() => startRun("scan", { silent: true }), 0);
}

function go(view) {
  leaveSaved();
  S.view = view;
  setNav(view);
  showView(view);
  let el;
  if (view === "cleanup") {
    showCleanup();
    el = $("vMain");
  } else if (view === "apps") {
    ia.show();
    el = $("vApps");
  } else if (view === "updates") {
    uc.show();
    el = $("vUpd");
  } else if (view === "history") {
    renderHist();
    refreshHistory();
    el = $("vHist");
  } else {
    settings.renderSchedule();
    updates.renderGroup();
    el = $("vSched");
  }
  if (!RM) gsap.fromTo(el, { autoAlpha: 0 }, { autoAlpha: 1, duration: 0.25 });
}

// ---------------------------------------------------------------- Admin mode

// Admin mode stays in this window: after one UAC approval the server hands the cleanup engine
// to an elevated helper, and the window reloads its state from it.
function updAdminTool() {
  const b = $("tAdmin");
  const admin = !!(S.detect && S.detect.isAdmin);
  b.hidden = !S.detect;
  b.classList.toggle("on", admin);
  b.setAttribute("aria-disabled", String(admin || S.elevating));
  $("tAdminI").setAttribute("href", admin ? "#i-shield-check" : "#i-shield");
  $("tAdminIc").hidden = S.elevating;
  $("tAdminSpin").hidden = !S.elevating;
  $("tAdminL").textContent = admin ? "Administrator" : S.elevating ? "Waiting for approval" : "Admin mode";
  b.title = admin
    ? "WinCleaner is running with administrator rights"
    : "Get administrator rights for Windows temp, Prefetch, Windows Update cache and protected app folders";
  ia.onAdminState();
  uc.onAdminState();
}

function applyState(st) {
  S.config = st.config;
  S.detect = st.detect;
  S.task = st.task;
  S.history = st.history || [];
  S.logsDir = st.logsDir || "";
  sound.configure(S.config.sounds);
  updAdminTool();
  settings.renderStatus();
  settings.updSoundTool();
  updates.render(st.update);
  if (st.detectError) notify(st.detectError, "err");
}

/** Reloads everything from the server, for example after Admin mode was turned on or lost. */
async function reloadState() {
  const st = await api.state(true);
  applyState(st);
  S.scanRun = null;
  if (S.mode === "run" && S.live && S.live.ended) {
    S.live = null;
    S.mode = "idle";
  }
  if (S.view === "cleanup") showCleanup();
  else if (S.view === "history") renderHist();
  else if (S.view === "apps") ia.render();
  else if (S.view === "updates") uc.render();
  else settings.renderSchedule();
  uc.reload();
  startRun("scan", { silent: true });
}

// The approval keeps this window as it is: the Installed apps search, selection, scroll
// positions and unsaved categories stay, and only the folders it protected are checked again.
// Resolves true once Admin mode is on.
const ADMIN_ON_TEXT = {
  apps: "Admin mode is on. Protected app folders are being checked again.",
  updates: "Admin mode is on. The updates start now.",
};

async function enableAdmin({ from = "" } = {}) {
  if (S.detect && S.detect.isAdmin) return true;
  if (S.elevating) return false;
  if (liveRunning()) {
    notify("Wait for the current run to finish", "err");
    return false;
  }
  if (uc.isBusy()) {
    notify("Wait for the app updates to finish", "err");
    return false;
  }
  S.elevating = true;
  updAdminTool();
  let ok = false;
  try {
    if (S.scanRun && !S.scanRun.ended) await stopAndWait(S.scanRun);
    await ia.beforeElevate();
    uc.beforeElevate();
    await api.enableAdmin();
    S.adminWorker = true;
    await reloadState();
    ok = true;
    notify(ADMIN_ON_TEXT[from] || "Admin mode is on. Windows temp, Prefetch and Windows Update cache can be cleaned now.", "ok");
  } catch (e) {
    notify(e.message, "err");
  } finally {
    S.elevating = false;
    updAdminTool();
    ia.afterElevate(ok);
    uc.afterElevate(ok);
  }
  return ok;
}

// ---------------------------------------------------------------- Installed apps

let detectRefresh = null;

/** Loads the cleanup locations again after Installed apps added, changed or removed an app. */
function refreshLocations() {
  const p = api
    .detect()
    .then((d) => {
      if (d.detect) S.detect = d.detect;
      if (S.view === "cleanup") showCleanup();
      ia.onConfigChanged();
      scheduleRescan();
    })
    .catch((e) => notify(e.message, "err"))
    .finally(() => {
      if (detectRefresh === p) detectRefresh = null;
    });
  detectRefresh = p;
  return p;
}

/** Open cleanup location: the app's location in Cleanup, the same one after every save. */
async function openLocation(key) {
  if (detectRefresh) await detectRefresh;
  if (S.mode === "run" && S.live && S.live.ended) {
    S.live = null;
    S.mode = "idle";
  }
  go("cleanup");
  if (!locKeys().includes(key)) {
    notify("The app’s location is listed in Cleanup once the current run ends", "info");
    return;
  }
  select(key);
}

/** Runs a confirmed app data reset and shows it in Cleanup like any other run. */
async function startReset(appId, app = {}) {
  if (liveRunning()) {
    notify("Wait for the current run to finish", "err");
    return;
  }
  const run = await startRun("reset", { appId });
  if (!run) return;
  const key = `reset-${appId}`;
  if (!run.meta[key]) run.meta[key] = { key, label: app.name || "App data", kind: "reset", appId, icon: app.icon || null, paths: [] };
  go("cleanup");
}

function editInApps(id) {
  go("apps");
  ia.openApp(id);
}

/** Removes an app that is not installed any more from the cleanup locations. */
function removeApp(id) {
  const before = S.config.apps && S.config.apps[id];
  if (!before) return;
  delete S.config.apps[id];
  api
    .saveConfig({ apps: { [id]: null } })
    .then((d) => {
      S.config = d.config;
      return refreshLocations();
    })
    .catch((e) => {
      S.config.apps[id] = before;
      notify(e.message, "err");
    });
}

// App data resets and WinCleaner's own restart wait for cleanup runs and for app updates.
const busyReason = () => (uc.isBusy() ? "Wait for the app updates to finish" : liveRunning() || starting ? "Wait for the current run to finish" : "");

const ia = createInstalledApps({
  S,
  sheets,
  notify,
  openLocation,
  startReset,
  enableAdmin: () => enableAdmin({ from: "apps" }),
  locationsChanged: refreshLocations,
  isBusy: busyReason,
});

const uc = createUpdateCenter({
  S,
  sheets,
  notify,
  announce,
  sound,
  enableAdmin: (opts) => enableAdmin(opts),
  isCleanupBusy: () => liveRunning() || starting,
});

const updates = createUpdates({
  S,
  notify,
  go: (view) => go(view),
  isBusy: busyReason,
});

/** A second launch (for example a click on the corner notification) asked to show a run. */
async function openRunRequest(runId) {
  window.focus();
  if (!runId) return;
  try {
    const d = await api.history();
    S.history = d.history || [];
  } catch {
    /* use the history already loaded */
  }
  const entry = S.history.find((h) => h.runId === runId);
  if (entry) openSaved(entry);
}

function onBeat(d) {
  if (S.adminWorker && d.worker === false) {
    S.adminWorker = false;
    notify("Admin mode stopped. WinCleaner is back to standard rights.", "err");
    reloadState().catch((e) => notify(e.message, "err"));
  }
  for (const evt of d.events || []) {
    if (evt && evt.type === "focus") openRunRequest(evt.openRun);
  }
  updates.render(d.update);
}

// ---------------------------------------------------------------- events

for (const b of document.querySelectorAll(".sb-item")) b.addEventListener("click", () => go(b.dataset.nav));
$("bBack").addEventListener("click", () => go("history"));
$("tAdmin").addEventListener("click", () => enableAdmin());

$("htRows").addEventListener("click", (e) => {
  const row = e.target.closest(".ht-row");
  if (row) openSaved(S.history[Number(row.dataset.i)]);
});

$("tList").addEventListener("click", (e) => {
  if (e.target.closest(".switch")) return;
  const row = e.target.closest(".trow");
  if (row) select(row.dataset.k);
});

$("tList").addEventListener("keydown", (e) => {
  const row = e.target.closest(".trow");
  if (!row || e.target.tagName === "INPUT") return;
  if (e.key === "Enter" || e.key === " ") {
    e.preventDefault();
    select(row.dataset.k);
  } else if (e.key === "ArrowDown" || e.key === "ArrowUp") {
    e.preventDefault();
    const next = e.key === "ArrowDown" ? row.nextElementSibling : row.previousElementSibling;
    if (next) select(next.dataset.k, true);
  }
});

$("tList").addEventListener("change", (e) => {
  const inp = e.target.closest("input");
  const row = e.target.closest(".trow");
  if (inp && row) setIncluded(row.dataset.k, inp.checked);
});

$("dTab").addEventListener("click", (e) => {
  const b = e.target.closest("button[data-t]");
  if (b && b.dataset.t !== S.tab) setTab(b.dataset.t);
});

$("dTab").addEventListener("keydown", (e) => {
  if (e.key !== "ArrowLeft" && e.key !== "ArrowRight") return;
  e.preventDefault();
  const next = S.tab === "log" ? "scope" : "log";
  setTab(next);
  $("dTab").querySelector(`[data-t="${next}"]`).focus();
});

$("dF").addEventListener("change", () => {
  S.filter = $("dF").value;
  fcache = null;
  fullLog();
});

$("gAct").addEventListener("click", (e) => {
  const b = e.target.closest("[data-act]");
  if (!b) return;
  const act = b.dataset.act;
  if (act === "stop") stopVisible();
  else if (act === "done") dismissRun();
  else if (act === "retry") load();
  else startRun(act);
});

$("bOpen").addEventListener("click", () => {
  const key = S.sel;
  const body = key === "recycleBin" ? { key } : { path: firstPath(key) };
  api.openPath(body).catch((e) => notify(e.message, "err"));
});

$("dFt").addEventListener("click", (e) => {
  if (e.target.closest("#bFollow")) setFollow(!S.follow);
  else if (e.target.closest("#bNew")) setFollow(true);
  else if (e.target.closest('[data-act="showlog"]')) {
    const run = shownRun();
    if (run && run.logFile) api.openPath({ path: `${S.logsDir}\\${run.logFile}`, select: true }).catch((err) => notify(err.message, "err"));
  }
});

$("dScope").addEventListener("change", (e) => {
  const inp = e.target.closest("input[data-scope]");
  if (!inp) return;
  const on = inp.checked;
  const kind = inp.dataset.scope;
  if (kind === "include") {
    setIncluded(S.sel, on);
  } else if (kind === "ask") {
    S.config.recycleBinAsk = on;
    persist({ recycleBinAsk: on }, () => {
      S.config.recycleBinAsk = !on;
    });
  } else if (kind === "profile") {
    const k = inp.dataset.key;
    const before = S.config.browserProfiles[k];
    S.config.browserProfiles[k] = on;
    persist({ browserProfiles: { [k]: on } }, () => restoreKey(S.config.browserProfiles, k, before));
    updHead();
    scheduleRescan();
  } else if (kind === "item") {
    const k = inp.dataset.key;
    const before = S.config.browserItems[k];
    S.config.browserItems[k] = on;
    persist({ browserItems: { [k]: on } }, () => restoreKey(S.config.browserItems, k, before));
    scheduleRescan();
  }
});

$("dScope").addEventListener("click", (e) => {
  const b = e.target.closest("button[data-act]");
  if (!b || b.disabled) return;
  if (b.dataset.act === "admin") enableAdmin();
  else if (b.dataset.act === "editapp") editInApps(b.dataset.id);
  else if (b.dataset.act === "removeapp") removeApp(b.dataset.id);
});

document.addEventListener("keydown", (e) => {
  if (e.repeat || sheets.current || !e.ctrlKey || S.view !== "cleanup" || S.mode === "saved" || liveRunning()) return;
  const key = e.key.toLowerCase();
  if (key !== "enter" && key !== "r") return;
  e.preventDefault();
  startRun(key === "enter" ? "clean" : "scan");
});

setInterval(() => {
  const run = shownRun();
  if (S.view === "cleanup" && S.mode === "run" && run && !run.ended) $("gEl").textContent = mmss(Date.now() - (run.startedAt || Date.now()));
}, 500);

// ---------------------------------------------------------------- start

const darkQuery = matchMedia("(prefers-color-scheme: dark)");
const applyTheme = () => {
  app.dataset.theme = darkQuery.matches ? "dark" : "light";
};
darkQuery.addEventListener("change", applyTheme);

async function load() {
  let st;
  try {
    st = await api.state();
  } catch (e) {
    $("gTxt").textContent = "WinCleaner could not load";
    $("gSpin").hidden = true;
    actKey = "retry";
    $("gAct").innerHTML = '<button class="btn btn-gray btn-sm" type="button" data-act="retry">Try again</button>';
    notify(e.message, "err");
    return;
  }
  applyState(st);
  sound.warm();
  S.sel = detectKeys().find((k) => isEligible(k) && isIncluded(k)) || ORDER[0];
  showCleanup();

  const r = st.run;
  if (r && r.state === "running") attach(r, { silent: r.silent, restored: true });
  else if (r && r.action === "scan" && r.state === "completed") attach(r, { silent: true, restored: true });
  else startRun("scan", { silent: true });

  const m = /#run=([A-Za-z0-9_-]+)/.exec(location.hash);
  if (m) {
    const entry = S.history.find((h) => h.runId === m[1]);
    history.replaceState(null, "", location.pathname);
    if (entry) openSaved(entry);
  } else if (location.hash === "#view=updates") {
    // Opened again while app updates finish.
    history.replaceState(null, "", location.pathname);
    go("updates");
  }
  uc.init();
}

function init() {
  applyTheme();
  installIconFallback();
  startLifetime(onBeat);
  buildRows();
  load();
}

init();
