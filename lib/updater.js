// Update checker. When WinCleaner opens it asks GitHub for the latest release; a newer version is
// downloaded in the background, checked against the release's SHA256SUMS.txt, and installed when
// WinCleaner closes (or at once with Restart now):
//   installer copy  runs the new Setup silently; Setup closes WinCleaner and can start it again
//   portable copy   a copy of WinCleaner.exe waits for WinCleaner to close, then extracts the ZIP
//   source copy     only reports the new version; `git pull` updates it
"use strict";

const fs = require("fs");
const path = require("path");
const crypto = require("crypto");
const { spawn, execFile } = require("child_process");

const REPO = "Brotin27/WinCleaner";
const FEED_URL = `https://api.github.com/repos/${REPO}/releases/latest`;
const DOWNLOAD_PREFIX = `https://github.com/${REPO}/releases/download/`;
const SUMS_NAME = "SHA256SUMS.txt";
const TAR = path.join(process.env.SystemRoot || "C:\\Windows", "System32", "tar.exe");

/** "v1.2.3" or "1.2.3" as [1, 2, 3], or null. */
function parseVersion(v) {
  const m = /^v?(\d+)\.(\d+)\.(\d+)$/.exec(String(v || "").trim());
  return m ? m.slice(1).map(Number) : null;
}

function isNewer(latest, current) {
  const a = parseVersion(latest);
  const b = parseVersion(current);
  if (!a || !b) return false;
  for (let i = 0; i < 3; i++) if (a[i] !== b[i]) return a[i] > b[i];
  return false;
}

function assetName(kind, version) {
  return kind === "installer" ? `WinCleaner-Setup-${version}.exe` : `WinCleaner-${version}-portable-win-x64.zip`;
}

function sha256File(file) {
  return new Promise((resolve, reject) => {
    const hash = crypto.createHash("sha256");
    fs.createReadStream(file)
      .on("data", (d) => hash.update(d))
      .on("end", () => resolve(hash.digest("hex")))
      .on("error", reject);
  });
}

function pidAlive(pid) {
  if (!pid) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return e.code === "EPERM";
  }
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/**
 * kind: "installer", "portable" or "source". feedUrl replaces GitHub for tests; downloads are
 * then accepted from any URL the feed names.
 */
