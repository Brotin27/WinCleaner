// Update center state: the last winget check, the install queue and its history. One app
// installs at a time. While a queue runs, cache\app-updates.lock names this process and is
// rewritten every 15 seconds, so scheduled cleanups leave %TEMP%\WinGet alone and another
// WinCleaner knows updates are still running.
"use strict";

const fs = require("fs");
const path = require("path");
const crypto = require("crypto");
const { describeExit } = require("./winget.js");

const CACHE_NAME = "app-updates.json";
const LOCK_NAME = "app-updates.lock";
const HISTORY_NAME = "app-updates-history.json";
const HISTORY_MAX = 50;
const KEYS_MAX = 500;
// A check started when WinCleaner opens is skipped when the last one is this recent.
const AUTO_FRESH_MS = 30 * 60 * 1000;
// The queue rewrites its lock this often. A lock without a beat for LOCK_STALE_MS is left over
// from a crash, even if its process id is in use again.
const LOCK_BEAT_MS = 15 * 1000;
const LOCK_STALE_MS = 60 * 1000;
// Updating App Installer replaces winget itself, so it always goes last.
const LAST_KEYS = new Set(["winget:microsoft.appinstaller", "msstore:9nblggh4nns1"]);
const LIVE_STATES = ["preparing", "downloading", "installing"];

function isPlainObject(v) {
  return v !== null && typeof v === "object" && !Array.isArray(v);
}

function readJson(file, fallback) {
  try {
    return JSON.parse(fs.readFileSync(file, "utf8").replace(/^\uFEFF/, ""));
  } catch {
    return fallback;
  }
}

function writeJsonAtomic(file, value) {
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(value), "utf8");
  for (let attempt = 0; ; attempt++) {
    try {
      fs.renameSync(tmp, file);
      return;
    } catch (e) {
      if (attempt >= 6 || !["EPERM", "EBUSY", "EACCES"].includes(e.code)) {
        fs.rmSync(tmp, { force: true });
        throw e;
      }
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 40 * (attempt + 1));
    }
  }
}

function pidAlive(pid) {
  if (!pid) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    // EPERM: the process exists but runs elevated (the Admin mode worker).
    return e.code === "EPERM";
  }
}

function statusError(message, status) {
  const e = new Error(message);
  e.status = status;
  return e;
}

function makeId() {
  const d = new Date();
  const pad = (n) => String(n).padStart(2, "0");
  return `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}-${pad(d.getHours())}${pad(d.getMinutes())}${pad(d.getSeconds())}-${crypto.randomBytes(3).toString("hex")}`;
}

const str = (v, max) => (typeof v === "string" ? v.slice(0, max) : "");

function cleanPackage(p) {
  if (!isPlainObject(p) || typeof p.key !== "string" || typeof p.id !== "string" || !p.id) return null;
  return {
    key: str(p.key, 330),
    id: str(p.id, 256),
    name: str(p.name, 200) || p.id,
    source: str(p.source, 64),
    installed: str(p.installed, 128),
    available: str(p.available, 128),
    unknownVersion: !!p.unknownVersion,
    explicit: !!p.explicit,
    truncated: !!p.truncated,
  };
}

function cleanResult(d) {
  if (!isPlainObject(d) || d.version !== 1 || typeof d.checkedAt !== "number" || !Array.isArray(d.packages)) return null;
  return {
    version: 1,
    checkedAt: d.checkedAt,
    includeUnknown: !!d.includeUnknown,
    wingetVersion: str(d.wingetVersion, 40),
    packages: d.packages.map(cleanPackage).filter(Boolean),
    warnings: Array.isArray(d.warnings) ? d.warnings.filter((w) => typeof w === "string").slice(0, 5) : [],
  };
}

/** The fields of a queue item that the history keeps. */
function recordItem(it) {
  return {
    key: it.key,
    id: it.id,
    name: it.name,
    source: it.source,
    from: it.from,
    to: it.to,
    result: it.result,
    restart: it.restart,
    hex: it.hex,
    message: it.message,
    installerCode: it.installerCode,
    startedAt: it.startedAt,
    endedAt: it.endedAt,
  };
}

/**
 * winget: lib/winget.js instance. isAdmin(): WinCleaner runs elevated. settings(): the
 * appUpdates part of config.json, read when a check starts.
 */
