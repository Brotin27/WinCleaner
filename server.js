// WinCleaner local server. Serves the UI to an Edge app window and runs the PowerShell
// cleanup engine. Admin mode starts an elevated copy of this server (--worker) and forwards
// the API to it, so the window, its origin and its state stay the same.
const http = require("http");
const fs = require("fs");
const os = require("os");
const path = require("path");
const crypto = require("crypto");
const { execFile, spawn } = require("child_process");

// ---------------------------------------------------------------- arguments

const ARGS = process.argv.slice(2);
function argValue(name) {
  const prefix = `--${name}=`;
  const hit = ARGS.find((a) => a.startsWith(prefix));
  return hit ? hit.slice(prefix.length) : "";
}
const hasFlag = (name) => ARGS.includes(`--${name}`);

const BASE_DIR = __dirname;
// WinCleaner.exe, the packaged build, carries this script inside itself (a Node.js single
// executable application). Started as `node server.js`, another copy needs the script path.
const IS_PACKAGED = (() => {
  try {
    return require("node:sea").isSea();
  } catch {
    return false;
  }
})();
const SELF_ARGS = IS_PACKAGED ? [] : [__filename];
// --data-dir / --test-root (or WINCLEANER_DATA_DIR / WINCLEANER_TEST_ROOT) run the app against
// test fixtures without touching the real config, history or cleanup locations.
const DATA_ARG = argValue("data-dir") || process.env.WINCLEANER_DATA_DIR || "";
const TEST_ARG = argValue("test-root") || process.env.WINCLEANER_TEST_ROOT || "";
const TEST_ROOT = TEST_ARG ? path.resolve(TEST_ARG) : "";
// Test runs never fall back to the real config, history and logs.
const DATA_DIR = DATA_ARG ? path.resolve(DATA_ARG) : TEST_ROOT ? path.join(TEST_ROOT, "data") : BASE_DIR;
const WORKER = hasFlag("worker");
const HANDOFF_PATH = WORKER ? argValue("handoff") : "";
const PARENT_PID = parseInt(argValue("parent-pid"), 10) || 0;
const PARENT_PORT = parseInt(argValue("parent-port"), 10) || 0;
const NO_LAUNCH = WORKER || hasFlag("no-launch");
const PORT_ARG = parseInt(argValue("port"), 10) || 0;
const OPEN_RUN_ARG = argValue("open-run");

const UI_DIR = path.join(BASE_DIR, "ui");
const SOUNDS_DIR = path.join(BASE_DIR, "sounds");
const CONFIG_PATH = path.join(DATA_DIR, "config.json");
const HISTORY_PATH = path.join(DATA_DIR, "history.json");
const LOGS_DIR = path.join(DATA_DIR, "logs");
const INSTANCE_PATH = path.join(DATA_DIR, ".wincleaner-instance.json");
const OPEN_REQUEST_PATH = path.join(LOGS_DIR, "open-run.request");
const ENGINE_PATH = path.join(BASE_DIR, "scripts", "clean-engine.ps1");
const SCHEDULE_PATH = path.join(BASE_DIR, "scripts", "register-schedule.ps1");
const TOAST_PATH = path.join(BASE_DIR, "scripts", "toast.ps1");
const CACHE_DIR = path.join(DATA_DIR, "cache");
const ICONS_DIR = path.join(CACHE_DIR, "icons");
const APPS_CACHE_PATH = path.join(CACHE_DIR, "apps.json");

// Every API call must carry this token. It only reaches the page through index.html, which a
// web page on another origin cannot read, so other sites cannot drive the cleaner.
const TOKEN = crypto.randomBytes(24).toString("hex");
const ACCOUNT = `${process.env.USERDOMAIN || os.hostname()}\\${os.userInfo().username}`;