function createUpdater({ version, kind, baseDir, cacheDir, logsDir, enabled = true, feedUrl = "", log = () => {} }) {
  const updateDir = path.join(cacheDir, "update");
  const feed = feedUrl || FEED_URL;
  const s = { kind, current: version, status: enabled ? "idle" : "off", latest: "", releaseUrl: "", checkedAt: 0, message: "", progress: 0 };
  let ready = null; // { file, version }
  let checking = null;

  const setError = (message) => {
    s.status = "error";
    s.message = message;
    log(`update: ${message}`);
  };

  async function getJson(url) {
    const res = await fetch(url, {
      headers: { "User-Agent": `WinCleaner/${version}`, Accept: "application/vnd.github+json" },
      signal: AbortSignal.timeout(20000),
    });
    if (res.status === 404) return null; // no release published yet
    if (!res.ok) throw new Error(`GitHub answered ${res.status} ${res.statusText}.`);
    return res.json();
  }

  function trustedAsset(asset) {
    if (!asset || typeof asset.browser_download_url !== "string") return false;
    return feedUrl ? /^https?:\/\//.test(asset.browser_download_url) : asset.browser_download_url.startsWith(DOWNLOAD_PREFIX);
  }

  /** Downloads url to file while hashing it; resolves with the SHA-256 in hex. */
  async function downloadTo(url, file, size) {
    const res = await fetch(url, { headers: { "User-Agent": `WinCleaner/${version}` }, redirect: "follow", signal: AbortSignal.timeout(30 * 60 * 1000) });
    if (!res.ok || !res.body) throw new Error(`The download failed (${res.status} ${res.statusText}).`);
    const hash = crypto.createHash("sha256");
    const out = fs.createWriteStream(`${file}.part`);
    let got = 0;
    try {
      for await (const chunk of res.body) {
        hash.update(chunk);
        got += chunk.length;
        if (size) s.progress = Math.min(1, got / size);
        if (!out.write(chunk)) await new Promise((r) => out.once("drain", r));
      }
      await new Promise((resolve, reject) => out.end((err) => (err ? reject(err) : resolve())));
    } catch (e) {
      out.destroy();
      fs.rmSync(`${file}.part`, { force: true });
      throw e;
    }
    if (size && got !== size) {
      fs.rmSync(`${file}.part`, { force: true });
      throw new Error("The download was incomplete.");
    }
    fs.renameSync(`${file}.part`, file);
    return hash.digest("hex");
  }

  /** Removes downloads of other versions and leftovers of an earlier update. */
  function tidy(keep) {
    let names = [];
    try {
      names = fs.readdirSync(updateDir);
    } catch {
      return;
    }
    for (const name of names) {
      if (name === keep) continue;
      try {
        fs.rmSync(path.join(updateDir, name), { recursive: true, force: true });
      } catch {
        // The updater of the last update may still be closing; it goes next time.
      }
    }
  }

  async function run() {
    s.status = "checking";
    s.message = "";
    const rel = await getJson(feed);
    s.checkedAt = Date.now();
    if (!rel || !isNewer(rel.tag_name, version)) {
      s.status = "current";
      s.latest = rel ? String(rel.tag_name).replace(/^v/, "") : version;
      tidy("");
      return;
    }
    const latest = String(rel.tag_name).replace(/^v/, "");
    s.latest = latest;
    s.releaseUrl = typeof rel.html_url === "string" && rel.html_url.startsWith("https://") ? rel.html_url : "";
    if (kind === "source") {
      s.status = "available";
      return;
    }

    const assets = Array.isArray(rel.assets) ? rel.assets : [];
    const name = assetName(kind, latest);
    const asset = assets.find((a) => a && a.name === name);
    const sums = assets.find((a) => a && a.name === SUMS_NAME);
    if (!trustedAsset(asset) || !trustedAsset(sums)) {
      setError(`Version ${latest} has no ${!asset ? name : SUMS_NAME} to download.`);
      return;
    }

    const sumsText = await (await fetch(sums.browser_download_url, { headers: { "User-Agent": `WinCleaner/${version}` }, redirect: "follow", signal: AbortSignal.timeout(20000) })).text();
    const line = sumsText.split(/\r?\n/).map((l) => l.trim().split(/\s+\*?/)).find((p) => p[1] === name);
    const expected = line && /^[0-9a-f]{64}$/i.test(line[0]) ? line[0].toLowerCase() : "";
    if (!expected) {
      setError(`${SUMS_NAME} of version ${latest} has no checksum for ${name}.`);
      return;
    }

    fs.mkdirSync(updateDir, { recursive: true });
    tidy(name);
    const file = path.join(updateDir, name);
    if (fs.existsSync(file) && (await sha256File(file)) === expected) {
      ready = { file, version: latest };
      s.status = "ready";
      return;
    }
    s.status = "downloading";
    s.progress = 0;
    const got = await downloadTo(asset.browser_download_url, file, Number(asset.size) || 0);
    if (got !== expected) {
      fs.rmSync(file, { force: true });
      setError(`The download of version ${latest} did not match its checksum and was deleted.`);
      return;
    }
    ready = { file, version: latest };
    s.status = "ready";
    log(`update: version ${latest} is ready to install`);
  }

  /** Checks for a new version and downloads it. Calls made while one runs share it. */
  function check() {
    if (s.status === "off" || s.status === "installing") return Promise.resolve(state());
    if (!checking) {
      checking = run()
        .catch((e) => setError(e && e.name === "TimeoutError" ? "GitHub did not answer in time." : `The update check failed. ${e.message}`))
        .finally(() => {
          checking = null;
        });
    }
    return checking.then(state);
  }

  /**
   * Starts installing the downloaded version; WinCleaner must exit right after.
   * waitPids are the processes the portable updater waits for (this server and its window).
   */
  function install({ relaunch = false, waitPids = [] } = {}) {
    if (!ready || s.status !== "ready") return false;
    if (kind === "installer") {
      const args = ["/VERYSILENT", "/SUPPRESSMSGBOXES", "/NORESTART", "/CLOSEAPPLICATIONS"];
      if (relaunch) args.push("/RELAUNCH");
      spawn(ready.file, args, { detached: true, stdio: "ignore" }).unref();
    } else if (kind === "portable") {
      // WinCleaner.exe cannot be replaced while it runs, so a copy of it does the work.
      const updaterExe = path.join(updateDir, "WinCleaner-updater.exe");
      fs.copyFileSync(process.execPath, updaterExe);
      const args = [`--apply-update=${ready.file}`, `--app-dir=${baseDir}`, `--logs-dir=${logsDir}`];
      for (const pid of waitPids) if (pid) args.push(`--wait-pid=${pid}`);
      if (relaunch) args.push("--relaunch");
      spawn(updaterExe, args, { detached: true, stdio: "ignore" }).unref();
    } else {
      return false;
    }
    s.status = "installing";
    log(`update: installing version ${ready.version}`);
    return true;
  }

  function state() {
    return { ...s, progress: Math.round(s.progress * 100) / 100 };
  }

  return { check, install, state, isReady: () => s.status === "ready" };
}

