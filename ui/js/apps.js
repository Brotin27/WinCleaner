// Installed apps: the app list stays on the left; the right side shows the selected app's
// cleanup categories, the folders of the inspected category, the saved scope and its app data.
// Selecting an app or a category never adds anything: only Add to cleanup and Save changes do.

import { api } from "./api.js";
import { esc, fb, fbp, fmt, plural, ic, sleep, shortWhen, whenLabel, basename } from "./format.js";
import {
  CATS,
  CAT_KEYS,
  CAT_NAME,
  ACCESS,
  RULE_TEXT,
  BROWSER_NAME,
  appIconHTML,
  joinNames,
  recordPath,
  pathHTML,
  bucketOf,
  bucketInfo,
  cleanupTotals,
  selectedTotals,
  noCats,
  sameCats,
  sourceText,
  sharedWith,
} from "./apps-model.js";

const $ = (id) => document.getElementById(id);
const RM = matchMedia("(prefers-reduced-motion: reduce)").matches;
const RING = 182.2;
// Results older than this are checked again the first time the view opens.
const STALE_MS = 15 * 60 * 1000;
const RUNNING_NOTE = (name) => `${name} is running. Files it is using stay in place and are logged as In use.`;

function setHTML(el, html) {
  if (el._html !== html) {
    el._html = html;
    el.innerHTML = html;
  }
}

// Sheet rows holding a folder path wrap after its backslashes, not inside folder names.
const PATH_KEYS = ["Path", "Install folder"];

function kvHTML(rows, wrapKeys) {
  return rows
    .map(([k, v]) => {
      if (PATH_KEYS.includes(k)) return `<div class="kv"><dt>${k}</dt><dd class="path">${pathHTML(v)}</dd></div>`;
      return `<div class="kv"><dt>${k}</dt><dd${wrapKeys.includes(k) ? ' class="wrap"' : ""}>${esc(v)}</dd></div>`;
    })
    .join("");
}

/**
 * ctx: S (shared state), sheets, notify, openLocation(key), startReset(appId, app),
 * enableAdmin(), locationsChanged(), isBusy() returning why app data can't be reset now, or "".
 */