const RUN_ID_RE = /^[A-Za-z0-9_-]{1,64}$/;
const TIME_RE = /^([01]\d|2[0-3]):[0-5]\d$/;
const PROFILE_KEY_RE = /^(edge|chrome|firefox):[^\\/:*?"<>|]{1,120}$/;
// Installed apps ids and icon file names are made by the engine from short hashes.
const APP_ID_RE = /^[ds][0-9a-f]{12}$/;
const ICON_NAME_RE = /^[ds][0-9a-f]{12}-[0-9a-f]{8}\.png$/;
const APP_CATEGORIES = ["cache", "logs", "crash", "temp"];
const TARGET_KEYS = ["userTemp", "windowsTemp", "prefetch", "recycleBin", "browserCache", "windowsUpdate"];
const SCHEDULE_TYPES = ["logon_and_daily", "logon", "daily", "hourly_4"];
const SOUND_STYLES = ["glass", "marimba", "bubble"];
const SOUND_EVENTS = ["scan", "clean", "done", "error"];
const BROWSER_ITEMS = ["cache", "codeCache"];
const MIME = {
  ".html": "text/html; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".json": "application/json; charset=utf-8",
  ".wav": "audio/wav",
  ".ico": "image/x-icon",
};

const DEFAULT_CONFIG = {
  scheduleEnabled: true,
  scheduleType: "logon_and_daily",
  dailyTime: "12:00",
  toastEnabled: true,
  targets: { userTemp: true, windowsTemp: true, prefetch: true, recycleBin: false, browserCache: false, windowsUpdate: false },
  recycleBinAsk: true,
  browserProfiles: {},
  browserItems: { cache: true, codeCache: true },
  sounds: { enabled: true, volume: 0.6, style: "glass", events: { scan: true, clean: true, done: true, error: true } },
  // Apps added in Installed apps: { "<id>": { name, enabled, categories: { cache, logs, crash, temp } } }
  apps: {},
};

const EDGE_PATHS = [
  path.join(process.env["ProgramFiles(x86)"] || "C:\\Program Files (x86)", "Microsoft", "Edge", "Application", "msedge.exe"),
  path.join(process.env["ProgramFiles"] || "C:\\Program Files", "Microsoft", "Edge", "Application", "msedge.exe"),
  path.join(process.env["LOCALAPPDATA"] || "", "Microsoft", "Edge", "Application", "msedge.exe"),
];

let PORT = 0;

// ---------------------------------------------------------------- helpers

function runPowerShell(args, { timeout = 0 } = {}) {
  return new Promise((resolve, reject) => {
    execFile(
      "powershell.exe",
      ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", ...args],
      { windowsHide: true, maxBuffer: 32 * 1024 * 1024, timeout },
      (err, stdout, stderr) => {
        if (err && !stdout) {
          reject(new Error(String(stderr || err.message).trim() || "PowerShell failed"));
          return;
        }
        resolve(String(stdout).trim());
      }
    );
  });
}

/** Runs a script through -EncodedCommand, so no path or value needs command-line quoting. */
function runPowerShellScript(script, opts) {
  return runPowerShell(["-EncodedCommand", Buffer.from(script, "utf16le").toString("base64")], opts);
}

const psQuote = (s) => `'${String(s).replace(/'/g, "''")}'`;
// Quotes one Windows command-line argument (paths cannot contain double quotes).
const winArg = (s) => `"${String(s).replace(/(\\+)$/, "$1$1")}"`;
const firstLine = (s) => String(s || "").split(/\r?\n/).find((l) => l.trim()) || "";

function engineArgs(extra) {
  const args = ["-File", ENGINE_PATH, ...extra, "-DataDir", DATA_DIR];
  if (TEST_ROOT) args.push("-TestRoot", TEST_ROOT);
  return args;
}

function readJsonSafe(filePath, fallback) {
  try {
    return JSON.parse(fs.readFileSync(filePath, "utf8").replace(/^\uFEFF/, ""));
  } catch {
    return fallback;
  }
}

function parseJson(text) {
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

function isPlainObject(v) {
  return v !== null && typeof v === "object" && !Array.isArray(v);
}

function sleepSync(ms) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

/** Writes through a temp file and a rename, retrying while another process has the file open. */
function writeFileAtomic(file, text) {
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, text, "utf8");
  for (let attempt = 0; ; attempt++) {
    try {
      fs.renameSync(tmp, file);
      return;
    } catch (e) {
      if (attempt >= 6 || !["EPERM", "EBUSY", "EACCES"].includes(e.code)) {
        try {
          fs.unlinkSync(tmp);
        } catch {
          /* nothing to clean up */
        }
        throw e;
      }
      sleepSync(40 * (attempt + 1));
    }
  }
}

function userError(message, status = 400) {
  const e = new Error(message);
  e.status = status;
  return e;
}

function sendJson(res, status, obj) {
  res.writeHead(status, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" });
  res.end(JSON.stringify(obj));
}

function readBody(req, limit = 1024 * 1024) {
  return new Promise((resolve) => {
    const parts = [];
    let size = 0;
    let done = false;
    const finish = (value) => {
      if (done) return;
      done = true;
      resolve(isPlainObject(value) ? value : {});
    };
    req.on("data", (chunk) => {
      size += chunk.length;
      if (size > limit) {
        finish({});
        req.destroy();
        return;
      }
      parts.push(chunk);
    });
    req.on("end", () => {
      const text = Buffer.concat(parts).toString("utf8").replace(/^\uFEFF/, "");
      finish(text.trim() ? parseJson(text) : {});
    });
    req.on("error", () => finish({}));
    req.on("close", () => finish({}));
  });
}

function isInside(child, parent) {
  const c = path.resolve(child).toLowerCase();
  const p = path.resolve(parent).toLowerCase();
  return c === p || c.startsWith(p.endsWith(path.sep) ? p : p + path.sep);
}

function openInExplorer(target, select) {
  const arg = select ? `/select,"${target}"` : `"${target}"`;
  spawn("explorer.exe", [arg], { detached: true, stdio: "ignore", windowsVerbatimArguments: true }).unref();
}

function pidAlive(pid) {
  if (!pid) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    // EPERM: the process exists but runs with higher rights (the Admin mode worker).
    return e.code === "EPERM";
  }
}

/** Small JSON client for talking to another WinCleaner server on this machine. */
function requestJson(port, token, method, pathname, body, timeout = 5000) {
  return new Promise((resolve, reject) => {
    const data = body === undefined ? null : Buffer.from(JSON.stringify(body));
    const headers = { host: `127.0.0.1:${port}` };
    if (token) headers["x-wincleaner-token"] = token;
    if (data) {
      headers["content-type"] = "application/json";
      headers["content-length"] = data.length;
    }
    const req = http.request({ host: "127.0.0.1", port, method, path: pathname, headers, timeout }, (res) => {
      const parts = [];
      res.on("data", (c) => parts.push(c));
      res.on("end", () => resolve(parseJson(Buffer.concat(parts).toString("utf8"))));
      res.on("error", reject);
    });
    req.on("timeout", () => req.destroy(new Error("timeout")));
    req.on("error", reject);
    if (data) req.write(data);
    req.end();
  });
}

// ---------------------------------------------------------------- config

function mergeConfig(base, patch) {
  const out = { ...base };
  for (const [key, value] of Object.entries(patch || {})) {
    if (key === "__proto__" || key === "constructor" || key === "prototype") continue;
    out[key] = isPlainObject(value) && isPlainObject(base[key]) ? mergeConfig(base[key], value) : value;
  }
  return out;
}

/** Returns a config with every known setting present and of the right type. */
function cleanConfig(raw) {
  const src = isPlainObject(raw) ? raw : {};
  const cfg = JSON.parse(JSON.stringify(DEFAULT_CONFIG));
  const bool = (v, d) => (typeof v === "boolean" ? v : d);
  cfg.scheduleEnabled = bool(src.scheduleEnabled, cfg.scheduleEnabled);
  if (SCHEDULE_TYPES.includes(src.scheduleType)) cfg.scheduleType = src.scheduleType;
  if (typeof src.dailyTime === "string" && TIME_RE.test(src.dailyTime)) cfg.dailyTime = src.dailyTime;
  cfg.toastEnabled = bool(src.toastEnabled, cfg.toastEnabled);
  cfg.recycleBinAsk = bool(src.recycleBinAsk, cfg.recycleBinAsk);
  if (isPlainObject(src.targets)) {
    for (const k of TARGET_KEYS) cfg.targets[k] = bool(src.targets[k], cfg.targets[k]);
  }
  if (isPlainObject(src.browserProfiles)) {
    for (const [k, v] of Object.entries(src.browserProfiles)) {
      if (typeof v === "boolean" && PROFILE_KEY_RE.test(k)) cfg.browserProfiles[k] = v;
    }
  }
  if (isPlainObject(src.browserItems)) {
    for (const k of BROWSER_ITEMS) cfg.browserItems[k] = bool(src.browserItems[k], cfg.browserItems[k]);
  }
  const s = isPlainObject(src.sounds) ? src.sounds : {};
  const legacyOff = src.sounds === undefined && src.soundEnabled === false;
  cfg.sounds.enabled = bool(s.enabled, legacyOff ? false : cfg.sounds.enabled);
  if (typeof s.volume === "number" && s.volume >= 0 && s.volume <= 1) cfg.sounds.volume = s.volume;
  if (SOUND_STYLES.includes(s.style)) cfg.sounds.style = s.style;
  if (isPlainObject(s.events)) {
    for (const k of SOUND_EVENTS) cfg.sounds.events[k] = bool(s.events[k], cfg.sounds.events[k]);
  }
  // An app saved as null was removed from cleanup.
  if (isPlainObject(src.apps)) {
    for (const [id, v] of Object.entries(src.apps)) {
      if (!APP_ID_RE.test(id) || !isPlainObject(v)) continue;
      const c = isPlainObject(v.categories) ? v.categories : {};
      const categories = {};
      for (const k of APP_CATEGORIES) categories[k] = c[k] === true;
      cfg.apps[id] = { name: typeof v.name === "string" ? v.name.slice(0, 200) : "", enabled: v.enabled !== false, categories };
    }
  }
  return cfg;
}

const boolMap = (v, keyOk) => isPlainObject(v) && Object.entries(v).every(([k, on]) => keyOk(k) && typeof on === "boolean");

/** One app saved in Installed apps: its name, whether Cleanup includes it, and its categories. */
function validAppEntry(e) {
  return (
    isPlainObject(e) &&
    Object.entries(e).every(([k, x]) => {
      if (k === "name") return typeof x === "string" && x.length <= 200;
      if (k === "enabled") return typeof x === "boolean";
      if (k === "categories") return boolMap(x, (c) => APP_CATEGORIES.includes(c));
      return false;
    })
  );
}

/** Rejects settings the UI never sends, instead of saving values the engine would misread. */
function validatePatch(patch) {
  if (!isPlainObject(patch)) return "Settings must be an object.";
  for (const [key, v] of Object.entries(patch)) {
    let ok;
    switch (key) {
      case "scheduleEnabled":
      case "toastEnabled":
      case "recycleBinAsk":
        ok = typeof v === "boolean";
        break;
      case "scheduleType":
        ok = SCHEDULE_TYPES.includes(v);
        break;
      case "dailyTime":
        ok = typeof v === "string" && TIME_RE.test(v);
        break;
      case "targets":
        ok = boolMap(v, (k) => TARGET_KEYS.includes(k));
        break;
      case "browserProfiles":
        ok = boolMap(v, (k) => PROFILE_KEY_RE.test(k));
        break;
      case "browserItems":
        ok = boolMap(v, (k) => BROWSER_ITEMS.includes(k));
        break;
      case "apps":
        ok = isPlainObject(v) && Object.entries(v).every(([id, e]) => APP_ID_RE.test(id) && (e === null || validAppEntry(e)));
        break;
      case "sounds":
        ok =
          isPlainObject(v) &&
          Object.entries(v).every(([k, sv]) => {
            if (k === "enabled") return typeof sv === "boolean";
            if (k === "volume") return typeof sv === "number" && sv >= 0 && sv <= 1;
            if (k === "style") return SOUND_STYLES.includes(sv);
            if (k === "events") return boolMap(sv, (e) => SOUND_EVENTS.includes(e));
            return false;
          });
        break;
      default:
        return `Unknown setting "${key}".`;
    }
    if (!ok) return `Invalid value for "${key}".`;
  }
  return null;
}

function readConfig() {
  return cleanConfig(readJsonSafe(CONFIG_PATH, {}));
}

function writeConfig(cfg) {
  writeFileAtomic(CONFIG_PATH, JSON.stringify(cfg, null, 2) + "\n");
}

// ---------------------------------------------------------------- history

function readHistory() {
  let list = readJsonSafe(HISTORY_PATH, null);
  if (!Array.isArray(list)) {
    // The engine may be replacing the file right now; read once more before giving up.
    sleepSync(60);
    list = readJsonSafe(HISTORY_PATH, []);
  }
  return Array.isArray(list) ? list.filter(isPlainObject) : [];
}

function logPathFor(entry) {
  const name = entry && typeof entry.logFile === "string" ? path.basename(entry.logFile) : null;
  return name ? path.join(LOGS_DIR, name) : null;
}

// Entries left "running" by a crashed or killed engine are shown as interrupted. A live engine
// writes to its log at least every few seconds, even while it is still listing files.
function decorateHistory(list) {
  return list.map((entry) => {
    const out = { ...entry };
    const logFile = logPathFor(entry);
    let mtime = 0;
    try {
      mtime = logFile ? fs.statSync(logFile).mtimeMs : 0;
    } catch {
      mtime = 0;
    }
    out.logAvailable = mtime > 0;
    const live = current && current.runId === entry.runId && !current.finished;
    if (entry.state === "running" && !live && Date.now() - mtime > 60000) out.state = "interrupted";
    return out;
  });
}

// ---------------------------------------------------------------- detection

let detectCache = null;
let detectAt = 0;
let detectPromise = null;
let detectGen = 0;
let lastDetect = null;

function detect(force) {
  if (!force && detectCache && Date.now() - detectAt < 60000) return Promise.resolve(detectCache);
  if (!detectPromise) {
    const gen = detectGen;
    const p = runPowerShell(engineArgs(["-Action", "detect"]), { timeout: 45000 })
      .then((raw) => {
        const data = JSON.parse(raw);
        if (gen === detectGen) {
          detectCache = data;
          detectAt = Date.now();
        }
        lastDetect = data;
        return data;
      })
      .finally(() => {
        if (detectPromise === p) detectPromise = null;
      });
    detectPromise = p;
  }
  return detectPromise;
}

function invalidateDetect() {
  detectGen++;
  detectCache = null;
  detectPromise = null;
}

function allowedRoots() {
  const roots = [LOGS_DIR];
  const add = (p) => {
    if (typeof p === "string" && p && path.isAbsolute(p)) roots.push(p);
  };
  for (const t of (lastDetect && lastDetect.targets) || []) {
    for (const p of t.paths || []) add(p);
    for (const b of t.browsers || []) if (b) add(b.root);
  }
  // Folders the last app check listed, install folders, and the folders of past app data resets.
  const c = loadAppsCache();
  for (const r of Object.values(c.results)) {
    if (!isPlainObject(r)) continue;
    for (const b of [...(isPlainObject(r.cats) ? Object.values(r.cats) : []), r.data]) {
      for (const f of isPlainObject(b) && Array.isArray(b.folders) ? b.folders : []) if (f) add(f.path);
    }
  }
  for (const a of c.inventory) add(a.location);
  for (const h of readHistory()) {
    for (const t of Array.isArray(h.targets) ? h.targets : []) {
      if (t && t.kind === "reset") for (const p of t.paths || []) add(p);
    }
  }
  return roots;
}

// ---------------------------------------------------------------- runs

// Engine output is kept as raw JSON lines plus their sequence numbers, which takes far less
// memory than parsed objects for runs with hundreds of thousands of files.
let current = null;

function makeRunId() {
  const d = new Date();
  const pad = (n) => String(n).padStart(2, "0");
  const stamp = `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}-${pad(d.getHours())}${pad(d.getMinutes())}${pad(d.getSeconds())}`;
  return `${stamp}-${crypto.randomBytes(3).toString("hex")}`;
}

function newStore() {
  return { seqs: [], raw: [] };
}

function sliceAfter(store, after, limit) {
  let lo = 0;
  let hi = store.seqs.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (store.seqs[mid] <= after) lo = mid + 1;
    else hi = mid;
  }
  const end = Math.min(store.seqs.length, lo + limit);
  return { raw: store.raw.slice(lo, end), more: end < store.seqs.length };
}