// ---------------------------------------------------------------- portable updater

function argValues(args, name) {
  const prefix = `--${name}=`;
  return args.filter((a) => a.startsWith(prefix)).map((a) => a.slice(prefix.length));
}

async function copyWithRetry(from, to) {
  for (let attempt = 0; ; attempt++) {
    try {
      fs.cpSync(from, to, { recursive: true, force: true });
      return;
    } catch (e) {
      if (attempt >= 20 || !["EBUSY", "EPERM", "EACCES"].includes(e.code)) throw e;
      await sleep(500);
    }
  }
}

/**
 * Run by WinCleaner-updater.exe (a copy of WinCleaner.exe) with --apply-update: waits for
 * WinCleaner to close, replaces the files of the portable copy with those in the ZIP and opens
 * WinCleaner again if asked. Settings, history, logs and cache are not in the ZIP and stay.
 */
async function applyPortableUpdate(args) {
  const zip = argValues(args, "apply-update")[0];
  const appDir = argValues(args, "app-dir")[0];
  const logsDir = argValues(args, "logs-dir")[0] || path.join(appDir, "logs");
  const waitPids = argValues(args, "wait-pid").map(Number).filter(Boolean);
  const relaunch = args.includes("--relaunch");
  const logFile = path.join(logsDir, "update.log");
  const note = (text) => {
    try {
      fs.mkdirSync(logsDir, { recursive: true });
      fs.appendFileSync(logFile, `${new Date().toISOString()}  ${text}\n`);
    } catch {
      // The log is best effort.
    }
  };

  try {
    if (!zip || !appDir || !fs.existsSync(path.join(appDir, "WinCleaner.exe"))) throw new Error("Nothing to update.");
    note(`Updating ${appDir} from ${path.basename(zip)}`);
    const until = Date.now() + 60000;
    while (waitPids.some(pidAlive) && Date.now() < until) await sleep(300);

    const extract = path.join(path.dirname(zip), "extract");
    fs.rmSync(extract, { recursive: true, force: true });
    fs.mkdirSync(extract, { recursive: true });
    await new Promise((resolve, reject) =>
      execFile(TAR, ["-x", "-f", zip, "-C", extract], { windowsHide: true }, (err) => (err ? reject(new Error(`The ZIP could not be extracted. ${err.message}`)) : resolve()))
    );
    const src = path.join(extract, "WinCleaner");
    if (!fs.existsSync(path.join(src, "WinCleaner.exe"))) throw new Error("The ZIP does not contain WinCleaner.exe.");
    await copyWithRetry(src, appDir);
    fs.rmSync(extract, { recursive: true, force: true });
    fs.rmSync(zip, { force: true });
    note("Update installed");
  } catch (e) {
    note(`Update failed: ${e.message}`);
  }
  if (relaunch && appDir && fs.existsSync(path.join(appDir, "WinCleaner.exe"))) {
    spawn(path.join(appDir, "WinCleaner.exe"), [], { detached: true, stdio: "ignore", cwd: appDir }).unref();
  }
}

module.exports = { createUpdater, applyPortableUpdate, isNewer, parseVersion };
