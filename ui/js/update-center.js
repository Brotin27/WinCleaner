// Update center: the app updates winget finds, installed one at a time. The stage above the list
// changes job: it starts the batch, then shows the app being installed, then the results.

import { api } from "./api.js";
import { fmt, plural, mmss, esc, whenLabel, ic, sleep } from "./format.js";
import { appIconHTML, appIconUrl } from "./apps-model.js";
import { createGlyph } from "./glyph.js";
import { openMenu, closeMenu, menuAnchor } from "./menu.js";
import {
  sourceOf,
  LIVE,
  isLive,
  currentItem,
  splitPackages,
  badgeCount,
  versionDiff,
  buildAppIndex,
  matchApp,
  resultOf,
  phaseText,
  ringFraction,
  sessionTotals,
  endText,
  dayTime,
} from "./update-model.js";

const $ = (id) => document.getElementById(id);
const RM = matchMedia("(prefers-reduced-motion: reduce)").matches;
const RING = 182.2;
const POLL_MS = 600;
const BACKGROUND_POLL_MS = 3000;
// The check when the window opens waits for the cleanup scan to get going first.
const AUTO_DELAY_MS = 6000;
const INVENTORY_STALE_MS = 24 * 60 * 60 * 1000;
const DISMISS_KEY = "wincleaner.appUpdates.dismissed";
const STRIP_MAX = 8;
const DEFAULT_CFG = { autoCheck: true, includeUnknown: false, adminOffer: true, skipped: {}, ignored: {} };
const EMPTY_SPLIT = Object.freeze({ available: [], batch: [], picked: [], skipped: [], ignored: [] });
const WRAP_KEYS = ["Result", "Error", "Status"];
// The ring of a finished app while the next one takes its place, by result class.
const FEED_STROKE = { ok: "var(--green)", warn: "var(--orange)", err: "var(--red)", mute: "var(--label-tertiary)" };

const btn = (label, act, kind = "gray", disabled = false, extra = "") =>
  `<button class="btn btn-${kind} btn-sm" type="button" data-act="${act}"${disabled ? " disabled" : ""}${extra}>${label}</button>`;

const chip = (color, text) => `<span class="uc-chip"><span class="dot" style="background:var(--${color})"></span>${esc(text)}</span>`;

// dayTime() reads "today, 14:02" to follow "Checked"; on its own it starts with a capital.
const cap = (s) => s.charAt(0).toUpperCase() + s.slice(1);

function hm(ms) {
  const d = new Date(ms);
  return `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
}

/** Replaces the markup and gives focus back to the same control when it is rendered again. */
function swapHTML(el, html) {
  if (el._html === html) return false;
  const a = document.activeElement;
  let sel = null;
  if (a && el.contains(a)) {
    const row = a.closest("[data-key]");
    const key = row ? `[data-key="${CSS.escape(row.dataset.key)}"] ` : "";
    if (a.dataset.act) sel = `${key}[data-act="${a.dataset.act}"]`;
    else if (a.id) sel = `#${CSS.escape(a.id)}`;
    else if (a.classList.contains("uc-cb") || a.classList.contains("uc-more")) sel = `${key}.${a.classList.contains("uc-cb") ? "uc-cb" : "uc-more"}`;
  }
  el._html = html;
  el.innerHTML = html;
  if (sel) {
    const next = el.querySelector(sel);
    if (next && !next.disabled) next.focus({ preventScroll: true });
  }
  return true;
}

/**
 * ctx: S (shared state), sheets, notify, announce, sound, enableAdmin(opts) resolving true when
 * Admin mode is on, isCleanupBusy().
 */