function sendLines(res, fields, slice) {
  const head = JSON.stringify({ ok: true, ...fields, more: slice.more });
  res.writeHead(200, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" });
  res.end(`${head.slice(0, -1)},"lines":[${slice.raw.join(",")}]}`);
}

function stopFilePath(runId) {
  return path.join(LOGS_DIR, `${runId}.stop`);
}

function writeStopFile(runId) {
  try {
    fs.mkdirSync(LOGS_DIR, { recursive: true });
    fs.writeFileSync(stopFilePath(runId), "");
  } catch {
    /* the kill fallback still ends the run */
  }
}

function removeStopFile(runId) {
  try {
    fs.unlinkSync(stopFilePath(runId));
  } catch {
    /* already gone */
  }
}

/** Splits a child's output into lines; target.buf keeps an incomplete last line. */
function lineReader(target, onLine) {
  return (chunk) => {
    target.buf += chunk;
    let start = 0;
    let idx;
    while ((idx = target.buf.indexOf("\n", start)) >= 0) {
      const line = target.buf.slice(start, idx).trim();
      start = idx + 1;
      if (line) onLine(line);
    }
    target.buf = target.buf.slice(start);
  };
}

function addEngineLine(run, line) {
  const obj = parseJson(line);
  if (!isPlainObject(obj) || typeof obj.seq !== "number" || obj.seq <= run.lastSeq) return;
  run.store.seqs.push(obj.seq);
  run.store.raw.push(line);
  run.lastSeq = obj.seq;
  if (obj.type === "start") {
    run.logFile = obj.logFile || null;
    // A stop requested while the engine was starting must still reach it.
    if (run.stopRequested) writeStopFile(run.runId);
  } else if (obj.type === "end") {
    run.state = obj.state || "failed";
  }
}

function finishRun(run, code) {
  if (run.finished) return;
  const rest = run.buf.trim();
  run.buf = "";
  if (rest) addEngineLine(run, rest);
  if (run.state === "running") {
    const errText = firstLine(run.stderr.trim().split(/\r?\n/).filter(Boolean).pop());
    addEngineLine(
      run,
      JSON.stringify({
        seq: run.lastSeq + 1,
        type: "end",
        state: run.stopRequested ? "stopped" : "failed",
        endedAt: Date.now(),
        error: run.stopRequested ? null : errText || `The cleanup engine exited with code ${code}.`,
        synthetic: true,
      })
    );
  }
  run.finished = true;
  clearTimeout(run.stopTimer);
  run.proc = null;
  removeStopFile(run.runId);
}

function startRun(action, opts) {
  const runId = makeRunId();
  const extra = ["-Action", action, "-Mode", "Manual", "-RunId", runId, "-Stream", "-NoNotify"];
  if (opts.confirmRecycleBin) extra.push("-ConfirmRecycleBin");
  // The one-time app data reset: one app, confirmed in the window.
  if (action === "reset") extra.push("-AppId", opts.appId, "-ConfirmReset");
  const proc = spawn("powershell.exe", ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", ...engineArgs(extra)], {
    windowsHide: true,
  });
  const run = {
    runId,
    action,
    appId: action === "reset" ? opts.appId : null,
    silent: !!opts.silent,
    proc,
    store: newStore(),
    lastSeq: 0,
    state: "running",
    startedAt: Date.now(),
    logFile: null,
    stderr: "",
    buf: "",
    finished: false,
    stopRequested: false,
    stopTimer: null,
  };
  proc.stdout.setEncoding("utf8");
  proc.stdout.on("data", lineReader(run, (line) => addEngineLine(run, line)));
  proc.stderr.setEncoding("utf8");
  proc.stderr.on("data", (chunk) => {
    run.stderr = (run.stderr + chunk).slice(-8000);
  });
  proc.on("error", (err) => {
    run.stderr += err.message;
    finishRun(run, -1);
  });
  proc.on("close", (code) => finishRun(run, code));
  current = run;
  return run;
}

