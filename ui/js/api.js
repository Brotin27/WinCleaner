// Client for the local WinCleaner server. Every call carries the token the server put into
// index.html and gives up after a timeout instead of leaving the window waiting forever.

const TOKEN = (document.querySelector('meta[name="wc-token"]') || {}).content || "";

async function request(method, url, body, { timeout = 20000 } = {}) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeout);
  const headers = { "X-WinCleaner-Token": TOKEN };
  if (method !== "GET") headers["Content-Type"] = "application/json";
  let res;
  let data = null;
  try {
    res = await fetch(url, {
      method,
      headers,
      body: method === "GET" ? undefined : JSON.stringify(body || {}),
      signal: ctrl.signal,
      cache: "no-store",
    });
    data = await res.json().catch(() => null);
  } catch (e) {
    const err = new Error(
      e && e.name === "AbortError" ? "WinCleaner took too long to respond. Try again." : "WinCleaner is not responding. Close the window and open it again."
    );
    err.status = 0;
    throw err;
  } finally {
    clearTimeout(timer);
  }
  if (!res.ok || !data || data.ok === false) {
    const err = new Error((data && data.error) || `Request failed (${res.status})`);
    err.status = res.status;
    err.data = data;
    throw err;
  }
  return data;
}

const LONG = 15 * 60 * 1000; // waits for a UAC prompt

export const api = {
  state: (refresh = false) => request("GET", `/api/state${refresh ? "?refresh=1" : ""}`, null, { timeout: 60000 }),
  history: () => request("GET", "/api/history"),
  startRun: (action, opts = {}) => request("POST", "/api/run", { action, ...opts }),
  stopRun: (runId) => request("POST", "/api/run/stop", { runId }),
  records: (runId, after, limit = 5000) =>
    request("GET", `/api/run/records?runId=${encodeURIComponent(runId)}&after=${after}&limit=${limit}`, null, { timeout: 30000 }),
  saveConfig: (config, extra = {}) => request("POST", "/api/config", { config, ...extra }, { timeout: extra.applySchedule ? LONG : 20000 }),
  /** Saves while the window closes; the request outlives the page. */
  saveConfigOnExit: (config) =>
    fetch("/api/config", {
      method: "POST",
      keepalive: true,
      headers: { "X-WinCleaner-Token": TOKEN, "Content-Type": "application/json" },
      body: JSON.stringify({ config }),
    }).catch(() => {}),
  testToast: () => request("POST", "/api/test-toast"),
  openPath: (body) => request("POST", "/api/open-path", body),
  enableAdmin: () => request("POST", "/api/admin/elevate", {}, { timeout: LONG }),
  /** Cleanup locations again, for example after an app was added in Installed apps. */
  detect: () => request("GET", "/api/detect?refresh=1", null, { timeout: 60000 }),
  /** Installed apps: the last results, and the app check in progress if there is one. */
  apps: () => request("GET", "/api/apps", null, { timeout: 30000 }),
  appsLines: (scanId, after, limit = 400) =>
    request("GET", `/api/apps/lines?scanId=${encodeURIComponent(scanId)}&after=${after}&limit=${limit}`, null, { timeout: 30000 }),
  /** Checks every app, or only appIds; firstAppId is measured first. */
  scanApps: (opts = {}) => request("POST", "/api/apps/scan", opts),
  stopApps: (scanId) => request("POST", "/api/apps/stop", { scanId }),
  /** Asks GitHub for a new version and downloads it; resolves when that has finished. */
  checkUpdate: () => request("POST", "/api/update/check", {}, { timeout: LONG }),
  /** Installs the downloaded version; WinCleaner closes and opens again. */
  installUpdate: () => request("POST", "/api/update/install"),
  /** Update center: the last winget check, the update queue and what is installing now. */
  appUpdates: () => request("GET", "/api/app-updates", null, { timeout: 15000 }),
  /** Starts a winget check; "auto" is skipped by the server when the last check is recent. */
  checkAppUpdates: (reason = "user") => request("POST", "/api/app-updates/check", { reason }),
  installAppUpdates: (keys) => request("POST", "/api/app-updates/install", { keys }),
  /** Stops after the current app; force ends an installer that stopped making progress. */
  stopAppUpdates: (sessionId, force = false) => request("POST", "/api/app-updates/stop", { sessionId, force }),
  appUpdatesHistory: () => request("GET", "/api/app-updates/history"),
  /** Opens App Installer in the Microsoft Store. */
  getWinget: () => request("POST", "/api/app-updates/get-winget", {}),
};

/**
 * Keeps the server alive while this window is open and lets it exit when the window closes.
 * Each beat also brings back requests from other WinCleaner launches (open a run) and
 * whether Admin mode is still running.
 */
export function startLifetime(onBeat) {
  const beat = () =>
    request("POST", "/api/heartbeat", {}, { timeout: 8000 })
      .then((d) => onBeat && onBeat(d))
      .catch(() => {});
  beat();
  setInterval(beat, 2500);
  window.addEventListener("pagehide", () => navigator.sendBeacon(`/api/shutdown?t=${encodeURIComponent(TOKEN)}`, "{}"));
}