export function createUpdateCenter(ctx) {
  const { S, sheets, notify, announce, sound } = ctx;
  const gsap = window.gsap;
  const glyph = createGlyph($("ucGl"));
  const splitCache = new WeakMap();

  const U = {
    data: null, // the server snapshot
    loadError: "",
    view: "available",
    selected: new Set(),
    inventory: [],
    appIndex: null,
    invState: "idle",
    history: null,
    historyLoading: false,
    historyAgain: false, // a forced load arrived while one was running
    historyError: "",
    openSessionId: null,
    polling: false,
    paused: false,
    frozen: null, // the list shown while a queue runs and until Done: { sessionId, result }
    dismissed: sessionStorage.getItem(DISMISS_KEY) || "",
    badgeN: -1,
    sigs: { avail: "", queue: "", recent: "", stage: "", run: "" },
    runKey: "",
    runSession: "",
    feedUntil: 0,
    rulesTab: "skipped",
    detail: null,
    resumeCheck: false,
    starting: false,
    userCheck: false,
  };

  // ---------------------------------------------------------------- state helpers

  // A copy, because Skip and Ignore write into what this returns.
  const defaultCfg = () => JSON.parse(JSON.stringify(DEFAULT_CFG));

  function cfg() {
    if (!S.config) return defaultCfg();
    if (!S.config.appUpdates) S.config.appUpdates = defaultCfg();
    return S.config.appUpdates;
  }

  const sess = () => (U.data && U.data.session) || null;
  const live = () => isLive(sess());
  const checking = () => !!(U.data && U.data.check && U.data.check.running);
  const background = () => (U.data && U.data.background) || null;
  const isAdmin = () => !!((U.data && U.data.admin) || (S.detect && S.detect.isAdmin));

  /** The session the stage and the rows show: a running one, or a finished one until Done. */
  function shownSession() {
    const s = sess();
    return s && (isLive(s) || s.sessionId !== U.dismissed) ? s : null;
  }

  const itemFor = (key) => {
    const s = shownSession();
    return s ? s.items.find((it) => it.key === key) || null : null;
  };

  /** Keys the shown queue updated. Their rows show the result until Done; they aren't picked or counted. */
  function updatedKeys() {
    const s = shownSession();
    return new Set(s ? s.items.filter((it) => it.result === "updated").map((it) => it.key) : []);
  }

  /** winget is missing or too old: an earlier list can't be installed from. */
  const wingetBroken = () => !!U.data && (U.data.winget.state === "missing" || U.data.winget.state === "outdated");

  /** The check the list shows. A queue keeps the list it started from, so its rows keep their results. */
  function listResult() {
    const s = shownSession();
    if (s && U.frozen && U.frozen.sessionId === s.sessionId) return U.frozen.result;
    if (!s && wingetBroken()) return null;
    return U.data ? U.data.result : null;
  }

  function rulesSig() {
    const c = cfg();
    return `${Object.entries(c.skipped).map(([k, e]) => `${k}=${e && e.version}`).join(",")}|${Object.keys(c.ignored).join(",")}`;
  }

  function split(result) {
    if (!result) return EMPTY_SPLIT;
    const sig = rulesSig();
    let e = splitCache.get(result);
    if (!e || e.sig !== sig) {
      e = { sig, value: splitPackages(result, cfg()) };
      splitCache.set(result, e);
    }
    return e.value;
  }

  const selectable = (sp, done = updatedKeys()) => [...sp.available, ...sp.picked].filter((p) => !p.truncated && !done.has(p.key));

  /** The updates of a list still to install: what the tab, the list header and the sidebar badge show. */
  function waitingCount(sp, done = updatedKeys()) {
    const rows = [...sp.available, ...sp.picked];
    return done.size ? rows.filter((p) => !done.has(p.key)).length : rows.length;
  }

  /** The picked packages in list order. */
  function selectedKeys() {
    return selectable(split(listResult()))
      .filter((p) => U.selected.has(p.key))
      .map((p) => p.key);
  }

  function pkgByKey(key) {
    const r = listResult();
    return (r && r.packages.find((p) => p.key === key)) || null;
  }

  function appFor(x) {
    if (!U.appIndex || !x) return null;
    return matchApp({ key: x.key, name: x.name, installed: x.installed ?? x.from, source: x.source }, U.appIndex);
  }

  const iconOf = (x, size) => {
    const a = appFor(x);
    return appIconHTML(a && a.icon, size);
  };

  function srcHTML(source) {
    const s = sourceOf(source);
    return `<span class="uc-src">${ic(s.icon)}${esc(s.label)}</span>`;
  }

  function verHTML(from, to, unknown) {
    const [common, changed] = versionDiff(from, to);
    const f = unknown || !from ? `<span class="u">${esc(from || "Unknown")}</span>` : esc(from);
    return (
      `<span class="uc-v0" title="${esc(from)}">${f}</span>${ic("arrow-right", "uc-va")}<span class="sr-only"> to </span>` +
      `<span class="uc-v1" title="${esc(to)}"><span class="c">${esc(common)}</span><b>${esc(changed)}</b></span>`
    );
  }

  // ---------------------------------------------------------------- stage

  function stageMode() {
    const d = U.data;
    if (!d) return U.loadError ? "error" : "loading";
    const s = shownSession();
    if (s) return isLive(s) ? "running" : "finished";
    if (d.background) return "background";
    if (d.check.running) return "checking";
    if (d.winget.state === "missing") return "missing";
    if (d.winget.state === "outdated") return "outdated";
    if (d.check.error) return "failed";
    if (!d.result) return "idle";
    return badgeCount(split(d.result)) ? "ready" : "uptodate";
  }

  function messageHTML({ icon = "", tone = "", spin = false, title, sub = "", aside = "", actions = "" }) {
    return (
      '<div class="uc-msg">' +
      `<span class="uc-mi ${tone}">${spin ? '<span class="spin"></span>' : ic(icon)}</span>` +
      `<div class="uc-mm"><div class="uc-mt">${esc(title)}</div>${sub ? `<div class="uc-ms">${sub}</div>` : ""}</div>` +
      `<div class="uc-ma">${aside ? `<span class="uc-aside tnum">${aside}</span>` : ""}${actions ? `<div class="uc-acts">${actions}</div>` : ""}</div>` +
      "</div>"
    );
  }

  function figureHTML({ state, icon, tone, aside, num, unit, chips = "", actions, meta, strip = "" }) {
    return (
      '<div class="uc-fig">' +
      `<div class="uc-f1"><span class="uc-fs ${tone}">${ic(icon)}<span>${esc(state)}</span></span><span class="uc-aside tnum">${aside}</span></div>` +
      `<div class="uc-f2"><div class="uc-fn tnum"><span class="n" id="ucFigN">${num}</span><span class="u">${esc(unit)}</span>${chips}</div><div class="uc-acts">${actions}</div></div>` +
      `<div class="uc-f3"><span class="uc-fm tnum">${meta}</span>${strip}</div>` +
      "</div>"
    );
  }

  /** App icons in a row; marks adds each item's result. */
  function stripHTML(list, { marks = false } = {}) {
    if (!list.length) return "";
    const shown = list.slice(0, STRIP_MAX);
    const more = list.length - shown.length;
    return (
      `<div class="uc-strip${marks ? " marks" : ""}" id="ucStrip" aria-hidden="true">` +
      shown
        .map((x) => {
          const r = marks ? resultOf(x) : null;
          const mark = r ? `<span class="uc-mk ${r.cls}">${ic(r.cls === "ok" ? "check" : r.cls === "err" ? "x" : r.cls === "warn" ? "rotate-ccw" : "circle-stop")}</span>` : "";
          return `<span class="uc-si" data-key="${esc(x.key)}" title="${esc(x.name)}">${iconOf(x, 28)}${mark}</span>`;
        })
        .join("") +
      (more > 0 ? `<span class="uc-sn tnum">+${fmt(more)}</span>` : "") +
      "</div>"
    );
  }

  const checkBtn = (kind = "gray") => btn(`${ic("refresh-cw")}<span class="l">Check again</span>`, "check", kind, false, ' aria-label="Check again"');

  function readyHTML() {
    const d = U.data;
    const sp = split(d.result);
    const n = badgeCount(sp);
    const sel = selectedKeys();
    const all = sp.batch.length;
    let actions = checkBtn();
    if (sel.length) {
      actions += `<button class="plain" type="button" data-act="all"${all ? "" : " disabled"}>Update all (${fmt(all)})</button>`;
      actions += btn(`Update ${fmt(sel.length)} selected`, "selected", "filled", ctx.isCleanupBusy());
    } else {
      actions += btn(all ? `Update all (${fmt(all)})` : "Update all", "all", "filled", !all || ctx.isCleanupBusy());
    }
    const short = sp.available.length - all;
    const parts = [sp.picked.length ? `${fmt(all)} in Update all, ${fmt(sp.picked.length)} only when picked` : `${plural(all, "app", "apps")} in Update all`];
    if (short) parts.push(`${fmt(short)} ${short === 1 ? "needs" : "need"} a newer winget`);
    const strip = sel.length ? sel.map(pkgByKey).filter(Boolean) : sp.batch;
    return figureHTML({
      state: "Updates available",
      icon: "circle-arrow-up",
      tone: "acc",
      aside: `Checked ${dayTime(d.result.checkedAt)}`,
      num: fmt(n),
      unit: n === 1 ? "update" : "updates",
      actions,
      meta: esc(parts.join(", ")),
      strip: stripHTML(strip),
    });
  }

  function finishedHTML(s) {
    const t = sessionTotals(s);
    const stopped = t.cancelled > 0;
    const chips = [
      t.failed && chip("red", `${fmt(t.failed)} failed`),
      t.restart && chip("orange", `${fmt(t.restart)} ${t.restart === 1 ? "needs" : "need"} a restart`),
      t.cancelled && chip("label-tertiary", `${fmt(t.cancelled)} cancelled`),
      t.notApplicable && chip("label-tertiary", `${fmt(t.notApplicable)} already up to date`),
    ]
      .filter(Boolean)
      .join("");
    return figureHTML({
      state: stopped ? "Updates stopped" : "Updates finished",
      icon: t.failed ? "circle-alert" : stopped ? "circle-stop" : "circle-check",
      tone: t.failed ? "err" : stopped ? "warn" : "ok",
      aside: s.endedAt && s.startedAt ? `Took ${mmss(s.endedAt - s.startedAt)}` : "",
      num: fmt(t.updated),
      unit: "updated",
      chips: chips ? `<span class="uc-chips">${chips}</span>` : "",
      actions: btn("View results", "results") + btn("Done", "done", "filled"),
      meta: esc(`Finished ${dayTime(s.endedAt || Date.now())}${s.admin ? ", with Admin mode" : ""}`),
      strip: stripHTML(s.items, { marks: true }),
    });
  }

  function stageHTML(mode) {
    const d = U.data;
    switch (mode) {
      case "loading":
        return messageHTML({ spin: true, title: "Loading" });
      case "error":
        return messageHTML({ icon: "circle-alert", tone: "err", title: "Update center could not load", sub: esc(U.loadError), actions: btn("Try again", "reload") });
      case "checking":
        return messageHTML({
          spin: true,
          title: "Checking for updates",
          sub: d.result ? esc(`Last checked ${dayTime(d.result.checkedAt)}`) : "",
          aside: mmss(Date.now() - (d.check.startedAt || Date.now())),
        });
      case "background": {
        const bg = d.background;
        return messageHTML({
          spin: true,
          title: "Updates are finishing in the background",
          sub: esc(`Started ${dayTime(bg.startedAt)}. Check again and Update return when it ends.`),
        });
      }
      case "missing":
        return messageHTML({
          icon: "info",
          tone: "acc",
          title: "winget is not installed",
          sub: "Update center uses winget from Microsoft’s App Installer.",
          actions: checkBtn() + btn(`Get App Installer${ic("external-link")}`, "winget", "filled"),
        });
      case "outdated":
        return messageHTML({
          icon: "info",
          tone: "acc",
          title: "winget needs an update",
          sub: esc(`Update App Installer to use Update center.${d.winget.version ? ` This PC has winget ${d.winget.version}.` : ""}`),
          actions: checkBtn() + btn(`Get App Installer${ic("external-link")}`, "winget", "filled"),
        });
      case "failed":
        return messageHTML({
          icon: "triangle-alert",
          tone: "err",
          title: "The check failed",
          sub: esc(d.check.error.message),
          aside: d.check.endedAt ? esc(cap(dayTime(d.check.endedAt))) : "",
          actions: btn("Try again", "check", "filled"),
        });
      case "idle":
        return messageHTML({
          icon: "circle-arrow-up",
          tone: "acc",
          title: "Not checked yet",
          sub: "Updates from the winget repository and the Microsoft Store",
          actions: btn("Check for updates", "check", "filled"),
        });
      case "uptodate": {
        const sp = split(d.result);
        const hidden = sp.skipped.length + sp.ignored.length;
        return messageHTML({
          icon: "circle-check",
          tone: "ok",
          title: "All apps are up to date",
          sub: esc(hidden ? `${plural(hidden, "update is", "updates are")} skipped or ignored` : `Checked ${dayTime(d.result.checkedAt)}`),
          aside: hidden ? esc(`Checked ${dayTime(d.result.checkedAt)}`) : "",
          actions: checkBtn(),
        });
      }
      case "ready":
        return readyHTML();
      case "finished":
        return finishedHTML(shownSession());
      default:
        return "";
    }
  }

  function resetRing() {
    const svg = $("ucRingSvg");
    svg.classList.remove("indet");
    $("ucArc").style.stroke = "";
    $("ucArc").setAttribute("stroke-dashoffset", String(RING));
  }

  function setRing(it) {
    if (performance.now() < U.feedUntil) return;
    const svg = $("ucRingSvg");
    const arc = $("ucArc");
    const frac = ringFraction(it);
    arc.style.stroke = it && it.stalled ? "var(--orange)" : "";
    svg.classList.toggle("indet", frac === null);
    arc.setAttribute("stroke-dashoffset", String(frac === null ? RING * 0.75 : RING * (1 - frac)));
  }

  function mountGlyph(it) {
    const a = appFor(it);
    glyph.mountApp(a && a.icon ? appIconUrl(a.icon) : null);
  }

  function runningHTML(s, cur) {
    const pos = s.items.indexOf(cur) + 1;
    const next = s.items.filter((it) => it.state === "queued");
    const stopping = s.state === "stopping";
    const action = cur.stalled
      ? '<button class="btn btn-gray btn-sm uc-end" type="button" data-act="end">End installer</button>'
      : btn(stopping ? "Stopping after this app" : "Stop after this app", "stop", "gray", stopping);
    return (
      '<div class="uc-run">' +
      '<div class="uc-r1">' +
      `<div class="uc-rm"><div class="uc-rn" title="${esc(cur.name)}">${esc(cur.name)}</div>` +
      `<div class="uc-rv tnum">${verHTML(cur.from, cur.to, cur.unknownVersion)}</div>` +
      '<div class="uc-rp tnum" id="ucRunP"></div></div>' +
      `<div class="uc-ra"><span class="uc-aside tnum">App ${fmt(pos)} of ${fmt(s.items.length)}</span>${action}</div>` +
      "</div>" +
      '<div class="uc-r2">' +
      '<div class="track"><span id="ucRunFill"></span></div>' +
      '<span class="uc-rd tnum" id="ucRunDone"></span>' +
      (next.length ? `<span class="uc-next">Up next</span>${stripHTML(next)}` : "") +
      "</div></div>"
    );
  }

  /**
   * The finished app's icon squashes in a full ring colored by its result (green, orange for a
   * restart, red for a failure); the next one flies in from the strip.
   */
  function feed(cur, clone, from, prev) {
    const box = $("app");
    const r = resultOf(prev);
    U.feedUntil = performance.now() + 1200;
    $("ucRingSvg").classList.remove("indet");
    $("ucArc").style.stroke = FEED_STROKE[r ? r.cls : "ok"] || FEED_STROKE.ok;
    $("ucArc").setAttribute("stroke-dashoffset", "0");
    glyph.set("done", true);
    // The strip is anchored on the right, so its icons keep their places as the first one leaves.
    // Its label fades in beside the shorter strip; sliding the whole step would run it into the
    // done count, which moves at once.
    const label = $("ucSt").querySelector(".uc-next");
    if (label) gsap.fromTo(label, { autoAlpha: 0, x: -6 }, { autoAlpha: 1, x: 0, duration: 0.35, delay: 0.35, ease: "power3.out", clearProps: "transform,opacity,visibility" });
    const land = () => {
      U.feedUntil = 0;
      mountGlyph(cur);
      $("ucArc").style.stroke = "";
      const c = currentItem(sess());
      setRing(c && c.key === cur.key ? c : cur);
      gsap.fromTo("#ucGl", { scale: 0.82 }, { scale: 1, duration: 0.4, ease: "back.out(2)", clearProps: "transform" });
    };
    if (!clone || !from) {
      gsap.delayedCall(0.45, land);
      return;
    }
    const b = box.getBoundingClientRect();
    clone.classList.add("uc-fly");
    clone.removeAttribute("id");
    Object.assign(clone.style, { left: `${from.left - b.left}px`, top: `${from.top - b.top}px`, width: `${from.width}px`, height: `${from.height}px` });
    box.appendChild(clone);
    gsap.delayedCall(0.35, () => {
      const to = $("ucGl").getBoundingClientRect();
      gsap.to(clone, {
        x: to.left + to.width / 2 - (from.left + from.width / 2),
        y: to.top + to.height / 2 - (from.top + from.height / 2),
        scale: 32 / 28,
        duration: 0.45,
        ease: "power3.out",
        onComplete: () => {
          clone.remove();
          land();
        },
      });
    });
  }

  function renderRunning(s) {
    const cur = currentItem(s) || [...s.items].reverse().find((it) => it.result) || s.items[0];
    if (!cur) return;
    const sig = `${s.sessionId}|${cur.key}|${s.state}|${cur.stalled}|${s.items.map((it) => it.state).join(",")}`;
    if (cur.key !== U.runKey || s.sessionId !== U.runSession) {
      const animate = !RM && U.runSession === s.sessionId && !!U.runKey;
      const strip = $("ucStrip");
      const fromEl = animate && strip ? strip.querySelector(`[data-key="${CSS.escape(cur.key)}"]`) : null;
      const from = fromEl ? fromEl.getBoundingClientRect() : null;
      const clone = fromEl ? fromEl.cloneNode(true) : null;
      const prev = animate ? s.items.find((it) => it.key === U.runKey) : null;
      U.runKey = cur.key;
      U.runSession = s.sessionId;
      U.sigs.run = sig;
      swapHTML($("ucSt"), runningHTML(s, cur));
      if (animate) {
        feed(cur, clone, from, prev);
        gsap.fromTo(".uc-rm", { autoAlpha: 0.2, y: 6 }, { autoAlpha: 1, y: 0, duration: 0.3, ease: "power2.out", clearProps: "transform" });
      } else {
        mountGlyph(cur);
      }
    } else if (U.sigs.run !== sig) {
      U.sigs.run = sig;
      swapHTML($("ucSt"), runningHTML(s, cur));
    }
    // Live fields change on every poll without rebuilding the stage. Cancelled apps leave the count.
    const t = sessionTotals(s);
    const total = Math.max(1, t.apps - t.cancelled);
    const fin = t.done - t.cancelled;
    const frac = ringFraction(cur);
    const p = $("ucRunP");
    if (p) {
      p.textContent = LIVE.includes(cur.state) ? phaseText(cur) : cur.message || (resultOf(cur) || {}).label || "";
      p.classList.toggle("warn", !!cur.stalled || !!cur.approval);
    }
    const fill = $("ucRunFill");
    if (fill) fill.style.width = `${Math.min(100, ((fin + (LIVE.includes(cur.state) && frac ? frac : 0)) / total) * 100)}%`;
    const done = $("ucRunDone");
    if (done) done.textContent = `${fmt(fin)} of ${fmt(total)} done${t.cancelled ? `, ${fmt(t.cancelled)} cancelled` : ""}`;
    setRing(cur);
  }

  function renderStage() {
    const mode = stageMode();
    const st = $("ucStage");
    const changed = st.dataset.mode !== mode;
    if (changed) {
      st.dataset.mode = mode;
      U.sigs.stage = "";
      if (mode !== "running") {
        U.runKey = "";
        U.runSession = "";
        U.feedUntil = 0;
        resetRing();
      }
    }
    if (mode === "running") renderRunning(sess());
    else swapHTML($("ucSt"), stageHTML(mode));
    if (changed && !RM && U.data) gsap.fromTo("#ucSt", { autoAlpha: 0.2, y: 6 }, { autoAlpha: 1, y: 0, duration: 0.3, ease: "power2.out", clearProps: "transform" });
  }

  // ---------------------------------------------------------------- Available

  function actionHTML(p) {
    const it = itemFor(p.key);
    if (it) {
      if (it.state === "queued") return '<span class="uc-res mute">Queued</span>';
      if (LIVE.includes(it.state)) return '<span class="uc-res live"><span class="spin mini"></span>Updating</span>';
      const r = resultOf(it);
      if (r) {
        const tip = r.short ? ` title="${esc(r.label)}"` : "";
        return `<button class="uc-res ${r.cls}" type="button" data-act="item"${tip} aria-label="${esc(`${r.label}, ${p.name}. Details`)}">${ic(r.icon)}${r.short || r.label}</button>`;
      }
    }
    const off = live() || !!background() || checking() || p.truncated;
    const why = p.truncated ? ' title="Update App Installer to update this app from WinCleaner"' : "";
    return `<button class="btn btn-gray btn-sm" type="button" data-act="update"${off ? " disabled" : ""}${why} aria-label="Update ${esc(p.name)}">Update</button>`;
  }

  function rowHTML(p, done) {
    const on = U.selected.has(p.key);
    const off = live() || !!background() || p.truncated || done.has(p.key);
    return (
      `<div class="uc-row${on ? " sel" : ""}" role="listitem" data-key="${esc(p.key)}">` +
      `<input class="uc-cb" type="checkbox"${on ? " checked" : ""}${off ? " disabled" : ""} aria-label="Select ${esc(p.name)}" />` +
      iconOf(p, 32) +
      `<div class="uc-id"><div class="uc-n" title="${esc(p.name)}">${esc(p.name)}</div>` +
      `<div class="uc-m"><span class="uc-pid" title="${esc(p.id)}">${esc(p.id)}</span>${srcHTML(p.source)}</div>` +
      `<div class="uc-m2 tnum">${verHTML(p.installed, p.available, p.unknownVersion)}</div></div>` +
      `<div class="uc-ver tnum">${verHTML(p.installed, p.available, p.unknownVersion)}</div>` +
      `<div class="uc-act">${actionHTML(p)}</div>` +
      `<button class="uc-more" type="button" aria-haspopup="menu" aria-expanded="false" aria-label="More for ${esc(p.name)}">${ic("ellipsis")}</button>` +
      "</div>"
    );
  }

  function emptyHTML(title, sub = "", action = "") {
    return `<div class="uc-empty"><strong>${title}</strong>${sub ? `<span>${sub}</span>` : ""}${action}</div>`;
  }

  function renderAvail(force = false) {
    const el = $("ucAvail");
    const d = U.data;
    const result = listResult();
    const sp = split(result);
    const s = shownSession();
    const sig = [
      result ? result.checkedAt : 0,
      rulesSig(),
      [...U.selected].join(","),
      s ? `${s.sessionId}:${s.items.map((it) => `${it.state}${it.restart ? "r" : ""}`).join(",")}` : "",
      U.inventory.length,
      d ? `${d.check.running}:${d.check.error ? d.check.error.message : ""}:${!!d.background}:${d.winget.state}` : "",
      ctx.isCleanupBusy(),
    ].join("|");
    if (!force && sig === U.sigs.avail) return;
    U.sigs.avail = sig;

    const done = updatedKeys();
    const keys = new Set(selectable(sp, done).map((p) => p.key));
    for (const k of [...U.selected]) if (!keys.has(k)) U.selected.delete(k);
    const count = badgeCount(sp);
    const waiting = waitingCount(sp, done);
    const picked = [...U.selected].length;
    const hidden = sp.skipped.length + sp.ignored.length;
    let note = "";
    if (result && d && d.check.error && !s) note = `<span class="uc-note">Results from ${esc(dayTime(result.checkedAt))}</span>`;
    else if (result && result.warnings && result.warnings.length) note = `<span class="uc-note w">${esc(result.warnings[0].replace(/\.$/, ""))}</span>`;
    const lockAll = live() || !!background() || !keys.size;
    const head =
      '<div class="uc-lh">' +
      `<label class="uc-all"><input class="uc-cb" type="checkbox" id="ucAll" aria-label="Select all updates"${lockAll ? " disabled" : ""}${keys.size && picked === keys.size ? " checked" : ""} />` +
      `<span class="tnum">${waiting ? `${fmt(waiting)} available` : "No updates"}</span></label>` +
      note +
      (hidden ? `<button class="plain uc-lh-r" type="button" data-act="rules">Skipped and ignored (${fmt(hidden)})</button>` : "") +
      "</div>";

    let body;
    if (!d) body = "";
    else if (!result) {
      if (d.check.running) body = '<div class="uc-empty"><span class="spin"></span><span>Checking for updates</span></div>';
      else if (d.winget.state === "missing" || d.winget.state === "outdated") body = emptyHTML("No app list yet", "App updates are listed once winget works on this PC.");
      else body = emptyHTML("Not checked yet");
    } else if (!count) {
      body = emptyHTML(
        "No updates available",
        "",
        hidden ? `<button class="btn btn-gray btn-sm" type="button" data-act="rules">Show skipped and ignored (${fmt(hidden)})</button>` : ""
      );
    } else {
      body =
        `<div role="list" aria-label="Available updates">${sp.available.map((p) => rowHTML(p, done)).join("")}</div>` +
        (sp.picked.length
          ? `<div class="uc-grp" id="ucGrpPicked" title="winget updates these apps only when they are picked">Only when picked (${fmt(sp.picked.length)})</div>` +
            `<div role="list" aria-labelledby="ucGrpPicked">${sp.picked.map((p) => rowHTML(p, done)).join("")}</div>`
          : "");
    }
    const scroll = el.querySelector(".uc-scroll");
    const top = scroll ? scroll.scrollTop : 0;
    const html = `${head}<div class="uc-scroll">${body}</div>`;
    // A rebuilt list replaces the ⋯ button an open row menu belongs to: the menu closes and
    // focus goes to the new button of the same row.
    const anchor = menuAnchor();
    const menuRow = el._html !== html && anchor && el.contains(anchor) ? anchor.closest("[data-key]") : null;
    if (menuRow) closeMenu(false);
    swapHTML(el, html);
    if (menuRow) {
      const more = el.querySelector(`[data-key="${CSS.escape(menuRow.dataset.key)}"] .uc-more`);
      if (more && !more.disabled) more.focus({ preventScroll: true });
    }
    const all = $("ucAll");
    if (all) all.indeterminate = picked > 0 && picked < keys.size;
    const nextScroll = el.querySelector(".uc-scroll");
    if (nextScroll) nextScroll.scrollTop = top;
  }

  // ---------------------------------------------------------------- Queue and Recently updated

  function doneRowHTML(it, { pos = 0, history = false } = {}) {
    let right;
    if (pos) {
      right = `<span class="uc-qpos tnum" title="Position in the queue">${fmt(pos)}</span>`;
    } else {
      const r = resultOf(it) || { label: history ? "Not run" : LIVE.includes(it.state) ? "Updating" : "Queued", cls: "mute", icon: "circle-stop" };
      const reason = it.result && (it.result !== "updated" || it.restart) ? it.message : "";
      right =
        `<span class="uc-res ${r.cls}">${ic(r.icon)}${r.label}</span>` +
        (reason ? `<span class="uc-qr" title="${esc(reason)}">${esc(reason)}</span>` : "") +
        `<span class="uc-qt tnum">${it.endedAt ? hm(it.endedAt) : ""}</span>` +
        `<button class="plain" type="button" data-act="item" aria-label="${esc(`Details for ${it.name}`)}">Details</button>`;
    }
    return (
      `<div class="uc-q" role="listitem" data-key="${esc(it.key)}">` +
      iconOf(it, 32) +
      `<div class="uc-id"><div class="uc-n" title="${esc(it.name)}">${esc(it.name)}</div><div class="uc-m tnum">${verHTML(it.from, it.to, !/\d/.test(String(it.from || "")))}</div></div>` +
      `<div class="uc-qa">${right}</div></div>`
    );
  }

  function renderQueue(force = false) {
    const el = $("ucQueue");
    const s = sess();
    const sig = s ? `${s.sessionId}|${s.state}|${s.items.map((it) => `${it.state}:${it.restart}`).join(",")}|${U.inventory.length}` : "none";
    if (!force && sig === U.sigs.queue) return;
    U.sigs.queue = sig;
    if (!s) {
      swapHTML(el, `<div class="uc-scroll">${emptyHTML("Nothing in the queue")}</div>`);
      return;
    }
    const t = sessionTotals(s);
    const next = s.items.filter((it) => it.state === "queued");
    const done = s.items.filter((it) => it.result);
    const head =
      '<div class="uc-lh">' +
      `<span class="uc-lt tnum">${esc(`${plural(t.apps, "app", "apps")}, ${fmt(t.done)} finished`)}</span>` +
      (s.state === "stopping" ? '<span class="uc-note">Stopping after this app</span>' : "") +
      "</div>";
    const group = (id, title, list, opts) =>
      `<div class="uc-grp" id="${id}">${esc(title)} (${fmt(list.length)})</div><div role="list" aria-labelledby="${id}">${list.map((it) => doneRowHTML(it, opts(it))).join("")}</div>`;
    const body =
      (next.length ? group("ucGrpNext", "Up next", next, (it) => ({ pos: s.items.indexOf(it) + 1 })) : "") +
      (done.length ? group("ucGrpDone", "Finished", done, () => ({})) : "") ||
      emptyHTML("Nothing else in the queue", "The app being updated is shown above.");
    swapHTML(el, `${head}<div class="uc-scroll">${body}</div>`);
  }

  async function loadHistory(force = false) {
    if (U.historyLoading) {
      // The load in flight may predate a session that just ended, so it runs again afterwards.
      if (force) U.historyAgain = true;
      return;
    }
    if (U.history && !force) return;
    U.historyLoading = true;
    try {
      const d = await api.appUpdatesHistory();
      U.history = Array.isArray(d.history) ? d.history : [];
      U.historyError = "";
    } catch (e) {
      // An earlier list stays; without one, Recently updated shows the error.
      U.historyError = e.message || "The history could not be read.";
    } finally {
      U.historyLoading = false;
    }
    if (U.historyAgain) {
      U.historyAgain = false;
      loadHistory(true);
      return;
    }
    if (U.view === "recent") renderRecent(true);
  }

  function historyTotals(h) {
    const t = sessionTotals({ items: h.items });
    let result;
    if (h.state === "interrupted") result = chip("label-tertiary", "Interrupted");
    else if (h.state === "running") result = chip("accent", "Running");
    else if (t.restart) result = chip("orange", "Restart needed");
    else if (t.cancelled) result = chip("label-tertiary", "Stopped");
    else result = "Completed";
    return { t, result };
  }

  function renderRecent(force = false) {
    const el = $("ucRecent");
    const list = U.history;
    const failed = !list && !U.historyLoading && U.historyError;
    const sig = `${U.openSessionId || ""}|${list ? list.map((h) => `${h.sessionId}:${h.state}:${h.endedAt}`).join(",") : failed ? `error:${U.historyError}` : "loading"}|${U.inventory.length}`;
    if (!force && sig === U.sigs.recent) return;
    U.sigs.recent = sig;
    if (failed) {
      swapHTML(el, `<div class="uc-scroll">${emptyHTML("Recently updated could not be loaded", esc(U.historyError), btn("Try again", "history"))}</div>`);
      return;
    }
    if (!list) {
      swapHTML(el, '<div class="uc-scroll"><div class="uc-empty"><span class="spin"></span></div></div>');
      return;
    }
    const open = U.openSessionId && list.find((h) => h.sessionId === U.openSessionId);
    if (open) {
      const { result } = historyTotals(open);
      const head =
        '<div class="uc-lh">' +
        `<button class="plain uc-back" type="button" data-act="back">${ic("chevron-left")}All sessions</button>` +
        `<span class="uc-lt tnum">${esc(whenLabel(open.startedAt))}</span>` +
        `<span class="uc-note tnum">${esc(`${plural(open.items.length, "app", "apps")}${open.admin ? ", Admin mode" : ""}`)}</span>` +
        `<span class="uc-lh-r uc-ht-res">${result}</span>` +
        "</div>";
      const rows = `<div role="list" aria-label="Apps in this session">${open.items.map((it) => doneRowHTML(it, { history: true })).join("")}</div>`;
      swapHTML(el, `${head}<div class="uc-scroll">${rows}</div>`);
      return;
    }
    U.openSessionId = null;
    if (!list.length) {
      swapHTML(
        el,
        `<div class="uc-scroll">${emptyHTML("No updates installed yet", "Sessions from Update center appear here with each app’s old and new version.")}</div>`
      );
      return;
    }
    const head =
      '<div class="uc-ht uc-ht-head" aria-hidden="true"><span>Started</span><span class="r">Apps</span><span class="r">Updated</span><span class="r">Failed</span><span>Result</span><span></span></div>';
    const rows = list
      .map((h) => {
        const { t, result } = historyTotals(h);
        return (
          `<button class="uc-ht uc-ht-row" type="button" data-sid="${esc(h.sessionId)}" aria-label="${esc(`${whenLabel(h.startedAt)}: ${plural(t.apps, "app", "apps")}, ${fmt(t.updated)} updated, ${fmt(t.failed)} failed`)}">` +
          `<span class="tnum">${esc(whenLabel(h.startedAt))}</span>` +
          `<span class="r tnum">${fmt(t.apps)}</span>` +
          `<span class="r tnum b">${fmt(t.updated)}</span>` +
          `<span class="r tnum${t.failed ? " err" : ""}">${fmt(t.failed)}</span>` +
          `<span class="uc-ht-res">${result}</span>` +
          `<span class="ic chev">${ic("chevron-right")}</span></button>`
        );
      })
      .join("");
    swapHTML(el, `${head}<div class="uc-scroll">${rows}</div>`);
  }

  function renderTabs() {
    const n = waitingCount(split(listResult()));
    setHTMLSafe($("ucTabAvail"), n ? `Available <span class="uc-tn tnum">${fmt(n)}</span>` : "Available");
    const q = $("ucTabQueue");
    const has = !!sess();
    q.disabled = !has;
    q.title = has ? "" : "The queue starts with the first update";
    if (!has && U.view === "queue") setView("available");
  }

  function setHTMLSafe(el, html) {
    if (el._html !== html) {
      el._html = html;
      el.innerHTML = html;
    }
  }

  function renderPanel(force = false) {
    if (U.view === "available") renderAvail(force);
    else if (U.view === "queue") renderQueue(force);
    else renderRecent(force);
  }

  function setView(v, focus = false) {
    if (v === "queue" && !sess()) v = "available";
    const changed = v !== U.view;
    U.view = v;
    for (const b of $("ucTabs").querySelectorAll('[role="tab"]')) {
      const on = b.dataset.v === v;
      b.setAttribute("aria-selected", String(on));
      b.tabIndex = on ? 0 : -1;
      if (on && focus) b.focus();
    }
    const panels = { available: $("ucAvail"), queue: $("ucQueue"), recent: $("ucRecent") };
    for (const [k, el] of Object.entries(panels)) el.hidden = k !== v;
    if (v === "recent") {
      U.openSessionId = null;
      loadHistory(true);
    }
    renderPanel(true);
    if (changed && !RM) gsap.fromTo(panels[v], { autoAlpha: 0.2, y: 6 }, { autoAlpha: 1, y: 0, duration: 0.3, ease: "power2.out", clearProps: "transform" });
  }

  // ---------------------------------------------------------------- badge

  function renderBadge() {
    const d = U.data;
    const n = d && d.result && !wingetBroken() ? waitingCount(split(d.result)) : 0;
    const running = live();
    const b = $("ucBadge");
    b.hidden = !n;
    b.textContent = n > 99 ? "99+" : fmt(n);
    $("ucNavI").toggleAttribute("hidden", running);
    $("ucNavSpin").hidden = !running;
    $("ucBadgeSr").textContent = running ? ", updating apps" : n ? `, ${plural(n, "update", "updates")} available` : "";
    if (n !== U.badgeN && U.badgeN > -1 && n && !RM) gsap.fromTo(b, { scale: 1 }, { scale: 1.15, duration: 0.125, yoyo: true, repeat: 1, ease: "power2.out" });
    U.badgeN = n;
  }

  function render() {
    renderBadge();
    if (S.view !== "updates") return;
    renderTabs();
    renderStage();
    renderPanel();
  }

  // ---------------------------------------------------------------- server snapshot

  function itemNote(it) {
    if (it.result === "updated") return it.restart ? `${it.name} updated. ${it.message}` : `${it.name} updated`;
    if (it.result === "failed") return `${it.name} failed. ${it.message}`;
    if (it.result === "notApplicable") return `${it.name} was already up to date`;
    return "";
  }

  function onSessionEnd(s, notes) {
    const t = sessionTotals(s);
    const text = endText(t);
    sound.cue(t.failed ? "error" : "done");
    announce([...notes, text].filter(Boolean).join(". "));
    if (S.view !== "updates") notify(text, t.failed ? "err" : "ok");
    U.history = null;
    if (U.view === "recent") loadHistory(true);
    if (!RM && S.view === "updates") {
      gsap.delayedCall(0.05, () => {
        const n = $("ucFigN");
        if (n) gsap.fromTo(n, { scale: 1 }, { scale: 1.12, duration: 0.16, yoyo: true, repeat: 1, ease: "power2.out", transformOrigin: "0% 80%" });
      });
    }
  }

  function applySnapshot(next) {
    if (!next) return;
    const prev = U.data;
    U.data = next;
    U.loadError = "";
    const ps = prev && prev.session;
    const ns = next.session;
    if (ps && ns && ps.sessionId === ns.sessionId) {
      const notes = ns.items.filter((it, i) => it.result && it.result !== "cancelled" && !(ps.items[i] && ps.items[i].result)).map(itemNote);
      if (isLive(ps) && !isLive(ns)) onSessionEnd(ns, notes);
      else if (notes.length) announce(notes.join(". "));
    }
    if (U.frozen && (!ns || ns.sessionId !== U.frozen.sessionId)) U.frozen = null;
    if (prev && prev.check.running && !next.check.running && U.userCheck) {
      U.userCheck = false;
      if (next.check.error && S.view !== "updates") notify(next.check.error.message, "err");
    }
    render();
    if (needsPoll()) pollLoop();
  }

  const needsPoll = () => !U.paused && !!U.data && (U.data.check.running || isLive(U.data.session) || !!U.data.background);

  async function pollLoop() {
    if (U.polling) return;
    U.polling = true;
    let fails = 0;
    try {
      while (needsPoll()) {
        const quiet = U.data.background && !live() && !checking();
        await sleep(fails ? Math.min(3000, 400 * fails) : quiet ? BACKGROUND_POLL_MS : POLL_MS);
        if (!needsPoll()) break;
        let d;
        try {
          d = await api.appUpdates();
          fails = 0;
        } catch {
          fails++;
          // A busy PC can stall the server; give up after about a minute.
          if (fails >= 30) {
            notify("Lost contact with WinCleaner", "err");
            break;
          }
          continue;
        }
        if (!U.paused) applySnapshot(d.updates);
      }
    } finally {
      U.polling = false;
    }
  }

  async function reload() {
    try {
      const d = await api.appUpdates();
      applySnapshot(d.updates);
    } catch (e) {
      if (!U.data) {
        U.loadError = e.message;
        render();
      }
    }
  }

  // ---------------------------------------------------------------- installed app icons

  function setInventory(list) {
    U.inventory = Array.isArray(list) ? list : [];
    U.appIndex = buildAppIndex(U.inventory);
    U.sigs.avail = U.sigs.queue = U.sigs.recent = "";
    if (S.view === "updates") {
      if (stageMode() !== "running") U.sigs.stage = "";
      renderStage();
      renderPanel(true);
    }
  }

  /** App icons come from the Installed apps list; a list older than a day is read again first. */
  async function ensureInventory() {
    if (U.invState !== "idle") return;
    U.invState = "loading";
    try {
      let d = await api.apps();
      setInventory(d.inventory);
      const fresh = U.inventory.length && d.inventoryAt && Date.now() - d.inventoryAt < INVENTORY_STALE_MS;
      let scanning = !!(d.scan && !d.scan.finished);
      if (!fresh && !scanning) {
        try {
          await api.scanApps({ inventoryOnly: true });
          scanning = true;
        } catch (e) {
          scanning = !!(e.data && e.data.scan && !e.data.scan.finished);
        }
      }
      for (let i = 0; scanning && i < 90; i++) {
        await sleep(2000);
        const next = await api.apps().catch(() => null);
        if (!next) continue;
        d = next;
        if (Array.isArray(d.inventory) && d.inventory.length !== U.inventory.length) setInventory(d.inventory);
        scanning = !!(d.scan && !d.scan.finished);
      }
      if (d && Array.isArray(d.inventory)) setInventory(d.inventory);
    } catch {
      /* the neutral app tiles stay */
    }
    U.invState = "done";
  }

  // ---------------------------------------------------------------- actions

  function askAdmin(n) {
    return new Promise((resolve) => {
      $("ucAdminT").textContent = `Update ${plural(n, "app", "apps")} with Admin mode?`;
      $("ucAdminAsk").checked = false;
      sheets.open($("shUcAdmin"), {
        initial: $("shUcAdmin").querySelector('[data-choice="admin"]'),
        onClose: (choice) => resolve(choice === "admin" || choice === "without" ? choice : "cancel"),
      });
    });
  }

  async function startSession(keys) {
    if (U.starting || !keys.length || live()) return;
    if (ctx.isCleanupBusy()) {
      notify("Wait for the current run to finish", "err");
      return;
    }
    U.starting = true;
    try {
      if (keys.length >= 2 && !isAdmin() && cfg().adminOffer !== false) {
        const choice = await askAdmin(keys.length);
        if (choice === "cancel") return;
        if (choice === "admin") {
          if (!(await ctx.enableAdmin({ from: "updates" }))) return;
          await reload();
        }
      }
      const d = await api.installAppUpdates(keys);
      const s = d.updates.session;
      U.frozen = s ? { sessionId: s.sessionId, result: d.updates.result } : null;
      U.selected.clear();
      U.dismissed = "";
      sessionStorage.removeItem(DISMISS_KEY);
      sound.cue("clean");
      announce(`Updating ${plural(keys.length, "app", "apps")}`);
      applySnapshot(d.updates);
    } catch (e) {
      notify(e.message, "err");
      if (e.data && e.data.updates) applySnapshot(e.data.updates);
    } finally {
      U.starting = false;
    }
  }

  async function check() {
    if (live() || checking()) return;
    U.userCheck = true;
    try {
      const d = await api.checkAppUpdates("user");
      applySnapshot(d.updates);
    } catch (e) {
      U.userCheck = false;
      notify(e.message, "err");
      if (e.data && e.data.updates) applySnapshot(e.data.updates);
    }
  }

  function autoCheck() {
    const d = U.data;
    if (!d || live() || checking() || d.background || cfg().autoCheck === false || U.paused) return;
    api
      .checkAppUpdates("auto")
      .then((r) => applySnapshot(r.updates))
      .catch(() => {});
  }

  function stopSession() {
    const s = sess();
    if (!isLive(s) || s.state === "stopping") return;
    s.state = "stopping";
    render();
    api
      .stopAppUpdates(s.sessionId)
      .then((d) => applySnapshot(d.updates))
      .catch((e) => {
        notify(e.message, "err");
        reload();
      });
  }

  function endInstaller() {
    const s = sess();
    const cur = currentItem(s);
    if (!cur || !cur.stalled) return;
    $("ucEndT").textContent = `End the ${cur.name} installer?`;
    sheets.open($("shUcEnd"), {
      initial: $("shUcEnd").querySelector('[data-choice="cancel"]'),
      onClose: (choice) => {
        if (choice !== "end") return;
        api
          .stopAppUpdates(s.sessionId, true)
          .then((d) => applySnapshot(d.updates))
          .catch((e) => notify(e.message, "err"));
      },
    });
  }

  function dismiss() {
    const s = sess();
    if (!s || isLive(s)) return;
    U.dismissed = s.sessionId;
    sessionStorage.setItem(DISMISS_KEY, s.sessionId);
    U.frozen = null;
    render();
  }

  /** Saves an Update center setting or rule; on failure undoes it and says why. */
  function saveRules(patch, revert) {
    return api.saveConfig({ appUpdates: patch }).catch((e) => {
      revert();
      render();
      if (sheets.current === $("shUcRules")) renderRules();
      notify(e.message, "err");
    });
  }

  function skipVersion(p) {
    const c = cfg();
    const before = c.skipped[p.key];
    const entry = { version: p.available.slice(0, 128), name: p.name.slice(0, 200), at: Date.now() };
    c.skipped[p.key] = entry;
    U.selected.delete(p.key);
    render();
    notify(`${p.name} ${p.available} skipped`, "ok");
    saveRules({ skipped: { [p.key]: entry } }, () => {
      if (before === undefined) delete c.skipped[p.key];
      else c.skipped[p.key] = before;
    });
  }

  function ignoreApp(p) {
    const c = cfg();
    const before = c.ignored[p.key];
    const entry = { name: p.name.slice(0, 200), at: Date.now() };
    c.ignored[p.key] = entry;
    U.selected.delete(p.key);
    render();
    notify(`${p.name} ignored`, "ok");
    saveRules({ ignored: { [p.key]: entry } }, () => {
      if (before === undefined) delete c.ignored[p.key];
      else c.ignored[p.key] = before;
    });
  }

  function restoreRule(kind, key) {
    const c = cfg();
    const before = c[kind][key];
    if (!before) return;
    delete c[kind][key];
    renderRules();
    render();
    notify(`${before.name || key.slice(key.indexOf(":") + 1)} restored`, "ok");
    saveRules({ [kind]: { [key]: null } }, () => {
      c[kind][key] = before;
    });
  }

  function copyText(text, done) {
    navigator.clipboard
      .writeText(text)
      .then(() => notify(done, "ok"))
      .catch(() => notify("The text could not be copied", "err"));
  }

  function rowMenu(p, anchor) {
    const busy = live();
    openMenu(
      anchor,
      [
        { label: `Skip version ${p.available}`, action: "skip", disabled: busy },
        { label: `Ignore ${p.name}`, action: "ignore", disabled: busy },
        "sep",
        { label: "Copy package ID", action: "copy" },
        { label: "Details", action: "details" },
      ],
      {
        label: `Actions for ${p.name}`,
        onPick: (action) => {
          if (action === "skip") skipVersion(p);
          else if (action === "ignore") ignoreApp(p);
          else if (action === "copy") copyText(p.id, "Package ID copied");
          else if (action === "details") openDetails(p, "pkg");
        },
      }
    );
  }

  // ---------------------------------------------------------------- sheets

  function openSettings() {
    const c = cfg();
    $("ucSetAuto").checked = c.autoCheck !== false;
    $("ucSetUnknown").checked = !!c.includeUnknown;
    $("ucSetAdmin").checked = c.adminOffer !== false;
    const w = U.data && U.data.winget;
    let ver = "Not checked yet";
    if (w && w.state === "missing") ver = "Not installed";
    else if (w && w.version) ver = `Version ${w.version}${w.state === "outdated" ? ", needs an update" : ""}`;
    $("ucSetVer").textContent = ver;
    sheets.open($("shUcSettings"), { initial: $("shUcSettings").querySelector("[data-close]") });
  }

  function saveSetting(key, input) {
    const c = cfg();
    const on = input.checked;
    const before = c[key];
    c[key] = on;
    api
      .saveConfig({ appUpdates: { [key]: on } })
      .then(() => {
        // Unknown versions change what winget lists, so the list is read again.
        if (key === "includeUnknown" && !live() && !background()) check();
      })
      .catch((e) => {
        c[key] = before;
        input.checked = before;
        notify(e.message, "err");
      });
  }

  function renderRules() {
    const c = cfg();
    const lists = { skipped: Object.entries(c.skipped), ignored: Object.entries(c.ignored) };
    $("ucRtSkip").textContent = `Skipped versions (${fmt(lists.skipped.length)})`;
    $("ucRtIgn").textContent = `Ignored apps (${fmt(lists.ignored.length)})`;
    for (const b of $("ucRulesTabs").querySelectorAll('[role="tab"]')) {
      const on = b.dataset.r === U.rulesTab;
      b.setAttribute("aria-selected", String(on));
      b.tabIndex = on ? 0 : -1;
    }
    const box = $("ucRulesList");
    box.setAttribute("aria-labelledby", U.rulesTab === "skipped" ? "ucRtSkip" : "ucRtIgn");
    const entries = lists[U.rulesTab].sort((a, b) => (b[1].at || 0) - (a[1].at || 0));
    if (!entries.length) {
      box.innerHTML =
        U.rulesTab === "skipped"
          ? emptyHTML("No skipped versions", "Skip version in a row’s menu hides that version until a newer one is out.")
          : emptyHTML("No ignored apps", "Ignore in a row’s menu hides an app’s updates until you restore it.");
      return;
    }
    box.innerHTML = `<div role="list">${entries
      .map(([key, e]) => {
        const i = key.indexOf(":");
        const source = key.slice(0, i);
        const id = key.slice(i + 1);
        const name = e.name || id;
        return (
          `<div class="uc-rule" role="listitem" data-key="${esc(key)}">` +
          iconOf({ key, name, source }, 32) +
          `<div class="uc-id"><div class="uc-n" title="${esc(name)}">${esc(name)}</div><div class="uc-m"><span class="uc-pid" title="${esc(id)}">${esc(id)}</span>${srcHTML(source)}</div></div>` +
          `<div class="uc-rr tnum">${U.rulesTab === "skipped" ? `<span class="uc-rv1" title="${esc(e.version)}">${esc(e.version)}</span>` : ""}<span>${e.at ? esc(cap(dayTime(e.at))) : ""}</span></div>` +
          `<button class="btn btn-gray btn-sm" type="button" data-act="restore" aria-label="Restore ${esc(name)}">Restore</button>` +
          "</div>"
        );
      })
      .join("")}</div>`;
  }

  function openRules() {
    renderRules();
    sheets.open($("shUcRules"), { initial: $("shUcRules").querySelector("[data-close]") });
  }

  /** kind "pkg": a package of the list; "item": an app of a queue or of a saved session. */
  function openDetails(x, kind) {
    U.detail = { x, kind };
    const app = appFor(x);
    const src = sourceOf(x.source).label;
    let title;
    let sub;
    const rows = [
      ["Package", x.id],
      ["Source", src],
    ];
    if (kind === "pkg") {
      title = x.name;
      sub = x.explicit ? "Updated only when picked" : "Update available";
      rows.push(["Installed", x.installed || "Unknown"], ["Available", x.available]);
      const notes = [];
      if (x.truncated) notes.push("This version of winget shortens the package ID. Update App Installer to update this app from WinCleaner.");
      else if (x.explicit) notes.push("winget updates this app only when it is picked, not with Update all.");
      if (x.unknownVersion) notes.push("winget can’t read the installed version, so this app can show as available again after updating.");
      if (notes.length) rows.push(["Status", notes.join(" ")]);
    } else {
      const r = resultOf(x);
      title = r ? r.label : LIVE.includes(x.state) ? "Updating" : x.state === "queued" ? "Queued" : "Not run";
      sub = `${x.name}${x.endedAt ? `, ${whenLabel(x.endedAt)}` : ""}`;
      rows.push(["Installed", x.from || "Unknown"], ["Target", x.to]);
      if (r) rows.push(["Result", x.message || r.label]);
      if (x.result === "failed" && x.hex) rows.push(["Error", `0x${x.hex}`]);
      if (x.installerCode !== null && x.installerCode !== undefined) rows.push(["Installer exit code", String(x.installerCode)]);
      if (x.endedAt) rows.push(["Finished", whenLabel(x.endedAt)]);
    }
    setHTMLSafe($("ucItemIcon"), appIconHTML(app && app.icon, 36));
    $("ucItemRes").textContent = title;
    $("ucItemSub").textContent = sub;
    $("ucItemKv").innerHTML = rows.map(([k, v]) => `<div class="kv"><dt>${k}</dt><dd${WRAP_KEYS.includes(k) ? ' class="wrap"' : ""}>${esc(v)}</dd></div>`).join("");
    U.detail.text = [title, sub, ...rows.map(([k, v]) => `${k}: ${v}`)].join("\n");
    const pkg = pkgByKey(x.key) || (U.data && U.data.result && U.data.result.packages.find((p) => p.key === x.key));
    $("ucItemRetry").hidden = !(kind === "item" && x.result === "failed" && pkg && !pkg.truncated && !live() && !background());
    $("ucItemOpen").hidden = !(app && app.location);
    U.detail.app = app;
    sheets.open($("shUcItem"), { initial: $("shUcItem").querySelector("[data-close]") });
  }

  function itemByKey(key, from) {
    const s = from === "recent" ? (U.history || []).find((h) => h.sessionId === U.openSessionId) : sess();
    return s ? s.items.find((it) => it.key === key) || null : null;
  }

  // ---------------------------------------------------------------- events

  $("ucTabs").addEventListener("click", (e) => {
    const b = e.target.closest('[role="tab"]');
    if (b && !b.disabled && b.dataset.v !== U.view) setView(b.dataset.v);
  });

  $("ucTabs").addEventListener("keydown", (e) => {
    if (!["ArrowLeft", "ArrowRight", "Home", "End"].includes(e.key)) return;
    e.preventDefault();
    const tabs = [...$("ucTabs").querySelectorAll('[role="tab"]:not([disabled])')];
    const i = tabs.findIndex((b) => b.dataset.v === U.view);
    let j = (i + (e.key === "ArrowRight" ? 1 : -1) + tabs.length) % tabs.length;
    if (e.key === "Home") j = 0;
    else if (e.key === "End") j = tabs.length - 1;
    setView(tabs[j].dataset.v, true);
  });

  $("ucSettings").addEventListener("click", openSettings);

  $("ucStage").addEventListener("click", (e) => {
    const b = e.target.closest("[data-act]");
    if (!b || b.disabled) return;
    const act = b.dataset.act;
    if (act === "check") check();
    else if (act === "all") startSession(split(U.data && U.data.result).batch.map((p) => p.key));
    else if (act === "selected") startSession(selectedKeys());
    else if (act === "stop") stopSession();
    else if (act === "end") endInstaller();
    else if (act === "results") setView("queue", true);
    else if (act === "done") dismiss();
    else if (act === "winget") api.getWinget().catch((err) => notify(err.message, "err"));
    else if (act === "reload") reload();
  });

  $("ucAvail").addEventListener("change", (e) => {
    const cb = e.target.closest(".uc-cb");
    if (!cb) return;
    if (cb.id === "ucAll") {
      const keys = selectable(split(listResult())).map((p) => p.key);
      if (cb.checked) for (const k of keys) U.selected.add(k);
      else U.selected.clear();
    } else {
      const row = cb.closest(".uc-row");
      if (!row) return;
      if (cb.checked) U.selected.add(row.dataset.key);
      else U.selected.delete(row.dataset.key);
    }
    render();
  });

  $("ucAvail").addEventListener("click", (e) => {
    const b = e.target.closest("button");
    if (!b || b.disabled) return;
    const row = b.closest(".uc-row");
    const p = row ? pkgByKey(row.dataset.key) : null;
    if (b.dataset.act === "rules") openRules();
    else if (!p) return;
    else if (b.classList.contains("uc-more")) rowMenu(p, b);
    else if (b.dataset.act === "update") startSession([p.key]);
    else if (b.dataset.act === "item") {
      const it = itemFor(p.key);
      if (it) openDetails(it, "item");
    }
  });

  $("ucQueue").addEventListener("click", (e) => {
    const b = e.target.closest('[data-act="item"]');
    const row = b && b.closest(".uc-q");
    const it = row ? itemByKey(row.dataset.key, "queue") : null;
    if (it) openDetails(it, "item");
  });

  $("ucRecent").addEventListener("click", (e) => {
    const row = e.target.closest(".uc-ht-row");
    if (row) {
      U.openSessionId = row.dataset.sid;
      renderRecent(true);
      if (!RM) gsap.fromTo("#ucRecent", { autoAlpha: 0.2, x: 8 }, { autoAlpha: 1, x: 0, duration: 0.3, ease: "power2.out", clearProps: "transform" });
      const back = $("ucRecent").querySelector('[data-act="back"]');
      if (back) back.focus();
      return;
    }
    const b = e.target.closest("[data-act]");
    if (!b) return;
    if (b.dataset.act === "back") {
      const sid = U.openSessionId;
      U.openSessionId = null;
      renderRecent(true);
      if (!RM) gsap.fromTo("#ucRecent", { autoAlpha: 0.2, x: -8 }, { autoAlpha: 1, x: 0, duration: 0.3, ease: "power2.out", clearProps: "transform" });
      const r = $("ucRecent").querySelector(`[data-sid="${CSS.escape(sid || "")}"]`);
      if (r) r.focus();
    } else if (b.dataset.act === "item") {
      const row2 = b.closest(".uc-q");
      const it = row2 ? itemByKey(row2.dataset.key, "recent") : null;
      if (it) openDetails(it, "item");
    } else if (b.dataset.act === "history") {
      U.historyError = "";
      renderRecent(true);
      loadHistory(true);
    }
  });

  $("ucSetAuto").addEventListener("change", (e) => saveSetting("autoCheck", e.target));
  $("ucSetUnknown").addEventListener("change", (e) => saveSetting("includeUnknown", e.target));
  $("ucSetAdmin").addEventListener("change", (e) => saveSetting("adminOffer", e.target));

  $("ucRulesTabs").addEventListener("click", (e) => {
    const b = e.target.closest('[role="tab"]');
    if (!b || b.dataset.r === U.rulesTab) return;
    U.rulesTab = b.dataset.r;
    renderRules();
  });

  $("ucRulesTabs").addEventListener("keydown", (e) => {
    if (e.key !== "ArrowLeft" && e.key !== "ArrowRight") return;
    e.preventDefault();
    U.rulesTab = U.rulesTab === "skipped" ? "ignored" : "skipped";
    renderRules();
    $(U.rulesTab === "skipped" ? "ucRtSkip" : "ucRtIgn").focus();
  });

  $("ucRulesList").addEventListener("click", (e) => {
    const b = e.target.closest('[data-act="restore"]');
    const row = b && b.closest(".uc-rule");
    if (!row) return;
    const list = [...$("ucRulesList").querySelectorAll(".uc-rule")];
    const i = list.indexOf(row);
    restoreRule(U.rulesTab, row.dataset.key);
    // Focus moves to the next Restore button, or to the tab when the list is empty.
    const next = [...$("ucRulesList").querySelectorAll('[data-act="restore"]')];
    (next[Math.min(i, next.length - 1)] || $(U.rulesTab === "skipped" ? "ucRtSkip" : "ucRtIgn")).focus();
  });

  $("shUcAdmin").addEventListener("click", (e) => {
    const b = e.target.closest("[data-choice]");
    if (!b) return;
    const choice = b.dataset.choice;
    if (choice !== "cancel" && $("ucAdminAsk").checked) {
      const c = cfg();
      c.adminOffer = false;
      saveRules({ adminOffer: false }, () => {
        c.adminOffer = true;
      });
    }
    sheets.close(choice);
  });

  $("shUcEnd").addEventListener("click", (e) => {
    const b = e.target.closest("[data-choice]");
    if (b) sheets.close(b.dataset.choice);
  });

  $("ucItemCopy").addEventListener("click", () => {
    if (U.detail) copyText(U.detail.text, "Details copied");
  });

  $("ucItemOpen").addEventListener("click", () => {
    const a = U.detail && U.detail.app;
    if (a && a.location) api.openPath({ path: a.location }).catch((e) => notify(e.message, "err"));
  });

  $("ucItemRetry").addEventListener("click", () => {
    const x = U.detail && U.detail.x;
    if (!x) return;
    sheets.close("done");
    startSession([x.key]);
  });

  // ---------------------------------------------------------------- hooks for the window

  return {
    async init() {
      await reload();
      setTimeout(autoCheck, AUTO_DELAY_MS);
    },
    show() {
      U.runKey = "";
      U.runSession = "";
      U.sigs = { avail: "", queue: "", recent: "", stage: "", run: "" };
      $("ucStage").dataset.mode = "";
      render();
      ensureInventory();
      if (U.view === "recent") loadHistory(true);
    },
    render,
    reload,
    /** An update queue runs here or in the background: cleaning, app data resets, Admin mode and restarts wait. */
    isBusy: () => live() || !!background(),
    onAdminState: render,
    /** Admin mode moves the API to another server; polling pauses until it answers. */
    beforeElevate() {
      U.paused = true;
      U.resumeCheck = checking();
    },
    afterElevate() {
      U.paused = false;
      const resume = U.resumeCheck;
      U.resumeCheck = false;
      reload().then(() => {
        if (resume && !checking() && !live()) check();
      });
    },
  };
}