function stopRun(run) {
  if (!run || run.finished || run.stopRequested) return;
  run.stopRequested = true;
  writeStopFile(run.runId);
  run.stopTimer = setTimeout(() => {
    if (run.proc && run.proc.pid) {
      spawn("taskkill", ["/PID", String(run.proc.pid), "/T", "/F"], { windowsHide: true, stdio: "ignore" });
    }
  }, 8000);
}

function runInfo(run) {
  if (!run) return null;
  return { runId: run.runId, action: run.action, appId: run.appId, state: run.state, silent: run.silent, lastSeq: run.lastSeq, finished: run.finished };
}

const savedLogs = new Map();

function readSavedLog(file) {
  const stat = fs.statSync(file);
  const cached = savedLogs.get(file);
  if (cached && cached.mtime === stat.mtimeMs && cached.size === stat.size) return cached.store;
  const text = fs.readFileSync(file, "utf8").replace(/^\uFEFF/, "");
  const store = newStore();
  let start = 0;
  while (start < text.length) {
    let nl = text.indexOf("\n", start);
    if (nl < 0) nl = text.length;
    const line = text.slice(start, nl).trim();
    start = nl + 1;
    const m = /^\{"seq":(\d+),/.exec(line);
    if (!m || line[line.length - 1] !== "}") continue;
    store.seqs.push(Number(m[1]));
    store.raw.push(line);
  }
  // The last line of an interrupted log may be cut off.
  if (store.raw.length && !parseJson(store.raw[store.raw.length - 1])) {
    store.raw.pop();
    store.seqs.pop();
  }
  savedLogs.set(file, { mtime: stat.mtimeMs, size: stat.size, store });
  if (savedLogs.size > 2) savedLogs.delete(savedLogs.keys().next().value);
  return store;
}

// ---------------------------------------------------------------- installed apps

// The engine's "apps" action lists installed apps and measures their folders; it only reads.
// Its results are kept in cache\apps.json, so the list shows at once while a new check runs.
let appsScan = null;
let appsCache = null;

function loadAppsCache() {
  // While this server is checking apps, its own copy is the newest.
  if (appsCache && appsScan && !appsScan.finished) return appsCache;
  let mtime = 0;
  try {
    mtime = fs.statSync(APPS_CACHE_PATH).mtimeMs;
  } catch {
    mtime = 0;
  }
  if (appsCache && appsCache.mtime === mtime) return appsCache;
  const data = mtime ? readJsonSafe(APPS_CACHE_PATH, null) : null;
  const ok = isPlainObject(data);
  appsCache = {
    inventory: ok && Array.isArray(data.inventory) ? data.inventory.filter((a) => isPlainObject(a) && APP_ID_RE.test(String(a.id))) : [],
    results: ok && isPlainObject(data.results) ? data.results : {},
    scannedAt: ok && typeof data.scannedAt === "number" ? data.scannedAt : 0,
    mtime,
  };
  return appsCache;
}

function saveAppsCache() {
  const c = appsCache;
  if (!c) return;
  try {
    fs.mkdirSync(CACHE_DIR, { recursive: true });
    writeFileAtomic(APPS_CACHE_PATH, JSON.stringify({ version: 1, scannedAt: c.scannedAt, inventory: c.inventory, results: c.results }));
    c.mtime = fs.statSync(APPS_CACHE_PATH).mtimeMs;
  } catch {
    /* the next check writes it again */
  }
}

function addAppsLine(scan, line) {
  const obj = parseJson(line);
  if (!isPlainObject(obj) || typeof obj.seq !== "number" || obj.seq <= scan.lastSeq) return;
  scan.store.seqs.push(obj.seq);
  scan.store.raw.push(line);
  scan.lastSeq = obj.seq;
  const c = appsCache;
  if (obj.type === "inventory" && Array.isArray(obj.apps)) {
    c.inventory = obj.apps.filter((a) => isPlainObject(a) && APP_ID_RE.test(String(a.id)));
    const ids = new Set(c.inventory.map((a) => a.id));
    for (const id of Object.keys(c.results)) if (!ids.has(id)) delete c.results[id];
    scan.total = scan.appIds.length ? scan.appIds.filter((id) => ids.has(id)).length : c.inventory.length;
  } else if (obj.type === "app" && APP_ID_RE.test(String(obj.id))) {
    const result = { ...obj };
    delete result.seq;
    c.results[obj.id] = result;
    scan.checked++;
  } else if (obj.type === "end") {
    scan.state = obj.state || "failed";
    scan.error = obj.error || null;
  }
}

function finishAppsScan(scan, code) {
  if (scan.finished) return;
  const rest = scan.buf.trim();
  scan.buf = "";
  if (rest) addAppsLine(scan, rest);
  if (scan.state === "running") {
    const errText = firstLine(scan.stderr.trim().split(/\r?\n/).filter(Boolean).pop());
    const state = scan.stopRequested ? "stopped" : "failed";
    const error = scan.stopRequested ? null : errText || `The app check exited with code ${code}.`;
    addAppsLine(scan, JSON.stringify({ seq: scan.lastSeq + 1, type: "end", state, endedAt: Date.now(), error, synthetic: true }));
  }
  scan.finished = true;
  clearTimeout(scan.stopTimer);
  scan.proc = null;
  removeStopFile(scan.scanId);
  if (!scan.appIds.length && scan.state === "completed") appsCache.scannedAt = Date.now();
  saveAppsCache();
}

/** Checks every installed app, or only appIds; firstAppId is measured first. */
function startAppsScan(appIds, firstAppId) {
  loadAppsCache();
  const scanId = `apps-${makeRunId()}`;
  const extra = ["-Action", "apps", "-RunId", scanId, "-Stream"];
  if (appIds.length) extra.push("-AppIds", appIds.join(","));
  if (firstAppId) extra.push("-FirstAppId", firstAppId);
  const proc = spawn("powershell.exe", ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", ...engineArgs(extra)], {
    windowsHide: true,
  });
  const scan = {
    scanId,
    proc,
    store: newStore(),
    lastSeq: 0,
    state: "running",
    finished: false,
    startedAt: Date.now(),
    appIds,
    total: appIds.length,
    checked: 0,
    error: null,
    buf: "",
    stderr: "",
    stopRequested: false,
    stopTimer: null,
  };
  proc.stdout.setEncoding("utf8");
  proc.stdout.on("data", lineReader(scan, (line) => addAppsLine(scan, line)));
  proc.stderr.setEncoding("utf8");
  proc.stderr.on("data", (chunk) => {
    scan.stderr = (scan.stderr + chunk).slice(-8000);
  });
  proc.on("error", (err) => {
    scan.stderr += err.message;
    finishAppsScan(scan, -1);
  });
  proc.on("close", (code) => finishAppsScan(scan, code));
  appsScan = scan;
  return scan;
}

