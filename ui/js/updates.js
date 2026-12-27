// Updates: the state block in the sidebar and the Updates group in Schedule. The server checks
// GitHub when WinCleaner opens and downloads a new version; every heartbeat brings its state.

import { api } from "./api.js";

const $ = (id) => document.getElementById(id);
const hhmm = (ms) => {
  const d = new Date(ms);
  return `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
};

// Dot class per server state.
const DOT = {
  current: "upd-ok",
  checking: "upd-busy",
  downloading: "upd-dl",
  installing: "upd-dl",
  ready: "upd-ready",
  available: "upd-ready",
  error: "upd-err",
};

/** The state as one line; short is the sidebar version. */
function stateText(u, short) {
  const pct = `${Math.round((u.progress || 0) * 100)}%`;
  switch (u.status) {
    case "checking":
      return "Checking for updates";
    case "current":
      // The sidebar is narrow; the check time is in Schedule → Updates.
      return !short && u.checkedAt ? `Up to date, checked ${hhmm(u.checkedAt)}` : "Up to date";
    case "downloading":
      return short ? `Downloading ${pct}` : `Downloading version ${u.latest}, ${pct}`;
    case "ready":
      return short ? `Version ${u.latest} ready` : `Version ${u.latest} is ready. It installs when you close WinCleaner.`;
    case "available":
      return short ? `Version ${u.latest} available` : `Version ${u.latest} is available. Update this copy with git pull.`;
    case "installing":
      return `Installing version ${u.latest}`;
    case "error":
      return short ? "Check failed" : u.message || "The update check failed.";
    case "off":
      return "Not checked in test mode";
    default:
      return "Not checked yet";
  }
}

export function createUpdates({ S, notify, go, isBusy }) {
  let u = null;
  let readyShown = false;
  let requesting = false;

  function renderSidebar() {
    $("sbUpd").hidden = !u || u.status === "off";
    if (!u) return;
    $("sbUpdDot").className = `dot ${DOT[u.status] || "upd-idle"}`;
    $("sbUpdV").textContent = u.current;
    $("sbUpdS").textContent = stateText(u, true);
    $("sbUpdTrack").hidden = u.status !== "downloading";
    $("sbUpdFill").style.width = `${Math.round((u.progress || 0) * 100)}%`;
    const restart = $("sbUpdRestart");
    restart.hidden = u.status !== "ready";
    restart.disabled = requesting;
  }

  function renderGroup() {
    if (!u) return;
    $("updVer").textContent = u.current;
    $("updDot").className = `dot ${DOT[u.status] || "upd-idle"}`;
    $("updState").textContent = stateText(u, false);
    $("updTrack").hidden = u.status !== "downloading";
    $("updFill").style.width = `${Math.round((u.progress || 0) * 100)}%`;
    $("cUpdate").checked = !S.config || S.config.autoUpdate !== false;
    $("cUpdate").disabled = u.status === "off";
    $("cUpdateSub").textContent =
      u.kind === "source"
        ? "Checks for a new version when WinCleaner opens"
        : "Checks for a new version when WinCleaner opens and installs it when you close WinCleaner";
    const b = $("bUpd");
    const busy = u.status === "checking" || u.status === "downloading" || u.status === "installing";
    b.textContent = u.status === "ready" ? "Restart now" : "Check now";
    b.className = `btn btn-sm ${u.status === "ready" ? "btn-filled" : "btn-gray"}`;
    b.disabled = busy || requesting || u.status === "off";
  }

  /** Called with the state from /api/state and every heartbeat. */
  function render(next) {
    if (!next) return;
    const was = u ? u.status : "";
    u = next;
    renderSidebar();
    renderGroup();
    if (u.status === "ready" && was !== "ready" && !readyShown) {
      readyShown = true;
      notify(`WinCleaner ${u.latest} is ready. It installs when you close WinCleaner.`, "info");
    }
  }

  async function check() {
    requesting = true;
    render({ ...u, status: "checking" });
    try {
      const d = await api.checkUpdate();
      requesting = false;
      render(d.update);
      if (d.update.status === "current") notify(`WinCleaner ${d.update.current} is the latest version`, "ok");
      else if (d.update.status === "error") notify(d.update.message, "err");
    } catch (e) {
      requesting = false;
      notify(e.message, "err");
      renderSidebar();
      renderGroup();
    }
  }

  async function restart() {
    // isBusy() may say why: a cleanup run or app updates.
    const why = isBusy();
    if (why) {
      notify(typeof why === "string" ? why : "Wait for the current run to finish", "err");
      return;
    }
    requesting = true;
    renderSidebar();
    renderGroup();
    try {
      const d = await api.installUpdate();
      render(d.update);
    } catch (e) {
      requesting = false;
      notify(e.message, "err");
      if (e.data && e.data.update) render(e.data.update);
    }
  }

  $("bUpd").addEventListener("click", () => (u && u.status === "ready" ? restart() : check()));
  $("sbUpdRestart").addEventListener("click", restart);
  $("sbUpdGo").addEventListener("click", () => {
    go("schedule");
    $("updGroup").scrollIntoView({ block: "nearest" });
  });

  $("cUpdate").addEventListener("change", (e) => {
    const on = e.target.checked;
    S.config.autoUpdate = on;
    api.saveConfig({ autoUpdate: on }).catch((err) => {
      S.config.autoUpdate = !on;
      e.target.checked = !on;
      notify(err.message, "err");
    });
  });

  return { render, renderGroup };
}