export function createInstalledApps(ctx) {
  const { S, sheets, notify } = ctx;
  const gsap = window.gsap;

  const A = {
    loaded: false,
    loading: null,
    loadError: null,
    inventory: [],
    byId: new Map(),
    results: new Map(),
    scannedAt: 0,
    scan: null, // the app check this window follows
    checking: null, // the app being measured right now
    pending: new Set(), // apps to check once the current check ends
    query: "",
    filter: "all",
    sel: null,
    cats: new Map(), // app id -> inspected category
    drafts: new Map(), // app id -> categories not saved yet
    saving: false,
    resumeFull: false, // a full check stopped for Admin mode
  };

  let rowEls = new Map();
  let shownFolders = [];
  let dataFolders = [];
  let sheetFolder = null;
  let folderSig = "";
  let folderKey = "";
  let detectSeen = null;
  let detectGen = 0;

  const catEls = {};
  for (const el of document.querySelectorAll("#iaCats .ia-cat")) {
    catEls[el.dataset.cat] = {
      el,
      cb: el.querySelector(".ia-cb"),
      btn: el.querySelector(".ia-cat-b"),
      v: el.querySelector(".ia-cat-v"),
      s: el.querySelector(".ia-cat-s"),
    };
  }

  // ---------------------------------------------------------------- state helpers

  const isAdmin = () => !!(S.detect && S.detect.isAdmin);
  const savedEntry = (id) => (S.config && S.config.apps && S.config.apps[id]) || null;
  const isAdded = (id) => !!savedEntry(id);
  const savedCats = (id) => {
    const e = savedEntry(id);
    return e ? { ...noCats(), ...e.categories } : noCats();
  };
  const currentCats = (id) => A.drafts.get(id) || savedCats(id);
  const scanning = () => !!(A.scan && !A.scan.finished);
  const selected = () => (A.sel && A.byId.get(A.sel)) || null;

  /** The category whose folders are shown: the one picked, or the first that has folders. */
  function inspected(id) {
    if (A.cats.has(id)) return A.cats.get(id);
    const r = A.results.get(id);
    return (r && CAT_KEYS.find((k) => bucketInfo(bucketOf(r, k)).count > 0)) || "cache";
  }

  function matches(a, q) {
    return a.name.toLowerCase().includes(q) || String(a.publisher || "").toLowerCase().includes(q);
  }

  function shownApps() {
    const q = A.query.trim().toLowerCase();
    return A.inventory.filter((a) => (A.filter !== "added" || isAdded(a.id)) && (!q || matches(a, q)));
  }

  function setInventory(apps) {
    A.inventory = apps.filter((a) => a && typeof a.id === "string" && a.name);
    A.byId = new Map(A.inventory.map((a) => [a.id, a]));
    for (const id of [...A.results.keys()]) if (!A.byId.has(id)) A.results.delete(id);
    if (!A.sel || !A.byId.has(A.sel)) {
      const first = shownApps()[0] || A.inventory[0];
      A.sel = first ? first.id : null;
    }
  }

  // ---------------------------------------------------------------- toolbar

  function renderToolbar() {
    const sc = A.scan;
    let h;
    if (scanning()) {
      const one = sc.appIds.length === 1 ? A.byId.get(sc.appIds[0]) : null;
      // Update center reads the app list for its icons; no folders are measured.
      if (sc.inventoryOnly) h = '<span class="spin mini"></span>Updating the app list';
      else if (one) h = `<span class="spin mini"></span>Checking ${esc(one.name)}`;
      else if (!sc.total) h = '<span class="spin mini"></span>Finding installed apps';
      else h = `<span class="spin mini"></span>Checking apps<b class="tnum">${fmt(sc.checked)} of ${fmt(sc.total)}</b>`;
    } else if (A.loadError) {
      h = "Apps could not be loaded";
    } else if (!A.loaded) {
      h = '<span class="spin mini"></span>Loading apps';
    } else if (A.inventory.length) {
      let n = 0;
      for (const a of A.inventory) if (A.results.has(a.id)) n++;
      h = `Checked<b class="tnum">${fmt(n)} of ${fmt(A.inventory.length)}</b>`;
    } else {
      h = "No apps checked yet";
    }
    setHTML($("iaDisc"), h);
    const btn = $("iaScan");
    btn.textContent = scanning() ? "Stop scan" : "Scan apps";
    btn.disabled = scanning() ? !!sc.stopRequested : !A.loaded;
  }

  // ---------------------------------------------------------------- app list

  function valueHTML(id) {
    if (A.checking === id) return '<span class="ia-row-v m"><span class="spin mini"></span>Checking</span>';
    const r = A.results.get(id);
    if (!r) return '<span class="ia-row-v t">Not scanned</span>';
    const t = cleanupTotals(r);
    if (!t.count) return `<span class="ia-row-v m">${r.browser ? "In Browser cache" : "No cleanup folders"}</span>`;
    if (!t.bytes) return `<span class="ia-row-v m">${t.unknown ? "Unknown" : "Empty"}</span>`;
    return `<span class="ia-row-v tnum">${fb(t.bytes)}</span>`;
  }

  function rowInner(a) {
    const added = isAdded(a.id) ? `<span class="ia-added">${ic("check")}Added</span>` : "";
    const pub = a.publisher || "Publisher unavailable";
    return (
      appIconHTML(a.icon, 32) +
      `<div class="ia-row-m"><div class="ia-row-l"><span class="ia-row-n" title="${esc(a.name)}">${esc(a.name)}</span>${added}</div>` +
      `<div class="ia-row-l"><span class="ia-row-p" title="${esc(pub)}">${esc(pub)}</span>${valueHTML(a.id)}</div></div>`
    );
  }

  function noneHTML(total) {
    if (A.loadError) {
      return `<strong>Installed apps could not be loaded</strong><span>${esc(A.loadError)}</span><button class="btn btn-gray btn-sm" type="button" data-act="retry">Try again</button>`;
    }
    if (!total) {
      if (!A.loaded || scanning()) return '<span class="spin"></span><span>Finding installed apps</span>';
      return "<strong>No installed apps found</strong>";
    }
    const q = A.query.trim();
    if (q) return `<strong>No apps match “${esc(q)}”</strong><button class="btn btn-gray btn-sm" type="button" data-act="clear">Clear search</button>`;
    return '<strong>No apps added to cleanup</strong><button class="btn btn-gray btn-sm" type="button" data-act="all">Show all apps</button>';
  }

  function renderList() {
    const list = $("iaList");
    const none = $("iaNone");
    const shown = shownApps();
    const total = A.inventory.length;
    const filtered = !!A.query.trim() || A.filter !== "all";
    $("iaCount").textContent = !total ? "" : filtered ? `${fmt(shown.length)} of ${plural(total, "app", "apps")}` : plural(total, "app", "apps");
    if (!shown.length) {
      list.hidden = true;
      list.innerHTML = "";
      rowEls = new Map();
      none.hidden = false;
      none.innerHTML = noneHTML(total);
      return;
    }
    none.hidden = true;
    list.hidden = false;
    const active = document.activeElement;
    const focused = active && list.contains(active) ? active.dataset.id : null;
    const top = list.scrollTop;
    // One row is the tab stop: the selected app, or the first one shown.
    const stop = shown.some((a) => a.id === A.sel) ? A.sel : shown[0].id;
    list.innerHTML = shown
      .map(
        (a) =>
          `<li class="ia-row" role="option" id="iar-${a.id}" data-id="${a.id}" aria-selected="${a.id === A.sel}" tabindex="${a.id === stop ? 0 : -1}">${rowInner(a)}</li>`
      )
      .join("");
    rowEls = new Map([...list.children].map((li) => [li.dataset.id, li]));
    list.scrollTop = top;
    if (focused && rowEls.has(focused)) rowEls.get(focused).focus({ preventScroll: true });
  }

  function updRow(id) {
    const li = rowEls.get(id);
    const a = A.byId.get(id);
    if (li && a) li.innerHTML = rowInner(a);
  }

  function selectApp(id, focus = false) {
    if (!id || !A.byId.has(id)) return;
    if (id !== A.sel) {
      A.sel = id;
      for (const li of rowEls.values()) {
        const on = li.dataset.id === id;
        li.setAttribute("aria-selected", String(on));
        li.tabIndex = on ? 0 : -1;
      }
      renderInspector();
      if (!RM) {
        gsap.fromTo(
          ["#iaBody .ia-head", "#iaBody .ia-mid"],
          { autoAlpha: 0.2, y: 6 },
          { autoAlpha: 1, y: 0, duration: 0.3, stagger: 0.04, ease: "power2.out", clearProps: "transform" }
        );
      }
    }
    if (focus) {
      const li = rowEls.get(id);
      if (li) li.focus();
    }
  }

  function clearSearch() {
    A.query = "";
    $("iaQ").value = "";
    $("iaQx").hidden = true;
    renderList();
  }

  // ---------------------------------------------------------------- inspector

  function renderHead(a) {
    const r = A.results.get(a.id);
    const name = $("iaName");
    name.textContent = a.name;
    name.title = a.name;
    const pub = $("iaPub");
    pub.textContent = a.publisher || "Publisher unavailable";
    pub.title = a.publisher || "";
    const ver = $("iaVer");
    ver.textContent = a.version ? `Version ${a.version}` : "Version unavailable";
    ver.title = a.version || "";
    const inst = r && r.installedBytes != null ? r.installedBytes : a.installedBytes;
    $("iaInst").textContent = inst != null ? fb(inst) : "Unavailable";
    setHTML($("iaIcon"), appIconHTML(a.icon, 32));

    // Selected for cleanup: the known bytes of the checked categories.
    const box = $("iaSel");
    if (!r) {
      $("iaSelN").textContent = "—";
      $("iaSelU").textContent = "";
      box.classList.add("muted");
    } else {
      const t = selectedTotals(r, currentCats(a.id));
      const [n, u] = fbp(t.bytes);
      $("iaSelN").textContent = n;
      $("iaSelU").textContent = u;
      box.classList.toggle("muted", !t.n);
    }

    // The ring moves only while this app's folders are being measured.
    const busy = A.checking === a.id;
    $("iaRing").classList.toggle("indet", busy);
    $("iaArc").setAttribute("stroke-dashoffset", String(busy ? RING * 0.75 : RING));
  }

  function renderCats(a) {
    const r = A.results.get(a.id);
    const cur = currentCats(a.id);
    const cat = inspected(a.id);
    const busy = A.checking === a.id;
    for (const c of CATS) {
      const row = catEls[c.key];
      const info = bucketInfo(bucketOf(r, c.key));
      const has = !!r && info.count > 0;
      row.cb.checked = !!cur[c.key];
      // A category without folders cannot be added, but one saved earlier can still be removed.
      row.cb.disabled = !r || (!has && !cur[c.key]);
      row.el.classList.toggle("on", c.key === cat);
      row.el.classList.toggle("off", !!r && !has);
      row.btn.setAttribute("aria-current", String(c.key === cat));
      let v;
      let vm = false;
      let s = "";
      let sc = "";
      if (!r) {
        v = busy ? '<span class="spin mini"></span>Checking' : "Not scanned";
        vm = true;
      } else if (!has) {
        v = "No folders";
        vm = true;
      } else {
        v = info.unknown >= info.count ? "Unknown" : fb(info.bytes);
        if (info.admin) {
          s = info.admin >= info.count ? "Needs admin" : `${fmt(info.admin)} need${info.admin === 1 ? "s" : ""} admin`;
          sc = " w";
        } else if (info.denied) {
          s = info.denied >= info.count ? "Access denied" : `${fmt(info.denied)} denied`;
          sc = " d";
        } else {
          s = plural(info.files, "file", "files");
        }
      }
      setHTML(row.v, v);
      row.v.className = `ia-cat-v tnum${vm ? " m" : ""}`;
      row.s.textContent = s;
      row.s.className = `ia-cat-s tnum${sc}`;
    }
    $("iaChecked").textContent = r ? `Checked ${shortWhen(r.checkedAt)}` : busy ? "Checking" : "Not checked";
    $("iaRecheck").disabled = scanning();
    $("iaRun").hidden = !(r && r.running);
  }

  function folderHTML(f, i, shared, inSheet) {
    const acc = ACCESS[f.access] || ACCESS.denied;
    let open;
    if (f.access === "admin" && !isAdmin() && !inSheet) {
      open = `<button class="plain" type="button" data-act="admin"${S.elevating ? " disabled" : ""}>${ic("shield")}Admin mode</button>`;
    } else {
      open = `<button class="plain" type="button" data-act="open" data-i="${i}">${ic("external-link")}Open in Explorer</button>`;
    }
    const detail = inSheet ? "" : `<button class="plain" type="button" data-act="detail" data-i="${i}">${ic("info")}Details</button>`;
    return (
      '<div class="ia-fo" role="listitem">' +
      `<div class="ia-fo-p">${pathHTML(recordPath(f))}</div>` +
      '<dl class="ia-fo-m">' +
      `<div><dt>Size</dt><dd class="b tnum">${f.bytes == null ? "Unknown" : fb(f.bytes)}</dd></div>` +
      `<div><dt>Files</dt><dd class="tnum">${f.files == null ? "Unknown" : fmt(f.files)}</dd></div>` +
      `<div><dt>Access</dt><dd class="${acc.cls}">${acc.label}</dd></div></dl>` +
      (shared ? `<div class="ia-fo-n">Shared with ${esc(shared)}, cleaned once</div>` : "") +
      `<div class="ia-fo-a">${open}${detail}</div></div>`
    );
  }

  function renderFolders(a, force = false) {
    if (S.detect !== detectSeen) {
      detectSeen = S.detect;
      detectGen++;
    }
    const r = A.results.get(a.id);
    const cat = inspected(a.id);
    const busy = A.checking === a.id;
    const sig = [a.id, cat, r ? r.checkedAt : 0, busy, S.elevating, isAdmin(), detectGen].join("|");
    if (!force && sig === folderSig) return;
    const key = `${a.id}|${cat}`;
    const keep = key === folderKey;
    folderSig = sig;
    folderKey = key;

    const b = bucketOf(r, cat);
    const info = bucketInfo(b);
    $("iaFpT").textContent = CAT_NAME[cat];
    $("iaFpV").textContent = !r || !info.count ? "" : info.unknown >= info.count ? "Unknown" : fb(info.bytes);
    let sub;
    if (!r) sub = busy ? "Checking folders" : "Not scanned";
    else if (!info.count) sub = "No folders";
    else if (info.unknown >= info.count) sub = `${plural(info.count, "folder", "folders")}, size unknown`;
    else if (info.unknown) {
      sub = `${plural(info.files, "file", "files")} in ${plural(info.count - info.unknown, "folder", "folders")}, ${plural(info.unknown, "folder", "folders")} unknown`;
    } else sub = `${plural(info.files, "file", "files")} in ${plural(info.count, "folder", "folders")}`;
    $("iaFpS").textContent = sub;

    const body = $("iaFolders");
    const top = keep ? body.scrollTop : 0;
    shownFolders = r && b && Array.isArray(b.folders) ? b.folders : [];
    if (!r) {
      body.innerHTML = `<div class="ia-fp-empty">${busy ? "Checking this app’s folders" : "Not scanned yet. Check again lists this app’s folders."}</div>`;
    } else if (!shownFolders.length && cat === "cache" && BROWSER_NAME[r.browser]) {
      body.innerHTML =
        '<div class="ia-fp-empty"><span>Cleaned by Browser cache</span>' +
        `<span>${BROWSER_NAME[r.browser]}’s cache folders are part of the Browser cache location in Cleanup.</span>` +
        '<button class="btn btn-gray btn-sm" type="button" data-act="browser">Open Browser cache</button></div>';
    } else if (!shownFolders.length) {
      body.innerHTML =
        `<div class="ia-fp-empty"><span>No ${esc(CAT_NAME[cat])} folders for ${esc(a.name)}</span>` +
        "<span>WinCleaner lists only folders from known layouts and checked app rules.</span></div>";
    } else {
      body.innerHTML = shownFolders.map((f, i) => folderHTML(f, i, sharedWith(S.detect, a.id, f), false)).join("");
    }
    body.scrollTop = top;
  }

  function renderSave(a) {
    const id = a.id;
    const r = A.results.get(id);
    const saved = savedEntry(id);
    const cur = currentCats(id);
    const dirty = A.drafts.has(id);
    const keys = CAT_KEYS.filter((k) => cur[k]);
    const supported = !r || CAT_KEYS.some((k) => bucketInfo(bucketOf(r, k)).count > 0);
    let title;
    let state;
    let stateCls = "";
    let enabled = false;
    if (!supported && !saved) {
      title = "No supported cleanup folders";
      state = BROWSER_NAME[r.browser]
        ? '<button class="plain" type="button" data-act="browser">Open Browser cache</button>'
        : "Can’t be added to cleanup";
    } else if (!keys.length) {
      title = "No categories selected";
      if (saved) {
        state = "Saving removes it from cleanup";
        stateCls = " w";
        enabled = dirty;
      } else {
        state = "Not added to cleanup";
      }
    } else {
      const names = keys.length <= 2 ? joinNames(keys.map((k) => CAT_NAME[k])) : `${keys.length} categories`;
      if (r) {
        const t = selectedTotals(r, cur);
        title = `${names}, ${t.unknown ? `${fmt(t.files)} files known` : plural(t.files, "file", "files")}`;
      } else {
        title = names;
      }
      if (!saved) {
        state = "Not added to cleanup";
        enabled = true;
      } else if (dirty) {
        state = "Unsaved changes";
        stateCls = " w";
        enabled = true;
      } else {
        state = '<button class="plain" type="button" data-act="openloc">Open cleanup location</button>';
      }
    }
    const t = $("iaSaveT");
    t.textContent = title;
    t.title = title;
    const s = $("iaSaveS");
    s.className = `ia-save-s${stateCls}`;
    setHTML(s, state);
    const btn = $("iaSave");
    btn.textContent = A.saving ? "Saving" : saved ? "Save changes" : "Add to cleanup";
    btn.disabled = A.saving || !enabled;
  }

  function renderData(a) {
    const r = A.results.get(a.id);
    const info = bucketInfo(r && r.data);
    let v;
    if (!r) v = A.checking === a.id ? '<span class="spin mini"></span>Checking' : "Not scanned";
    else if (!info.count) v = "None found";
    else v = `${info.unknown >= info.count ? "Unknown size" : fb(info.bytes)} in ${plural(info.count, "folder", "folders")}`;
    setHTML($("iaDataV"), v);
    $("iaData").disabled = !r || !info.count;
  }

  function renderInspector() {
    const a = selected();
    $("iaBlank").hidden = !!a;
    $("iaBody").hidden = !a;
    if (!a) {
      let h;
      if (A.loadError) h = "";
      else if (!A.loaded || (scanning() && !A.inventory.length)) h = '<span class="spin"></span>';
      else if (!A.inventory.length) h = "No installed apps found";
      else h = "Select an app to see its cleanup folders";
      setHTML($("iaBlank"), h);
      return;
    }
    renderHead(a);
    renderCats(a);
    renderFolders(a);
    renderSave(a);
    renderData(a);
  }

  function renderAll() {
    renderToolbar();
    renderList();
    renderInspector();
  }

  // ---------------------------------------------------------------- checking apps

  function follow(info) {
    const scan = {
      scanId: info.scanId,
      lastSeq: 0,
      finished: false,
      state: "running",
      appIds: info.appIds || [],
      inventoryOnly: !!info.inventoryOnly,
      total: info.total || 0,
      checked: 0,
      stopRequested: false,
      waiters: [],
    };
    A.scan = scan;
    renderToolbar();
    renderInspector();
    poll(scan);
  }

  async function startScan(appIds = []) {
    if (scanning()) return;
    try {
      const d = await api.scanApps({ appIds, firstAppId: appIds.length ? undefined : A.sel || undefined });
      follow(d.scan);
    } catch (e) {
      if (e.status === 409 && e.data && e.data.scan) follow(e.data.scan);
      else notify(e.message, "err");
    }
  }

  /** Checks these apps again, after the check in progress if there is one. */
  function requestCheck(ids) {
    for (const id of ids) if (A.byId.has(id)) A.pending.add(id);
    if (scanning() || !A.pending.size) return;
    const list = [...A.pending];
    A.pending.clear();
    startScan(list);
  }

  function stopScan() {
    const sc = A.scan;
    if (!sc || sc.finished || sc.stopRequested) return;
    sc.stopRequested = true;
    renderToolbar();
    api.stopApps(sc.scanId).catch((e) => {
      sc.stopRequested = false;
      renderToolbar();
      if (e.status !== 404) notify(e.message, "err");
    });
  }

  function endScan(scan, state, error, dirty) {
    if (scan.finished) return;
    scan.finished = true;
    scan.state = state;
    const was = A.checking;
    A.checking = null;
    // The app list scan for Update center icons measures nothing, so the sizes are not new.
    if (!scan.appIds.length && !scan.inventoryOnly && state === "completed") A.scannedAt = Date.now();
    for (const f of scan.waiters) f();
    scan.waiters = [];
    if (dirty) {
      if (was) dirty.rows.add(was);
      dirty.insp = true;
    } else {
      if (was) updRow(was);
      renderInspector();
      renderToolbar();
    }
    if (state === "failed" && error) notify(error, "err");
    if (A.pending.size) setTimeout(() => requestCheck([]), 0);
    // The app list is new, but the folder sizes are not: measure them while the view is open.
    else if (scan.inventoryOnly && state === "completed" && S.view === "apps" && (!A.scannedAt || Date.now() - A.scannedAt > STALE_MS)) {
      setTimeout(() => startScan([]), 0);
    }
  }

  function applyLine(scan, l, dirty) {
    if (!l || typeof l.seq !== "number" || l.seq <= scan.lastSeq) return;
    scan.lastSeq = l.seq;
    switch (l.type) {
      case "inventory":
        setInventory(Array.isArray(l.apps) ? l.apps : []);
        scan.total = scan.appIds.length ? scan.appIds.filter((id) => A.byId.has(id)).length : A.inventory.length;
        dirty.list = true;
        dirty.insp = true;
        break;
      case "checking": {
        const prev = A.checking;
        A.checking = l.id;
        if (prev) dirty.rows.add(prev);
        dirty.rows.add(l.id);
        if (prev === A.sel || l.id === A.sel) dirty.insp = true;
        break;
      }
      case "app":
        A.results.set(l.id, l);
        scan.checked++;
        if (A.checking === l.id) A.checking = null;
        dirty.rows.add(l.id);
        if (l.id === A.sel) dirty.insp = true;
        break;
      case "end":
        endScan(scan, l.state || "completed", l.error || null, dirty);
        break;
      default:
        break;
    }
  }

  function paint(dirty) {
    if (dirty.list) renderList();
    else for (const id of dirty.rows) updRow(id);
    if (dirty.insp) renderInspector();
    renderToolbar();
  }

  async function poll(scan) {
    let fails = 0;
    while (!scan.finished && A.scan === scan) {
      let d;
      try {
        d = await api.appsLines(scan.scanId, scan.lastSeq);
        fails = 0;
      } catch (e) {
        fails++;
        // Admin mode switched servers, or the check is gone: nothing more will come.
        if ((e.status >= 400 && e.status < 500) || fails >= 30) {
          endScan(scan, e.status === 404 ? "stopped" : "failed", e.status === 404 ? null : e.message);
          break;
        }
        await sleep(Math.min(3000, 400 * fails));
        continue;
      }
      const dirty = { list: false, rows: new Set(), insp: false };
      for (const l of Array.isArray(d.lines) ? d.lines : []) applyLine(scan, l, dirty);
      if (!scan.finished && !d.live && !d.more) endScan(scan, d.state || "completed", null, dirty);
      paint(dirty);
      if (scan.finished) break;
      await sleep(d.more ? 0 : 300);
    }
  }

  function ensureLoaded() {
    if (A.loaded) return Promise.resolve();
    if (!A.loading) {
      A.loadError = null;
      A.loading = api
        .apps()
        .then((d) => {
          setInventory(Array.isArray(d.inventory) ? d.inventory : []);
          const results = d.results && typeof d.results === "object" ? d.results : {};
          for (const [id, r] of Object.entries(results)) if (A.byId.has(id)) A.results.set(id, r);
          A.scannedAt = d.scannedAt || 0;
          A.loaded = true;
          renderAll();
          if (d.scan && !d.scan.finished) follow(d.scan);
          else if (!A.scannedAt || Date.now() - A.scannedAt > STALE_MS) startScan([]);
        })
        .catch((e) => {
          A.loadError = e.message;
          renderAll();
        })
        .finally(() => {
          A.loading = null;
        });
    }
    return A.loading;
  }

  // ---------------------------------------------------------------- saving the scope

  function toggleCat(cat, on) {
    const a = selected();
    if (!a) return;
    const cur = { ...currentCats(a.id), [cat]: on };
    if (sameCats(cur, savedCats(a.id))) A.drafts.delete(a.id);
    else A.drafts.set(a.id, cur);
    renderHead(a);
    renderSave(a);
  }

  function inspect(cat) {
    const a = selected();
    if (!a || !catEls[cat]) return;
    if (A.cats.get(a.id) === cat) return;
    const before = inspected(a.id);
    A.cats.set(a.id, cat);
    if (before === cat) return;
    renderCats(a);
    renderFolders(a);
    if (!RM) gsap.fromTo("#iaFolders", { autoAlpha: 0.3 }, { autoAlpha: 1, duration: 0.2, ease: "power1.out" });
  }

  async function save() {
    const a = selected();
    if (!a || A.saving) return;
    const id = a.id;
    const saved = savedEntry(id);
    const cur = currentCats(id);
    const any = CAT_KEYS.some((k) => cur[k]);
    const patch = any
      ? { apps: { [id]: { name: a.name.slice(0, 200), enabled: saved ? saved.enabled !== false : true, categories: { ...noCats(), ...cur } } } }
      : { apps: { [id]: null } };
    A.saving = true;
    renderSave(a);
    try {
      const d = await api.saveConfig(patch);
      S.config = d.config;
      A.drafts.delete(id);
      if (A.filter === "added") renderList();
      else updRow(id);
      notify(any ? (saved ? `${a.name} cleanup saved` : `${a.name} added to cleanup`) : `${a.name} removed from cleanup`, "ok");
      ctx.locationsChanged();
    } catch (e) {
      notify(e.message, "err");
    } finally {
      A.saving = false;
      if (A.sel === id) renderInspector();
    }
  }

  // ---------------------------------------------------------------- sheets

  function openFolder(f) {
    if (f) api.openPath({ path: f.path }).catch((e) => notify(e.message, "err"));
  }

  function openFolderSheet(f) {
    const a = selected();
    if (!f || !a) return;
    sheetFolder = f;
    const r = A.results.get(a.id);
    const cat = inspected(a.id);
    const acc = ACCESS[f.access] || ACCESS.denied;
    const shared = sharedWith(S.detect, a.id, f);
    const tile = $("fdTile");
    tile.style.setProperty("--c", "var(--accent)");
    tile.innerHTML = ic("folder-open");
    $("fdName").textContent = f.pattern || basename(f.path);
    $("fdSub").textContent = `${CAT_NAME[cat]}, ${a.name}`;
    const rows = [["Path", f.path]];
    if (f.pattern) rows.push(["Matches", f.kind === "dirs" ? `Folders named ${f.pattern}` : `Files named ${f.pattern}`]);
    rows.push(["Size", f.bytes == null ? "Unknown" : `${fb(f.bytes)} (${fmt(f.bytes)} bytes)`]);
    rows.push(["Files", f.files == null ? "Unknown" : fmt(f.files)]);
    rows.push(["Access", acc.detail]);
    rows.push(["Source", sourceText(f, r && r.rule)]);
    if (shared) rows.push(["Shared with", `${shared}. WinCleaner cleans the folder once.`]);
    $("fdKv").innerHTML = kvHTML(rows, ["Matches", "Access", "Source", "Shared with"]);
    const admin = f.access === "admin" && !isAdmin();
    $("fdOpenL").textContent = admin ? "Admin mode" : "Open in Explorer";
    $("fdOpenI").setAttribute("href", admin ? "#i-shield" : "#i-folder-open");
    $("fdOpen").dataset.act = admin ? "admin" : "open";
    $("fdOpen").disabled = admin && S.elevating;
    sheets.open($("shFolder"), { initial: $("shFolder").querySelector("[data-close]") });
  }

  function openInfo() {
    const a = selected();
    if (!a) return;
    const r = A.results.get(a.id);
    const saved = savedEntry(a.id);
    const inst = r && r.installedBytes != null ? r.installedBytes : a.installedBytes;
    setHTML($("aiIcon"), appIconHTML(a.icon, 36));
    $("aiName").textContent = a.name;
    $("aiSub").textContent = a.source === "store" ? "Microsoft Store app" : "Desktop app";
    let cleanup = "Not added";
    if (saved) {
      const names = joinNames(CATS.filter((c) => saved.categories && saved.categories[c.key]).map((c) => c.name));
      cleanup = `Added: ${names || "no categories"}${saved.enabled === false ? ". Not included in runs." : ""}`;
    }
    const rows = [
      ["Publisher", a.publisher || "Unavailable"],
      ["Version", a.version || "Unavailable"],
      ["Installed size", inst != null ? `${fb(inst)} (${fmt(inst)} bytes)` : "Unavailable"],
      ["Install folder", a.location || "Unavailable"],
      a.source === "store" ? ["Package", a.pfn || "Unavailable"] : ["Registry key", a.regKey || "Unavailable"],
      ["Folder rules", r ? RULE_TEXT[r.rule] || r.rule : "Not scanned"],
      ["Running", r ? (r.running ? "Yes. Files it is using stay in place and are logged as In use." : "No") : "Not scanned"],
      ["Checked", r ? whenLabel(r.checkedAt) : "Not scanned"],
      ["Cleanup", cleanup],
    ];
    $("aiKv").innerHTML = kvHTML(rows, ["Folder rules", "Running", "Cleanup", "Checked"]);
    $("aiOpen").hidden = !a.location;
    sheets.open($("shAppInfo"), { initial: $("shAppInfo").querySelector("[data-close]") });
  }

  function openData() {
    const a = selected();
    const r = a && A.results.get(a.id);
    if (!r) return;
    const info = bucketInfo(r.data);
    dataFolders = (r.data && Array.isArray(r.data.folders) && r.data.folders) || [];
    setHTML($("adIcon"), appIconHTML(a.icon, 36));
    $("adName").textContent = a.name;
    $("adSub").textContent = `${info.unknown >= info.count ? "Unknown size" : fb(info.bytes)}, ${plural(info.files, "file", "files")} in ${plural(info.count, "folder", "folders")}`;
    $("adRun").hidden = !r.running;
    $("adRun").textContent = RUNNING_NOTE(a.name);
    $("adList").innerHTML = dataFolders.map((f, i) => folderHTML(f, i, null, true)).join("");
    const why = ctx.isBusy();
    $("adReset").disabled = !!why || !info.count;
    $("adWhy").textContent = why;
    sheets.open($("shAppData"), { initial: $("shAppData").querySelector("[data-close]") });
  }

  function confirmReset() {
    const a = selected();
    const r = a && A.results.get(a.id);
    if (!r) return;
    const info = bucketInfo(r.data);
    const size = info.unknown ? "" : ` (${fb(info.bytes)})`;
    $("rsT").textContent = `Reset app data for ${a.name}?`;
    $("rsP").textContent =
      `WinCleaner deletes ${plural(info.files, "file", "files")}${size} in ${plural(info.count, "folder", "folders")} once. ` +
      "The settings, sign-ins and saved content in these folders are lost.";
    $("rsRun").hidden = !r.running;
    $("rsRun").textContent = RUNNING_NOTE(a.name);
    const id = a.id;
    const app = { name: a.name, icon: a.icon };
    sheets.open($("shReset"), {
      initial: $("shReset").querySelector('[data-choice="cancel"]'),
      onClose: (choice) => {
        if (choice === "reset") ctx.startReset(id, app);
        else if (A.sel === id) openData();
      },
    });
  }

  // ---------------------------------------------------------------- events

  $("iaQ").addEventListener("input", () => {
    A.query = $("iaQ").value;
    $("iaQx").hidden = !A.query;
    renderList();
  });

  $("iaQ").addEventListener("keydown", (e) => {
    if (e.key === "Escape" && A.query) {
      e.preventDefault();
      e.stopPropagation();
      clearSearch();
    } else if (e.key === "ArrowDown") {
      const li = rowEls.get(A.sel) || $("iaList").firstElementChild;
      if (li) {
        e.preventDefault();
        selectApp(li.dataset.id, true);
      }
    }
  });

  $("iaQx").addEventListener("click", () => {
    clearSearch();
    $("iaQ").focus();
  });

  $("iaFilter").addEventListener("change", () => {
    A.filter = $("iaFilter").value;
    renderList();
  });

  $("iaScan").addEventListener("click", () => (scanning() ? stopScan() : startScan([])));

  $("iaList").addEventListener("click", (e) => {
    const li = e.target.closest(".ia-row");
    if (li) selectApp(li.dataset.id);
  });

  $("iaList").addEventListener("keydown", (e) => {
    const li = e.target.closest(".ia-row");
    if (!li) return;
    let next = null;
    if (e.key === "ArrowDown") next = li.nextElementSibling;
    else if (e.key === "ArrowUp") next = li.previousElementSibling;
    else if (e.key === "Home") next = li.parentElement.firstElementChild;
    else if (e.key === "End") next = li.parentElement.lastElementChild;
    else if (e.key === "Enter" || e.key === " ") next = li;
    else return;
    e.preventDefault();
    if (next) selectApp(next.dataset.id, true);
  });

  $("iaNone").addEventListener("click", (e) => {
    const b = e.target.closest("[data-act]");
    if (!b) return;
    if (b.dataset.act === "clear") {
      clearSearch();
      $("iaQ").focus();
    } else if (b.dataset.act === "all") {
      A.filter = "all";
      $("iaFilter").value = "all";
      renderList();
    } else if (b.dataset.act === "retry") {
      ensureLoaded();
      renderAll();
    }
  });

  // The checkbox only changes what is cleaned; the rest of the row picks the folders shown.
  $("iaCats").addEventListener("click", (e) => {
    if (e.target.closest(".ia-cb")) return;
    const row = e.target.closest(".ia-cat");
    if (row) inspect(row.dataset.cat);
  });

  $("iaCats").addEventListener("change", (e) => {
    const cb = e.target.closest(".ia-cb");
    if (cb) toggleCat(cb.closest(".ia-cat").dataset.cat, cb.checked);
  });

  $("iaRecheck").addEventListener("click", () => {
    if (A.sel) requestCheck([A.sel]);
  });

  $("iaFolders").addEventListener("click", (e) => {
    const b = e.target.closest("button[data-act]");
    if (!b || b.disabled) return;
    const f = shownFolders[Number(b.dataset.i)];
    if (b.dataset.act === "admin") ctx.enableAdmin();
    else if (b.dataset.act === "browser") ctx.openLocation("browserCache");
    else if (b.dataset.act === "open") openFolder(f);
    else if (b.dataset.act === "detail") openFolderSheet(f);
  });

  $("iaInfo").addEventListener("click", openInfo);
  $("iaSave").addEventListener("click", save);
  $("iaData").addEventListener("click", openData);

  $("iaSaveS").addEventListener("click", (e) => {
    if (e.target.closest('[data-act="openloc"]') && A.sel) ctx.openLocation(`app-${A.sel}`);
    else if (e.target.closest('[data-act="browser"]')) ctx.openLocation("browserCache");
  });

  $("aiOpen").addEventListener("click", () => {
    const a = selected();
    if (a && a.location) api.openPath({ path: a.location }).catch((e) => notify(e.message, "err"));
  });

  $("fdCopy").addEventListener("click", () => {
    if (!sheetFolder) return;
    navigator.clipboard
      .writeText(recordPath(sheetFolder))
      .then(() => notify("Path copied", "ok"))
      .catch(() => notify("The path could not be copied", "err"));
  });

  $("fdOpen").addEventListener("click", () => {
    if (!sheetFolder) return;
    if ($("fdOpen").dataset.act === "admin") {
      sheets.close("done");
      ctx.enableAdmin();
    } else {
      openFolder(sheetFolder);
    }
  });

  $("adList").addEventListener("click", (e) => {
    const b = e.target.closest('button[data-act="open"]');
    if (b) openFolder(dataFolders[Number(b.dataset.i)]);
  });

  $("adReset").addEventListener("click", confirmReset);

  $("shReset").addEventListener("click", (e) => {
    const b = e.target.closest("[data-choice]");
    if (b) sheets.close(b.dataset.choice);
  });

  // ---------------------------------------------------------------- hooks for the window

  return {
    show() {
      renderAll();
      ensureLoaded();
    },
    render: renderAll,
    /** From a Cleanup location: shows the app, clearing a search or filter that hides it. */
    async openApp(id) {
      await ensureLoaded();
      if (!A.byId.has(id)) {
        notify("This app is not in the list of installed apps", "err");
        return;
      }
      if (!shownApps().some((a) => a.id === id)) {
        A.query = "";
        $("iaQ").value = "";
        $("iaQx").hidden = true;
        A.filter = "all";
        $("iaFilter").value = "all";
        renderList();
      }
      selectApp(id);
      const li = rowEls.get(id);
      if (li) li.scrollIntoView({ block: "nearest" });
    },
    /** Admin mode is being requested or has changed: the Admin mode buttons follow it. */
    onAdminState() {
      const a = selected();
      if (a && A.loaded) renderFolders(a, true);
    },
    /** The server changes once Admin mode is on, so a check in progress is stopped first. */
    async beforeElevate() {
      const sc = A.scan;
      if (!sc || sc.finished) return;
      A.resumeFull = !sc.appIds.length;
      if (!A.resumeFull) for (const id of sc.appIds) A.pending.add(id);
      await new Promise((resolve) => {
        const timer = setTimeout(resolve, 10000);
        sc.waiters.push(() => {
          clearTimeout(timer);
          resolve();
        });
        stopScan();
      });
    },
    /** After Admin mode: checks again what it stopped, and the apps with protected folders. */
    afterElevate(ok) {
      const full = A.resumeFull;
      A.resumeFull = false;
      if (!A.loaded) return;
      if (full) {
        startScan([]);
        return;
      }
      if (ok) {
        for (const [id, r] of A.results) {
          if ([...CAT_KEYS, "data"].some((k) => bucketInfo(bucketOf(r, k)).admin > 0)) A.pending.add(id);
        }
      }
      requestCheck([]);
    },
    onResetEnd(appId) {
      if (A.loaded && appId) requestCheck([appId]);
    },
    /** A cleanup changed the size of the added apps' folders. */
    onCleanEnd() {
      if (A.loaded) requestCheck(Object.keys((S.config && S.config.apps) || {}));
    },
    onConfigChanged() {
      if (!A.loaded) return;
      for (const id of [...A.drafts.keys()]) if (sameCats(A.drafts.get(id), savedCats(id))) A.drafts.delete(id);
      renderList();
      renderInspector();
    },
  };
}