function stopAppsScan(scan) {
  if (!scan || scan.finished || scan.stopRequested) return;
  scan.stopRequested = true;
  writeStopFile(scan.scanId);
  scan.stopTimer = setTimeout(() => {
    if (scan.proc && scan.proc.pid) {
      spawn("taskkill", ["/PID", String(scan.proc.pid), "/T", "/F"], { windowsHide: true, stdio: "ignore" });
    }
  }, 8000);
}

function killAppsScan() {
  if (appsScan && appsScan.proc) {
    try {
      appsScan.proc.kill();
    } catch {
      /* already gone */
    }
  }
}

function appsScanInfo(scan) {
  if (!scan) return null;
  return {
    scanId: scan.scanId,
    state: scan.state,
    finished: scan.finished,
    appIds: scan.appIds,
    total: scan.total,
    checked: scan.checked,
    startedAt: scan.startedAt,
    error: scan.error,
  };
}

// ---------------------------------------------------------------- static files

function sendStatic(res, root, rel) {
  let decoded;
  try {
    decoded = decodeURIComponent(rel);
  } catch {
    res.writeHead(400);
    res.end();
    return;
  }
  const file = path.join(root, path.normalize(decoded).replace(/^([/\\])+/, ""));
  const ext = path.extname(file).toLowerCase();
  let ok = false;
  try {
    ok = isInside(file, root) && !!MIME[ext] && fs.statSync(file).isFile();
  } catch {
    ok = false;
  }
  if (!ok) {
    res.writeHead(404);
    res.end("Not found");
    return;
  }
  const stream = fs.createReadStream(file);
  stream.on("error", () => {
    if (!res.headersSent) {
      res.writeHead(500);
      res.end();
    } else {
      res.destroy();
    }
  });
  stream.once("open", () => {
    res.writeHead(200, { "Content-Type": MIME[ext], "Cache-Control": "no-cache" });
    stream.pipe(res);
  });
}

function sendIndex(res) {
  try {
    let html = fs.readFileSync(path.join(UI_DIR, "index.html"), "utf8");
    const iconsPath = path.join(UI_DIR, "icons.svg");
    const icons = fs.existsSync(iconsPath) ? fs.readFileSync(iconsPath, "utf8") : "";
    html = html.replace("<!--TOKEN-->", `<meta name="wc-token" content="${TOKEN}" />`).replace("<!--ICONS-->", icons);
    res.writeHead(200, { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" });
    res.end(html);
  } catch (e) {
    res.writeHead(500);
    res.end("UI load error: " + e.message);
  }
}

// ---------------------------------------------------------------- Admin mode

// The window keeps talking to this server. With Admin mode on, it forwards the API to an
// elevated worker started after one UAC approval, so no window is closed or reopened.
let upstream = null;
let elevating = null;

function waitForJsonFile(file, ms) {
  return new Promise((resolve) => {
    const until = Date.now() + ms;
    const tick = () => {
      const data = readJsonSafe(file, null);
      if (isPlainObject(data) && data.port && data.token) {
        resolve(data);
        return;
      }
      if (Date.now() > until) {
        resolve(null);
        return;
      }
      setTimeout(tick, 150);
    };
    tick();
  });
}

async function startWorker() {
  fs.mkdirSync(LOGS_DIR, { recursive: true });
  const handoff = path.join(LOGS_DIR, `.handoff-${crypto.randomBytes(6).toString("hex")}.json`);
  const args = [
    ...SELF_ARGS,
    "--worker",
    `--handoff=${handoff}`,
    `--parent-pid=${process.pid}`,
    `--parent-port=${PORT}`,
    `--data-dir=${DATA_DIR}`,
  ];
  if (TEST_ROOT) args.push(`--test-root=${TEST_ROOT}`);

  if (TEST_ROOT && process.env.WINCLEANER_FAKE_ELEVATION === "1") {
    // Test fixtures only: start the worker without UAC to exercise the forwarding.
    spawn(process.execPath, args, { windowsHide: true, stdio: "ignore" });
  } else {
    const script =
      "$ErrorActionPreference = 'Stop'; " +
      `Start-Process -FilePath ${psQuote(process.execPath)} -Verb RunAs -WindowStyle Hidden ` +
      `-WorkingDirectory ${psQuote(BASE_DIR)} -ArgumentList ${psQuote(args.map(winArg).join(" "))}`;
    try {
      await runPowerShellScript(script, { timeout: 10 * 60 * 1000 });
    } catch (e) {
      if (/cancel/i.test(e.message)) throw userError("Administrator approval was cancelled.", 409);
      throw userError(`Admin mode could not start. ${firstLine(e.message)}`, 500);
    }
  }

  const info = await waitForJsonFile(handoff, 20000);
  try {
    fs.unlinkSync(handoff);
  } catch {
    /* the worker may not have written it */
  }
  if (!info) throw userError("Admin mode did not start in time. Try again.", 500);
  if (String(info.account || "").toLowerCase() !== ACCOUNT.toLowerCase()) {
    requestJson(info.port, info.token, "POST", "/api/worker/exit", {}).catch(() => {});
    throw userError(
      `Administrator approval came from the account ${info.account}. Admin mode needs your own account (${ACCOUNT}) to be an administrator.`,
      409
    );
  }
  const ping = await requestJson(info.port, info.token, "GET", "/api/ping", undefined, 4000).catch(() => null);
  if (!ping || !ping.ok) throw userError("Admin mode did not respond. Try again.", 500);
  upstream = { port: info.port, token: info.token, pid: info.pid };
  invalidateDetect();
  return upstream;
}

function elevate() {
  if (upstream) return Promise.resolve(upstream);
  if (!elevating) {
    elevating = startWorker().finally(() => {
      elevating = null;
    });
  }
  return elevating;
}

function dropUpstream(up) {
  if (upstream && upstream === up) upstream = null;
}

function proxyToWorker(req, res, url) {
  const up = upstream;
  const headers = { ...req.headers, host: `127.0.0.1:${up.port}`, "x-wincleaner-token": up.token };
  delete headers.origin;
  delete headers.referer;
  delete headers.cookie;
  const preq = http.request({ host: "127.0.0.1", port: up.port, method: req.method, path: url.pathname + url.search, headers }, (pres) => {
    res.writeHead(pres.statusCode || 502, pres.headers);
    pres.pipe(res);
  });
  preq.on("error", () => {
    dropUpstream(up);
    if (!res.headersSent) sendJson(res, 502, { ok: false, error: "Admin mode stopped. WinCleaner is back to standard rights." });
    else res.destroy();
  });
  req.pipe(preq);
}

// ---------------------------------------------------------------- lifetime

let lastBeat = 0;
let closeRequestedAt = 0;
let shutdownTimer = null;
let shuttingDown = false;
let edgePid = 0;
let workerTouched = false;
const pendingEvents = [];

function queueEvent(evt) {
  pendingEvents.push(evt);
  if (pendingEvents.length > 20) pendingEvents.shift();
}

function writeInstanceFile() {
  try {
    writeFileAtomic(INSTANCE_PATH, JSON.stringify({ pid: process.pid, port: PORT, token: TOKEN, edgePid }));
  } catch {
    /* single-instance hand-off is best effort */
  }
}

function removeInstanceFile() {
  const info = readJsonSafe(INSTANCE_PATH, null);
  if (isPlainObject(info) && info.pid === process.pid) {
    try {
      fs.unlinkSync(INSTANCE_PATH);
    } catch {
      /* already gone */
    }
  }
}

function shutdown() {
  if (shuttingDown) return;
  shuttingDown = true;
  removeInstanceFile();
  killAppsScan();
  if (upstream) requestJson(upstream.port, upstream.token, "POST", "/api/worker/exit", {}, 1500).catch(() => {});
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 800);
}

// Called when the window says it is closing or Edge exits. A page that is still open (a reload,
// or a window opened in an Edge that was already running) keeps beating and cancels this.
function scheduleShutdown(delay = 2500) {
  if (WORKER) return;
  if (shutdownTimer) clearTimeout(shutdownTimer);
  shutdownTimer = setTimeout(() => {
    shutdownTimer = null;
    if (lastBeat > closeRequestedAt) return;
    // Closing the window never interrupts a cleanup; exit once it has finished.
    if (current && !current.finished) {
      scheduleShutdown(3000);
      return;
    }
    shutdown();
  }, delay);
}

let workerExiting = false;
function workerExit() {
  if (workerExiting) return;
  if (current && !current.finished) {
    setTimeout(workerExit, 2000);
    return;
  }
  workerExiting = true;
  killAppsScan();
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 800);
}