function createAppUpdates({ winget, dataDir, cacheDir, isAdmin = () => false, settings = () => ({}), log = () => {} }) {
  const cachePath = path.join(cacheDir, CACHE_NAME);
  const lockPath = path.join(cacheDir, LOCK_NAME);
  const historyPath = path.join(dataDir, HISTORY_NAME);

  const wg = { state: "unknown", version: "" };
  const chk = { running: false, startedAt: 0, endedAt: 0, reason: "", error: null };
  let checkRun = null;
  let result = null;
  let resultMtime = -1;
  let session = null;
  let attempt = null;
  let closing = false;

  // ---------------------------------------------------------------- last result

  /** The last check: this process's own, or a newer one another WinCleaner process wrote. */
  function currentResult() {
    let mtime = 0;
    try {
      mtime = fs.statSync(cachePath).mtimeMs;
    } catch {
      mtime = 0;
    }
    if (mtime && mtime !== resultMtime) {
      resultMtime = mtime;
      const d = cleanResult(readJson(cachePath, null));
      if (d && (!result || d.checkedAt >= result.checkedAt)) result = d;
    }
    if (result && wg.state === "unknown" && result.wingetVersion) {
      wg.state = "ok";
      wg.version = result.wingetVersion;
    }
    return result;
  }

  function saveResult(data) {
    result = data;
    try {
      fs.mkdirSync(cacheDir, { recursive: true });
      writeJsonAtomic(cachePath, data);
      resultMtime = fs.statSync(cachePath).mtimeMs;
    } catch (e) {
      log(`app updates: the check result could not be saved. ${e.message}`);
    }
  }

  // ---------------------------------------------------------------- lock and history

  function writeLock(s) {
    try {
      fs.mkdirSync(cacheDir, { recursive: true });
      writeJsonAtomic(lockPath, { pid: process.pid, startedAt: s.startedAt, sessionId: s.sessionId, beatAt: Date.now() });
      s.lockError = false;
    } catch (e) {
      // Logged once, not on every beat.
      if (!s.lockError) log(`app updates: the lock could not be written. ${e.message}`);
      s.lockError = true;
    }
  }

  function removeLock() {
    try {
      const lock = readJson(lockPath, null);
      if (isPlainObject(lock) && lock.pid === process.pid) fs.rmSync(lockPath, { force: true });
    } catch (e) {
      // A lock left behind stops counting once its last beat is old.
      log(`app updates: the lock could not be removed. ${e.message}`);
    }
  }

  /** A queue another WinCleaner process is still running, for example Admin mode after its window closed. */
  function background() {
    const lock = readJson(lockPath, null);
    if (!isPlainObject(lock) || !lock.pid || lock.pid === process.pid) return null;
    const startedAt = Number(lock.startedAt) || 0;
    const beatAt = Number(lock.beatAt) || startedAt;
    if (Date.now() - beatAt > LOCK_STALE_MS || !pidAlive(lock.pid)) return null;
    return { pid: lock.pid, startedAt, sessionId: str(lock.sessionId, 80) };
  }

  function readHistoryFile() {
    const list = readJson(historyPath, []);
    return Array.isArray(list) ? list.filter((h) => isPlainObject(h) && typeof h.sessionId === "string" && Array.isArray(h.items)) : [];
  }

  function sessionRecord(s) {
    return {
      sessionId: s.sessionId,
      startedAt: s.startedAt,
      endedAt: s.endedAt,
      state: s.state === "finished" ? "finished" : "running",
      admin: s.admin,
      items: s.items.map(recordItem),
    };
  }

  function writeHistory(s) {
    try {
      const list = readHistoryFile().filter((h) => h.sessionId !== s.sessionId);
      list.unshift(sessionRecord(s));
      writeJsonAtomic(historyPath, list.slice(0, HISTORY_MAX));
    } catch (e) {
      log(`app updates: the history could not be saved. ${e.message}`);
    }
  }

  /** Saved sessions, newest first; one left "running" by a process that is gone was interrupted. */
  function history() {
    const bg = background();
    return readHistoryFile().map((h) => {
      if (session && session.sessionId === h.sessionId) return sessionRecord(session);
      if (h.state !== "running" || (bg && bg.sessionId === h.sessionId)) return h;
      return { ...h, state: "interrupted" };
    });
  }

  // ---------------------------------------------------------------- check

  function busy() {
    return !!session && session.state !== "finished";
  }

  function check({ includeUnknown, reason = "user" } = {}) {
    if (busy()) throw statusError("Wait for the app updates to finish.", 409);
    if (background()) throw statusError("Updates are finishing in the background.", 409);
    if (checkRun) return checkRun.promise;
    const unknown = typeof includeUnknown === "boolean" ? includeUnknown : !!(settings() || {}).includeUnknown;
    const last = currentResult();
    if (reason === "auto" && last && last.includeUnknown === unknown && Date.now() - last.checkedAt < AUTO_FRESH_MS) {
      return Promise.resolve(state());
    }
    const run = { stopped: false, handle: null, promise: null };
    chk.running = true;
    chk.startedAt = Date.now();
    chk.endedAt = 0;
    chk.reason = reason;
    chk.error = null;
    const work = async () => {
      const v = await winget.version();
      if (run.stopped) return;
      wg.state = v.state;
      wg.version = v.version;
      if (v.state !== "ok") return;
      run.handle = winget.listUpgrades({ includeUnknown: unknown });
      const r = await run.handle.done;
      if (run.stopped) return;
      saveResult({ version: 1, checkedAt: Date.now(), includeUnknown: unknown, wingetVersion: wg.version, packages: r.packages, warnings: r.warnings });
    };
    run.promise = work()
      .catch((e) => {
        if (!run.stopped) chk.error = { hex: e.hex || "", message: e.message || "The check failed." };
      })
      .then(() => {
        if (checkRun === run) {
          checkRun = null;
          chk.running = false;
          chk.endedAt = Date.now();
        }
        return state();
      });
    checkRun = run;
    return run.promise;
  }

  /** Ends a running check, for example before Admin mode takes over. */
  function stopCheck() {
    const run = checkRun;
    if (!run) return;
    run.stopped = true;
    if (run.handle) run.handle.kill();
    checkRun = null;
    chk.running = false;
    chk.endedAt = Date.now();
  }

  // ---------------------------------------------------------------- queue

  function cancelQueued(s) {
    for (const it of s.items) {
      if (it.state !== "queued") continue;
      it.state = "cancelled";
      it.result = "cancelled";
      it.endedAt = Date.now();
    }
  }

  function finishItem(it, d) {
    it.state = d.result;
    it.result = d.result;
    it.restart = !!d.restart;
    it.hex = d.hex || "";
    it.message = d.message || "";
    it.installerCode = d.installerCode ?? null;
    it.approval = false;
    it.stalled = false;
    it.endedAt = Date.now();
  }

  async function runItem(it) {
    it.state = "preparing";
    it.startedAt = it.phaseAt = Date.now();
    let handle;
    try {
      handle = winget.upgrade(
        { id: it.id, source: it.source, unknownVersion: it.unknownVersion, name: it.name },
        {
          admin: !!isAdmin(),
          onPhase: (phase) => {
            if (it.result || it.state === phase) return;
            it.state = phase;
            it.phaseAt = Date.now();
          },
          onProgress: (p) => {
            if (typeof p.bytes === "number") it.bytes = p.bytes;
            if (typeof p.total === "number") it.total = p.total;
            if (typeof p.percent === "number") it.percent = p.percent;
          },
          onApproval: (on) => {
            it.approval = !!on;
          },
          onStall: (on) => {
            it.stalled = !!on;
          },
        }
      );
    } catch (e) {
      finishItem(it, { result: "failed", message: `winget could not start. ${e.message}` });
      return;
    }
    attempt = { item: it, handle, endedByUser: false };
    const r = await handle.done;
    const ended = attempt && attempt.endedByUser;
    attempt = null;
    if (ended) finishItem(it, { result: "failed", hex: "", message: "Ended by you." });
    else if (r.missing) finishItem(it, { result: "failed", message: "winget is not installed." });
    else finishItem(it, describeExit(r.code, r.tail, it.name));
  }

  async function runQueue(s) {
    try {
      for (const it of s.items) {
        if (it.state !== "queued") continue;
        if (s.stopRequested) {
          cancelQueued(s);
          break;
        }
        await runItem(it);
        writeHistory(s);
      }
    } catch (e) {
      log(`app updates: the queue stopped. ${e.message}`);
      cancelQueued(s);
    }
    clearInterval(s.beat);
    s.state = "finished";
    s.endedAt = Date.now();
    removeLock();
    writeHistory(s);
    log(`app updates: session ${s.sessionId} finished`);
    // The list is read again, so the updated apps leave it.
    if (!closing) {
      try {
        check({ reason: "after-session" });
      } catch {
        /* another check or queue started meanwhile */
      }
    }
  }

  /** Installs these packages of the last check, one at a time. */
  function install(keys) {
    if (busy()) throw statusError("Wait for the app updates to finish.", 409);
    if (background()) throw statusError("Updates are finishing in the background.", 409);
    if (checkRun) throw statusError("Wait for the check to finish.", 409);
    const res = currentResult();
    const byKey = new Map((res ? res.packages : []).map((p) => [p.key, p]));
    const asked = Array.isArray(keys) ? keys.filter((k) => typeof k === "string") : [];
    const unique = [...new Set(asked)];
    if (unique.length > KEYS_MAX) throw statusError(`Pick ${KEYS_MAX} apps or fewer.`, 400);
    if (!unique.length || unique.some((k) => !byKey.has(k) || byKey.get(k).truncated)) {
      throw statusError("These updates are not in the last check. Check again and try once more.", 400);
    }
    const pkgs = unique.map((k) => byKey.get(k));
    const last = (p) => (LAST_KEYS.has(p.key.toLowerCase()) ? 1 : 0);
    pkgs.sort((a, b) => last(a) - last(b));
    const now = Date.now();
    session = {
      sessionId: makeId(),
      startedAt: now,
      endedAt: 0,
      state: "running",
      admin: !!isAdmin(),
      stopRequested: false,
      items: pkgs.map((p) => ({
        key: p.key,
        id: p.id,
        name: p.name,
        source: p.source,
        from: p.installed,
        to: p.available,
        unknownVersion: p.unknownVersion,
        state: "queued",
        phaseAt: 0,
        bytes: 0,
        total: 0,
        percent: null,
        approval: false,
        stalled: false,
        result: null,
        restart: false,
        hex: "",
        message: "",
        installerCode: null,
        startedAt: 0,
        endedAt: 0,
      })),
    };
    closing = false;
    const s = session;
    writeLock(s);
    s.beat = setInterval(() => writeLock(s), LOCK_BEAT_MS);
    if (s.beat.unref) s.beat.unref();
    writeHistory(s);
    log(`app updates: session ${s.sessionId} started with ${pkgs.length} app(s)`);
    runQueue(s).catch((e) => log(`app updates: the queue failed. ${e.message}`));
    return state();
  }

  /** Stops after the app being installed; force ends an installer that stopped making progress. */
  function stop(sessionId, { force = false } = {}) {
    if (!session || session.sessionId !== sessionId || session.state === "finished") throw statusError("That update session is not active.", 404);
    if (force) {
      if (!attempt || !attempt.item.stalled) throw statusError("The installer is still making progress.", 409);
      attempt.endedByUser = true;
      attempt.handle.kill();
      return state();
    }
    session.stopRequested = true;
    session.state = "stopping";
    cancelQueued(session);
    writeHistory(session);
    return state();
  }

  /** The window closed: the app being installed finishes, the rest are cancelled. */
  function closeSoon() {
    closing = true;
    if (session && session.state === "running") stop(session.sessionId);
  }

  function kill() {
    stopCheck();
  }

  // ---------------------------------------------------------------- snapshot

  function state() {
    const s = session;
    return {
      winget: { ...wg },
      check: { ...chk },
      result: currentResult(),
      session: s
        ? {
            sessionId: s.sessionId,
            startedAt: s.startedAt,
            endedAt: s.endedAt,
            state: s.state,
            admin: s.admin,
            items: s.items.map((it) => ({ ...it })),
          }
        : null,
      busy: busy(),
      background: busy() ? null : background(),
      admin: !!isAdmin(),
    };
  }

  // A result from an earlier run is shown at once.
  currentResult();

  return {
    state,
    check,
    install,
    stop,
    history,
    busy,
    background,
    checking: () => !!checkRun,
    stopCheck,
    closeSoon,
    kill,
    current: () => (session ? session.items.find((it) => LIVE_STATES.includes(it.state)) || null : null),
  };
}

module.exports = { createAppUpdates };