function startWorkerWatch() {
  let misses = 0;
  setInterval(async () => {
    let alive = pidAlive(PARENT_PID);
    if (alive && PARENT_PORT) {
      const ping = await requestJson(PARENT_PORT, null, "GET", "/api/ping", undefined, 2000).catch(() => null);
      alive = !!(ping && ping.ok && ping.pid === PARENT_PID);
    }
    misses = alive ? 0 : misses + 1;
    if (misses >= 2) workerExit();
  }, 5000);
  setTimeout(() => {
    if (!workerTouched) workerExit();
  }, 120000);
}

// ---------------------------------------------------------------- request checks

function hostAllowed(req) {
  const h = String(req.headers.host || "").toLowerCase();
  return h === `127.0.0.1:${PORT}` || h === `localhost:${PORT}`;
}

function originAllowed(req) {
  const o = req.headers.origin;
  if (!o) return true;
  return o === `http://127.0.0.1:${PORT}` || o === `http://localhost:${PORT}`;
}

function tokenValid(req, url) {
  const given = Buffer.from(String(req.headers["x-wincleaner-token"] || url.searchParams.get("t") || ""));
  const expected = Buffer.from(TOKEN);
  return given.length === expected.length && crypto.timingSafeEqual(given, expected);
}

// ---------------------------------------------------------------- routes

async function handleApi(req, res, url) {
  const p = url.pathname;
  const method = req.method;

  // These stay on this server even in Admin mode.
  if (method === "POST" && p === "/api/heartbeat") {
    lastBeat = Date.now();
    if (shutdownTimer) {
      clearTimeout(shutdownTimer);
      shutdownTimer = null;
    }
    if (upstream && !pidAlive(upstream.pid)) upstream = null;
    sendJson(res, 200, { ok: true, worker: !!upstream, events: pendingEvents.splice(0) });
    return true;
  }

  if (method === "POST" && p === "/api/shutdown") {
    closeRequestedAt = Date.now();
    scheduleShutdown();
    sendJson(res, 200, { ok: true });
    return true;
  }

  if (method === "POST" && p === "/api/focus") {
    const body = await readBody(req);
    queueEvent({ type: "focus", openRun: RUN_ID_RE.test(String(body.openRun || "")) ? body.openRun : "" });
    sendJson(res, 200, { ok: true, edgePid });
    return true;
  }

  if (method === "POST" && p === "/api/admin/elevate") {
    if (WORKER || (lastDetect && lastDetect.isAdmin && !upstream)) {
      sendJson(res, 200, { ok: true, already: true });
      return true;
    }
    if (current && !current.finished) {
      sendJson(res, 409, { ok: false, error: "Wait for the current run to finish." });
      return true;
    }
    // From now on the worker answers; an app check here would go unseen.
    stopAppsScan(appsScan);
    try {
      await elevate();
      sendJson(res, 200, { ok: true });
    } catch (e) {
      sendJson(res, e.status || 500, { ok: false, error: e.message });
    }
    return true;
  }

  if (upstream && !WORKER) {
    proxyToWorker(req, res, url);
    return true;
  }

  if (method === "POST" && p === "/api/worker/exit" && WORKER) {
    sendJson(res, 200, { ok: true });
    setTimeout(workerExit, 100);
    return true;
  }

  if (method === "GET" && p === "/api/state") {
    const [taskRaw, detected] = await Promise.all([
      runPowerShell(["-File", SCHEDULE_PATH, "-StatusOnly"], { timeout: 30000 }).catch(() => null),
      detect(url.searchParams.get("refresh") === "1").catch(() => null),
    ]);
    sendJson(res, 200, {
      ok: true,
      config: readConfig(),
      history: decorateHistory(readHistory()),
      task: taskRaw ? parseJson(taskRaw) : null,
      detect: detected || lastDetect,
      detectError: detected || lastDetect ? null : "The cleanup locations could not be checked.",
      run: runInfo(current),
      logsDir: LOGS_DIR,
      testMode: !!TEST_ROOT,
    });
    return true;
  }

  if (method === "GET" && p === "/api/history") {
    sendJson(res, 200, { ok: true, history: decorateHistory(readHistory()), run: runInfo(current) });
    return true;
  }

  if (method === "POST" && p === "/api/run") {
    const body = await readBody(req);
    const action = body.action === "clean" || body.action === "reset" ? body.action : "scan";
    const resetOk = typeof body.appId === "string" && APP_ID_RE.test(body.appId) && body.confirmReset === true;
    if (action === "reset" && !resetOk) {
      sendJson(res, 400, { ok: false, error: "An app data reset needs one app and a confirmation." });
      return true;
    }
    if (current && !current.finished) {
      sendJson(res, 409, { ok: false, error: "A cleanup run is already in progress.", run: runInfo(current) });
      return true;
    }
    const run = startRun(action, {
      silent: action !== "reset" && body.silent === true,
      confirmRecycleBin: body.confirmRecycleBin === true,
      appId: action === "reset" ? body.appId : null,
    });
    sendJson(res, 200, { ok: true, run: runInfo(run) });
    return true;
  }

  if (method === "GET" && p === "/api/detect") {
    try {
      sendJson(res, 200, { ok: true, detect: await detect(url.searchParams.get("refresh") === "1") });
    } catch {
      sendJson(res, 500, { ok: false, error: "The cleanup locations could not be checked." });
    }
    return true;
  }

  if (method === "GET" && p === "/api/apps") {
    const c = loadAppsCache();
    sendJson(res, 200, { ok: true, inventory: c.inventory, results: c.results, scannedAt: c.scannedAt || null, scan: appsScanInfo(appsScan) });
    return true;
  }

  if (method === "GET" && p === "/api/apps/lines") {
    const scanId = url.searchParams.get("scanId") || "";
    const after = Math.max(0, parseInt(url.searchParams.get("after") || "0", 10) || 0);
    const limit = Math.min(2000, Math.max(1, parseInt(url.searchParams.get("limit") || "400", 10) || 400));
    if (!appsScan || appsScan.scanId !== scanId) {
      sendJson(res, 404, { ok: false, error: "That app check is not available any more." });
      return true;
    }
    sendLines(res, { live: !appsScan.finished, state: appsScan.state }, sliceAfter(appsScan.store, after, limit));
    return true;
  }

  if (method === "POST" && p === "/api/apps/scan") {
    const body = await readBody(req);
    if (appsScan && !appsScan.finished) {
      sendJson(res, 409, { ok: false, error: "Apps are being checked already.", scan: appsScanInfo(appsScan) });
      return true;
    }
    const asked = Array.isArray(body.appIds) ? body.appIds : [];
    const ids = [...new Set(asked.filter((id) => typeof id === "string" && APP_ID_RE.test(id)))].slice(0, 200);
    if (asked.length && !ids.length) {
      sendJson(res, 400, { ok: false, error: "Unknown app." });
      return true;
    }
    const first = typeof body.firstAppId === "string" && APP_ID_RE.test(body.firstAppId) ? body.firstAppId : "";
    sendJson(res, 200, { ok: true, scan: appsScanInfo(startAppsScan(ids, first)) });
    return true;
  }

  if (method === "POST" && p === "/api/apps/stop") {
    const body = await readBody(req);
    if (!appsScan || appsScan.scanId !== body.scanId) {
      sendJson(res, 404, { ok: false, error: "That app check is not active." });
      return true;
    }
    stopAppsScan(appsScan);
    sendJson(res, 200, { ok: true, scan: appsScanInfo(appsScan) });
    return true;
  }

  if (method === "POST" && p === "/api/run/stop") {
    const body = await readBody(req);
    if (!current || current.runId !== body.runId) {
      sendJson(res, 404, { ok: false, error: "That run is not active." });
      return true;
    }
    stopRun(current);
    sendJson(res, 200, { ok: true, run: runInfo(current) });
    return true;
  }

  if (method === "GET" && p === "/api/run/records") {
    const runId = url.searchParams.get("runId") || "";
    const after = Math.max(0, parseInt(url.searchParams.get("after") || "0", 10) || 0);
    const limit = Math.min(20000, Math.max(1, parseInt(url.searchParams.get("limit") || "5000", 10) || 5000));
    if (!RUN_ID_RE.test(runId)) {
      sendJson(res, 400, { ok: false, error: "Invalid run id." });
      return true;
    }
    if (current && current.runId === runId) {
      sendLines(res, { live: !current.finished, state: current.state }, sliceAfter(current.store, after, limit));
      return true;
    }
    const entry = readHistory().find((h) => h.runId === runId);
    const file = logPathFor(entry) || path.join(LOGS_DIR, `wincleaner-${runId}.log`);
    let store;
    try {
      store = readSavedLog(file);
    } catch {
      sendJson(res, 404, { ok: false, error: "Log file not found." });
      return true;
    }
    const state = entry ? decorateHistory([entry])[0].state : null;
    sendLines(res, { live: false, state }, sliceAfter(store, after, limit));
    return true;
  }

  if (method === "POST" && p === "/api/config") {
    const body = await readBody(req);
    const patch = body.config === undefined ? {} : body.config;
    const invalid = validatePatch(patch);
    if (invalid) {
      sendJson(res, 400, { ok: false, error: invalid });
      return true;
    }
    const updated = cleanConfig(mergeConfig(readConfig(), patch));
    try {
      writeConfig(updated);
    } catch (e) {
      sendJson(res, 500, { ok: false, error: `Settings could not be saved. ${e.message}` });
      return true;
    }
    invalidateDetect();
    if (!body.applySchedule) {
      sendJson(res, 200, { ok: true, config: updated });
      return true;
    }
    if (TEST_ROOT) {
      sendJson(res, 200, { ok: true, config: updated, schedule: { ok: false, message: "Test mode: the scheduled task was not changed." } });
      return true;
    }
    const userArgs = ["-UserId", ACCOUNT];
    let regResult = parseJson(await runPowerShell(["-File", SCHEDULE_PATH, ...userArgs], { timeout: 60000 }).catch((e) => JSON.stringify({ ok: false, message: firstLine(e.message) })));
    if (regResult && regResult.needsAdmin && body.elevate) {
      const inner = `-NoProfile -ExecutionPolicy Bypass -File ${winArg(SCHEDULE_PATH)} -UserId ${winArg(ACCOUNT)}`;
      const script =
        "$ErrorActionPreference = 'Stop'; " +
        `Start-Process -FilePath 'powershell.exe' -Verb RunAs -Wait -WindowStyle Hidden -ArgumentList ${psQuote(inner)}`;
      let cancelled = false;
      await runPowerShellScript(script, { timeout: 10 * 60 * 1000 }).catch((e) => {
        cancelled = /cancel/i.test(e.message);
      });
      const task = parseJson(await runPowerShell(["-File", SCHEDULE_PATH, "-StatusOnly"], { timeout: 30000 }).catch(() => "null"));
      const enabled = updated.scheduleEnabled;
      const ok = !!task && (enabled ? task.exists && task.runLevel === "Highest" : !task.exists);
      let message;
      if (cancelled) message = "Administrator approval was cancelled";
      else if (!enabled) message = ok ? "Auto-schedule disabled" : "The scheduled task could not be removed";
      else message = task && task.exists ? `Scheduled task registered (${task.runLevel})` : "The scheduled task could not be registered";
      regResult = { ok, message, task };
    }
    sendJson(res, 200, { ok: true, config: updated, schedule: regResult || { ok: false, message: "The schedule could not be applied" } });
    return true;
  }

  if (method === "POST" && p === "/api/test-toast") {
    const { sounds } = readConfig();
    const args = [
      "-NoProfile", "-WindowStyle", "Hidden", "-ExecutionPolicy", "Bypass", "-STA",
      "-File", TOAST_PATH,
      "-FreedBytes", "264857600", "-DeletedFiles", "318", "-InUse", "4",
      "-Targets", "User temp, Windows temp, Prefetch",
      "-Volume", String(sounds.volume), "-DataDir", DATA_DIR, "-Preview",
    ];
    const wav = path.join(SOUNDS_DIR, sounds.style, "done.wav");
    if (sounds.enabled && sounds.events.done && fs.existsSync(wav)) args.push("-SoundFile", wav);
    // Not detached: a detached powershell.exe gets no console and exits before showing anything.
    const toast = spawn("powershell.exe", args, { stdio: "ignore", windowsHide: true });
    toast.on("error", () => {});
    toast.unref();
    sendJson(res, 200, { ok: true });
    return true;
  }

  if (method === "POST" && p === "/api/open-path") {
    const body = await readBody(req);
    if (body.key === "recycleBin" && !body.path) {
      spawn("explorer.exe", ["shell:RecycleBinFolder"], { detached: true, stdio: "ignore" }).unref();
      sendJson(res, 200, { ok: true });
      return true;
    }
    const target = typeof body.path === "string" ? body.path : "";
    const root = target ? allowedRoots().find((r) => isInside(target, r)) : null;
    if (!root) {
      sendJson(res, 403, { ok: false, error: "That location is outside WinCleaner's cleanup targets." });
      return true;
    }
    // Walk up to the nearest folder that still exists, but never above the cleanup location.
    let existing = path.resolve(target);
    while (!fs.existsSync(existing)) {
      const parent = path.dirname(existing);
      if (parent === existing || !isInside(parent, root)) break;
      existing = parent;
    }
    if (!fs.existsSync(existing)) {
      sendJson(res, 404, { ok: false, error: "Location not found." });
      return true;
    }
    let isFile = false;
    try {
      isFile = fs.statSync(existing).isFile();
    } catch {
      isFile = false;
    }
    openInExplorer(existing, isFile || (body.select && existing === path.resolve(target)));
    sendJson(res, 200, { ok: true, opened: existing, exact: existing === path.resolve(target) });
    return true;
  }

  return false;
}

async function handle(req, res) {
  if (!hostAllowed(req)) {
    res.writeHead(403);
    res.end("Forbidden");
    return;
  }
  const url = new URL(req.url || "/", "http://127.0.0.1");
  const urlPath = url.pathname;

  if (urlPath.startsWith("/api/")) {
    // Liveness check between WinCleaner's own processes; it reveals nothing.
    if (req.method === "GET" && urlPath === "/api/ping") {
      sendJson(res, 200, { ok: true, pid: process.pid, worker: WORKER });
      return;
    }
    if (!originAllowed(req) || !tokenValid(req, url)) {
      sendJson(res, 403, { ok: false, error: "This request did not come from the WinCleaner window." });
      return;
    }
    if (req.method === "POST" && urlPath !== "/api/shutdown" && !/^application\/json\b/i.test(req.headers["content-type"] || "")) {
      sendJson(res, 415, { ok: false, error: "Expected a JSON request." });
      return;
    }
    workerTouched = true;
    if (!(await handleApi(req, res, url))) sendJson(res, 404, { ok: false, error: "Not found." });
    return;
  }

  if (req.method === "GET") {
    if (urlPath === "/") return sendIndex(res);
    const m = urlPath.match(/^\/(css|js|vendor|assets)\/(.+)$/);
    if (m) return sendStatic(res, path.join(UI_DIR, m[1]), m[2]);
    if (urlPath.startsWith("/sounds/")) return sendStatic(res, SOUNDS_DIR, urlPath.slice("/sounds/".length));
    // App icons the engine saved from installed apps.
    if (urlPath.startsWith("/icons/") && ICON_NAME_RE.test(urlPath.slice("/icons/".length))) {
      return sendStatic(res, ICONS_DIR, urlPath.slice("/icons/".length));
    }
  }
  res.writeHead(404);
  res.end("Not found");
}

const server = http.createServer((req, res) => {
  handle(req, res).catch((e) => {
    if (!res.headersSent) sendJson(res, 500, { ok: false, error: e.message });
    else res.destroy();
  });
});

// ---------------------------------------------------------------- start

// A run id handed over by the corner notification, which starts WinCleaner through Explorer so
// the window never inherits the scheduled task's administrator rights.
function takeOpenRequest() {
  try {
    const stat = fs.statSync(OPEN_REQUEST_PATH);
    const text = fs.readFileSync(OPEN_REQUEST_PATH, "utf8").trim();
    fs.unlinkSync(OPEN_REQUEST_PATH);
    if (Date.now() - stat.mtimeMs > 5 * 60 * 1000) return "";
    return RUN_ID_RE.test(text) ? text : "";
  } catch {
    return "";
  }
}

function activateWindow(pid) {
  if (!pid) return Promise.resolve();
  return runPowerShellScript(`[void](New-Object -ComObject WScript.Shell).AppActivate(${Number(pid)})`, { timeout: 5000 }).catch(() => {});
}

/** When WinCleaner is already open, shows that window instead of opening a second one. */
async function forwardToExisting(openRun) {
  const info = readJsonSafe(INSTANCE_PATH, null);
  if (!isPlainObject(info) || !info.port || !info.token || !pidAlive(info.pid)) return false;
  const reply = await requestJson(info.port, info.token, "POST", "/api/focus", { openRun }, 3000).catch(() => null);
  if (!reply || !reply.ok) return false;
  await activateWindow(reply.edgePid || info.edgePid);
  return true;
}

function launchWindow(url) {
  const edge = EDGE_PATHS.find((p) => p && fs.existsSync(p));
  if (!edge) {
    // Explorer opens the default browser; a detached cmd.exe would exit before starting it.
    spawn("explorer.exe", [url], { detached: true, stdio: "ignore" }).unref();
    return;
  }
  const child = spawn(
    edge,
    [
      `--app=${url}`,
      `--user-data-dir=${path.join(BASE_DIR, ".edge-profile")}`,
      "--window-size=1020,740",
      "--disable-extensions",
      "--autoplay-policy=no-user-gesture-required",
    ],
    { detached: false, stdio: "ignore" }
  );
  edgePid = child.pid || 0;
  writeInstanceFile();
  child.on("error", () => {
    closeRequestedAt = Date.now();
    scheduleShutdown();
  });
  child.on("exit", () => {
    closeRequestedAt = Date.now();
    scheduleShutdown();
  });
}

/** WinCleaner opened without its folders, for example from inside the ZIP: says so and quits. */
async function reportMissingFiles() {
  if ([path.join(UI_DIR, "index.html"), ENGINE_PATH].every((f) => fs.existsSync(f))) return false;
  const text =
    `WinCleaner cannot find its ui and scripts folders in:\n${BASE_DIR}\n\n` +
    "If you opened WinCleaner from inside the ZIP, extract the whole ZIP first and open WinCleaner.exe from the extracted folder.";
  await runPowerShellScript(
    `Add-Type -AssemblyName PresentationFramework; [void][System.Windows.MessageBox]::Show(${psQuote(text)}, 'WinCleaner', 'OK', 'Warning')`
  ).catch(() => {});
  return true;
}

async function main() {
  if (!WORKER && (await reportMissingFiles())) {
    process.exit(1);
    return;
  }
  const openRun = WORKER ? "" : takeOpenRequest() || (RUN_ID_RE.test(OPEN_RUN_ARG) ? OPEN_RUN_ARG : "");
  if (!NO_LAUNCH && (await forwardToExisting(openRun))) {
    process.exit(0);
    return;
  }
  server.on("error", (e) => {
    console.error(`WinCleaner could not start: ${e.message}`);
    process.exit(1);
  });
  server.listen(PORT_ARG, "127.0.0.1", () => {
    PORT = server.address().port;
    const url = `http://127.0.0.1:${PORT}/` + (openRun ? `#run=${openRun}` : "");
    console.log(`WINCLEANER_URL=${url}`);
    if (WORKER) {
      if (HANDOFF_PATH) {
        writeFileAtomic(HANDOFF_PATH, JSON.stringify({ port: PORT, token: TOKEN, pid: process.pid, account: ACCOUNT }));
      }
      startWorkerWatch();
      return;
    }
    if (NO_LAUNCH) {
      // Lets test tools call the API of a server they started themselves.
      console.log(`WINCLEANER_TOKEN=${TOKEN}`);
      return;
    }
    writeInstanceFile();
    launchWindow(url);
    // The window never arrived (Edge failed to start): do not linger in the background.
    setTimeout(() => {
      if (!lastBeat) shutdown();
    }, 120000);
  });
}

process.on("exit", removeInstanceFile);
main();
