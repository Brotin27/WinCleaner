// winget.exe for Update center. winget always runs hidden, so no console window opens. Its text
// output is read because `winget upgrade` has no JSON form; the table parser works by display
// width and only relies on the column order, so it reads every winget language.
// With testRoot set, files in <test-root>\winget stand in for winget and nothing is installed.
"use strict";

const fs = require("fs");
const os = require("os");
const path = require("path");
const { spawn, execFile } = require("child_process");

// --disable-interactivity arrived in winget 1.6.
const MIN_VERSION = [1, 6, 0];
const LIST_TIMEOUT_MS = 3 * 60 * 1000;
const STALL_MS = 20 * 60 * 1000;
const TAIL_LINES = 30;
const MAX_OUTPUT = 4 * 1024 * 1024;
const KNOWN_SOURCES = ["winget", "msstore"];

// ---------------------------------------------------------------- text

const OSC_RE = /\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g;
const CSI_RE = /\x1b\[[0-9;?]*[ -/]*[@-~]/g;
const ESC_RE = /\x1b[@-Z\\-_]/g;
const ZERO_WIDTH_RE = /[\p{Mn}\p{Me}\u200B-\u200D\u2060\uFEFF\uFE00-\uFE0F]/u;
const SIZE_PAIR_RE = /([\d.,]+)\s*(KB|MB|GB)\s*\/\s*([\d.,]+)\s*(KB|MB|GB)/i;
const PERCENT_RE = /(\d{1,3})\s?%/;
const BAR_RE = /[█▓▒░▬■□]/;
const URL_RE = /https?:\/\/[^\s"'<>]+/i;

/** One output line without terminal codes. A redrawn line keeps only its last state. */
function cleanLine(line) {
  let s = String(line).replace(OSC_RE, "").replace(CSI_RE, "").replace(ESC_RE, "").replace(/[\r\n]+$/, "");
  const cr = s.lastIndexOf("\r");
  if (cr >= 0) s = s.slice(cr + 1);
  return s.replace(/\s+$/, "");
}

// Code points drawn two columns wide, sorted: East Asian wide letters and the emoji with East
// Asian Width W (✅, ⚡, ✨, 🚀 ...), as winget pads them.
const WIDE_RANGES = [
  [0x1100, 0x115f], [0x231a, 0x231b], [0x23e9, 0x23ec], [0x23f0, 0x23f0], [0x23f3, 0x23f3],
  [0x25fd, 0x25fe], [0x2614, 0x2615], [0x2648, 0x2653], [0x267f, 0x267f], [0x2693, 0x2693],
  [0x26a1, 0x26a1], [0x26aa, 0x26ab], [0x26bd, 0x26be], [0x26c4, 0x26c5], [0x26ce, 0x26ce],
  [0x26d4, 0x26d4], [0x26ea, 0x26ea], [0x26f2, 0x26f3], [0x26f5, 0x26f5], [0x26fa, 0x26fa],
  [0x26fd, 0x26fd], [0x2705, 0x2705], [0x270a, 0x270b], [0x2728, 0x2728], [0x274c, 0x274c],
  [0x274e, 0x274e], [0x2753, 0x2755], [0x2757, 0x2757], [0x2795, 0x2797], [0x27b0, 0x27b0],
  [0x27bf, 0x27bf], [0x2b1b, 0x2b1c], [0x2b50, 0x2b50], [0x2b55, 0x2b55], [0x2e80, 0x303e],
  [0x3041, 0x33ff], [0x3400, 0x4dbf], [0x4e00, 0x9fff], [0xa000, 0xa4cf], [0xac00, 0xd7a3],
  [0xf900, 0xfaff], [0xfe30, 0xfe4f], [0xff00, 0xff60], [0xffe0, 0xffe6], [0x1f200, 0x1f2ff],
  [0x1f300, 0x1f64f], [0x1f680, 0x1f6ff], [0x1f900, 0x1f9ff], [0x1fa70, 0x1faff], [0x20000, 0x3fffd],
];

/** Terminal columns of one character: 2 for wide letters and emoji, 0 for combining marks. */
function charWidth(ch) {
  if (ZERO_WIDTH_RE.test(ch)) return 0;
  const cp = ch.codePointAt(0);
  for (const [lo, hi] of WIDE_RANGES) {
    if (cp < lo) break;
    if (cp <= hi) return 2;
  }
  return 1;
}

function textWidth(s) {
  let w = 0;
  for (const ch of String(s)) w += charWidth(ch);
  return w;
}

/** The characters of s between display columns start and end. */
function sliceCols(s, start, end = Infinity) {
  let col = 0;
  let out = "";
  let taking = false;
  for (const ch of s) {
    const w = charWidth(ch);
    if (w === 0) {
      if (taking) out += ch;
      continue;
    }
    if (col >= end) break;
    taking = col >= start && col + w <= end;
    if (taking) out += ch;
    col += w;
  }
  return out;
}

/** Words of a line with the display column each one starts at. */
function wordColumns(line) {
  const out = [];
  let col = 0;
  let word = null;
  for (const ch of line) {
    if (/\s/.test(ch)) {
      if (word) out.push(word);
      word = null;
    } else if (!word) {
      word = { text: ch, col };
    } else {
      word.text += ch;
    }
    col += charWidth(ch);
  }
  if (word) out.push(word);
  return out;
}

function parseVersion(v) {
  const m = /v?(\d+)\.(\d+)\.(\d+)/.exec(String(v || ""));
  return m ? m.slice(1).map(Number) : null;
}

function olderThan(a, b) {
  for (let i = 0; i < 3; i++) if (a[i] !== b[i]) return a[i] < b[i];
  return false;
}

const hexOf = (code) => (Number(code) >>> 0).toString(16).toUpperCase();

// ---------------------------------------------------------------- table parser

function packageFrom(name, id, installed, available, source, explicit) {
  return {
    key: `${source}:${id}`,
    id,
    name,
    source,
    installed,
    available,
    unknownVersion: !/\d/.test(installed),
    explicit,
    truncated: id.endsWith("…"),
  };
}

/** A row the column positions could not split, read from its end instead. */
function relaxedRow(line, sources, explicit) {
  const t = line.trim().split(/\s+/);
  if (t.length < 5 || !sources.has(t[t.length - 1].toLowerCase())) return null;
  const source = t.pop();
  const available = t.pop();
  let installed = t.pop();
  if (/^[<>]$/.test(t[t.length - 1] || "")) installed = `${t.pop()} ${installed}`;
  const id = t.pop();
  if (!t.length || !/^(?:[^\s.]+\.[^\s]+|[0-9A-Z]{12})$/.test(id)) return null;
  return packageFrom(t.join(" "), id, installed, available, source, explicit);
}

/**
 * Reads the tables of `winget upgrade`. The header above each dashes line gives the display
 * columns where Id and Version start (one word in every language); a row's end holds the
 * installed version, the available version and the source. Tables after the first, and a table
 * introduced by a sentence ending in a colon, list packages that need explicit targeting.
 */
function parseUpgradeOutput(text) {
  const lines = String(text || "").split("\n").map(cleanLine);
  const packages = [];
  const seen = new Set();
  const sources = new Set(KNOWN_SOURCES);
  let tables = 0;
  for (let i = 1; i < lines.length; i++) {
    if (!/^-{10,}$/.test(lines[i].trim())) continue;
    const words = wordColumns(lines[i - 1]);
    if (words.length < 4) continue;
    const idStart = words[1].col;
    const verStart = words[2].col;
    if (!(idStart > 0 && verStart > idStart)) continue;
    const before = i >= 2 ? lines[i - 2].trim() : "";
    const explicit = tables > 0 || /[:：]$/.test(before);
    tables++;
    for (let j = i + 1; j < lines.length; j++) {
      const line = lines[j];
      if (!line.trim()) break;
      const name = sliceCols(line, 0, idStart).trim();
      const id = sliceCols(line, idStart, verStart).trim();
      const rest = sliceCols(line, verStart).trim().split(/\s+/).filter(Boolean);
      // Columns are separated by a space; anything else means a character of the name is drawn
      // wider or narrower than counted here, so the row is read from its end instead.
      const aligned = sliceCols(line, idStart - 1, idStart) === " " && sliceCols(line, verStart - 1, verStart) === " ";
      let pkg = null;
      if (aligned && name && id && !/\s/.test(id) && rest.length >= 3 && /^[A-Za-z0-9._-]+$/.test(rest[rest.length - 1])) {
        const source = rest.pop();
        const available = rest.pop();
        pkg = packageFrom(name, id, rest.join(" "), available, source, explicit);
      } else {
        pkg = relaxedRow(line, sources, explicit);
      }
      // A footer such as "5 upgrades available." ends the table.
      if (!pkg) break;
      sources.add(pkg.source.toLowerCase());
      if (seen.has(pkg.key)) continue;
      seen.add(pkg.key);
      packages.push(pkg);
      i = j;
    }
  }
  return { packages, tables };
}

/** The first package of each key: a restored id can repeat one the table already listed. */
function firstPerKey(packages) {
  const seen = new Set();
  return packages.filter((p) => {
    if (seen.has(p.key)) return false;
    seen.add(p.key);
    return true;
  });
}

/** "Failed when searching source: msstore" in any language ends with the source name. */
function sourceWarnings(text) {
  const out = [];
  for (const line of String(text || "").split("\n").map(cleanLine)) {
    const m = /[:：]\s*(winget|msstore)\s*$/i.exec(line);
    if (!m) continue;
    const msg = m[1].toLowerCase() === "msstore" ? "Microsoft Store results are missing." : "Results from the winget repository are missing.";
    if (!out.includes(msg)) out.push(msg);
  }
  return out;
}

// ---------------------------------------------------------------- exit codes

const NETWORK = ["8A150107", "8A150008", "80072EE7", "80072EFD", "80072EE2", "80072F8F", "80072EFE"];
const IN_USE = ["8A150101", "8A150111", "8A150103"];
const EXIT = {
  "8A150109": ["updated", true, "Restart your PC to finish this update."],
  "8A15010B": ["updated", true, "Restart your PC to finish this update."],
  "8A15002B": ["notApplicable", false, "Already up to date."],
  "8A15010D": ["notApplicable", false, "Already up to date."],
  "8A15010A": ["failed", true, "Restart your PC, then update again."],
  "8A150102": ["failed", false, "Another installation is running. Try again when it finishes."],
  "8A150105": ["failed", false, "Not enough disk space."],
  "8A150106": ["failed", false, "Not enough memory."],
  "8A150011": ["failed", false, "The download did not match the expected file."],
  "8A150010": ["failed", false, "No installer fits this PC."],
  "8A150113": ["failed", false, "No installer fits this PC."],
  "8A150114": ["failed", false, "This app can’t be updated in place. Reinstall it from its publisher."],
  "8A15010F": ["failed", false, "Blocked by a policy on this PC."],
  "800704C7": ["cancelled", false, "Windows approval was declined."],
  "8A15010C": ["cancelled", false, "Windows approval was declined."],
};
// Installer exit codes behind 0x8A150006 (the installer itself failed).
const INSTALLER_EXIT = {
  1223: ["cancelled", false, "Windows approval was declined."],
  1602: ["cancelled", false, "The installer was cancelled."],
  1618: ["failed", false, "Another installation is running. Try again when it finishes."],
  3010: ["updated", true, "Restart your PC to finish this update."],
  1641: ["updated", true, "Restart your PC to finish this update."],
};

/** "Installer failed with exit code: 1603" ends with the installer's code in every language. */
function installerCodeFrom(tail) {
  const lines = (Array.isArray(tail) ? tail : String(tail || "").split("\n")).map(cleanLine).filter(Boolean);
  for (let i = lines.length - 1; i >= 0; i--) {
    const m = /[:：]\s*(-?\d{1,10}|0x[0-9A-Fa-f]{1,8})\s*$/.exec(lines[i]);
    if (m) return m[1].toLowerCase().startsWith("0x") ? parseInt(m[1], 16) : Number(m[1]);
  }
  return null;
}

/** Result of one upgrade: updated, notApplicable, failed or cancelled, with a short reason. */
function describeExit(code, tail = [], name = "the app") {
  if (code === null || code === undefined) return { result: "failed", restart: false, hex: "", message: "winget stopped unexpectedly.", installerCode: null };
  const hex = hexOf(code);
  const out = (result, restart, message, installerCode = null) => ({ result, restart, hex: hex === "0" ? "" : hex, message, installerCode });
  if (hex === "0") return out("updated", false, "");
  if (EXIT[hex]) return out(...EXIT[hex]);
  if (IN_USE.includes(hex)) return out("failed", false, `Close ${name} and try again.`);
  if (NETWORK.includes(hex)) return out("failed", false, "The download failed. Check the internet connection.");
  if (hex === "8A150006") {
    const n = installerCodeFrom(tail);
    if (n !== null && INSTALLER_EXIT[n]) return out(...INSTALLER_EXIT[n], n);
    return out("failed", false, n !== null ? `The installer failed (exit code ${n}).` : "The installer failed.", n);
  }
  return out("failed", false, `winget error 0x${hex}.`);
}

/** Why a check failed, for the stage. */
function describeCheckError(code, { timedOut = false } = {}) {
  if (timedOut) return { hex: "", message: "winget did not finish within 3 minutes." };
  if (code === null || code === undefined) return { hex: "", message: "winget stopped unexpectedly." };
  const hex = hexOf(code);
  if (NETWORK.includes(hex)) return { hex, message: "No internet connection." };
  if (hex === "8A150001") return { hex, message: "winget stopped with an internal error." };
  return { hex, message: `winget error 0x${hex}.` };
}

function checkError(info) {
  const e = new Error(info.message);
  e.hex = info.hex || "";
  return e;
}

// ---------------------------------------------------------------- runner

function readText(file) {
  try {
    return fs.readFileSync(file, "utf8").replace(/^\uFEFF/, "");
  } catch {
    return "";
  }
}

function killTree(child) {
  if (!child || !child.pid || child.exitCode !== null) return;
  try {
    spawn("taskkill", ["/PID", String(child.pid), "/T", "/F"], { windowsHide: true, stdio: "ignore" }).on("error", () => {});
  } catch {
    /* the process is gone already */
  }
}

/**
 * winget.exe from PATH, or the App Execution Alias App Installer adds to the user profile. The
 * alias is a reparse point that stat() cannot open (fs.existsSync says false), so lstat is used.
 */
function findWinget() {
  const dirs = String(process.env.PATH || "").split(path.delimiter).filter(Boolean);
  if (process.env.LOCALAPPDATA) dirs.push(path.join(process.env.LOCALAPPDATA, "Microsoft", "WindowsApps"));
  for (const dir of dirs) {
    const file = path.join(dir.replace(/^"|"$/g, ""), "winget.exe");
    try {
      fs.lstatSync(file);
      return file;
    } catch {
      /* not in this folder */
    }
  }
  return "";
}

/** True while Windows shows an approval (UAC) prompt; consent.exe draws it. */
function approvalShown() {
  return new Promise((resolve) => {
    execFile("tasklist", ["/FI", "IMAGENAME eq consent.exe", "/FO", "CSV", "/NH"], { windowsHide: true, timeout: 5000 }, (err, stdout) => {
      resolve(!err && /"consent\.exe"/i.test(String(stdout)));
    });
  });
}

/** The largest file of the newest download folder winget made for this package. */
function downloadedBytes(dir, id, since) {
  let entries;
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return 0;
  }
  const prefix = `${id.toLowerCase()}.`;
  let best = null;
  for (const e of entries) {
    if (!e.isDirectory() || !e.name.toLowerCase().startsWith(prefix)) continue;
    const full = path.join(dir, e.name);
    let mtime = 0;
    try {
      mtime = fs.statSync(full).mtimeMs;
    } catch {
      continue;
    }
    if (mtime < since - 5000) continue;
    if (!best || mtime > best.mtime) best = { full, mtime };
  }
  if (!best) return 0;
  let max = 0;
  try {
    for (const f of fs.readdirSync(best.full, { withFileTypes: true })) {
      if (!f.isFile()) continue;
      try {
        max = Math.max(max, fs.statSync(path.join(best.full, f.name)).size);
      } catch {
        /* being written */
      }
    }
  } catch {
    return 0;
  }
  return max;
}

const toBytes = (n, unit) => {
  const v = parseFloat(String(n).replace(",", "."));
  const mul = { KB: 1024, MB: 1048576, GB: 1073741824 }[String(unit).toUpperCase()] || 1;
  return Number.isFinite(v) ? Math.round(v * mul) : 0;
};

/**
 * testRoot: run against fixtures. tempDir: where winget downloads installers (%TEMP%\WinGet).
 */
function createWinget({ testRoot = "", tempDir = process.env.TEMP || os.tmpdir(), log = () => {} } = {}) {
  const fixtures = testRoot ? path.join(testRoot, "winget") : "";
  const downloads = path.join(tempDir, "WinGet");
  const active = new Set();
  let supported = null; // the version once winget answered with one new enough

  /** Starts winget hidden; onSegment gets every cleaned line and progress redraw. */
  function run(args, { onSegment = null, timeout = 0 } = {}) {
    const file = findWinget();
    if (!file) return { child: null, kill: () => {}, done: Promise.resolve({ code: null, missing: true, out: "", err: "" }) };
    let child;
    try {
      child = spawn(file, args, { windowsHide: true, stdio: ["ignore", "pipe", "pipe"] });
    } catch (e) {
      return { child: null, kill: () => {}, done: Promise.resolve({ code: null, missing: e.code === "ENOENT", out: "", err: e.message }) };
    }
    active.add(child);
    const parts = [];
    let size = 0;
    let err = "";
    let pending = "";
    let timedOut = false;
    let timer = null;
    const emit = (raw) => {
      const s = cleanLine(raw);
      if (onSegment && s.trim()) onSegment(s);
    };
    const done = new Promise((resolve) => {
      let settled = false;
      const finish = (res) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        active.delete(child);
        resolve(res);
      };
      child.stdout.setEncoding("utf8");
      child.stdout.on("data", (chunk) => {
        if (size < MAX_OUTPUT) {
          parts.push(chunk);
          size += chunk.length;
        }
        if (!onSegment) return;
        pending += chunk;
        const segs = pending.split(/\r\n|\n|\r/);
        pending = segs.pop();
        for (const s of segs) emit(s);
      });
      child.stderr.setEncoding("utf8");
      child.stderr.on("data", (chunk) => {
        err = (err + chunk).slice(-8000);
      });
      child.on("error", (e) => finish({ code: null, missing: e.code === "ENOENT", out: parts.join(""), err: err + e.message }));
      child.on("close", (code) => {
        if (pending) emit(pending);
        pending = "";
        finish({ code, timedOut, out: parts.join(""), err });
      });
      if (timeout) {
        timer = setTimeout(() => {
          timedOut = true;
          killTree(child);
        }, timeout);
      }
    });
    return { child, kill: () => killTree(child), done };
  }

  async function version() {
    if (fixtures) {
      const v = readText(path.join(fixtures, "version.txt")).trim();
      if (!v) return { state: "missing", version: "" };
      const p = parseVersion(v);
      return { state: p && olderThan(p, MIN_VERSION) ? "outdated" : "ok", version: v.replace(/^v/, "") };
    }
    if (supported) return supported;
    const r = await run(["--version"], { timeout: 30000 }).done;
    const text = String(r.out || "").trim();
    if (r.missing || (!text && r.code !== 0)) return { state: "missing", version: "" };
    const p = parseVersion(text);
    const v = p ? p.join(".") : text.split(/\s+/)[0] || "";
    const st = { state: p && olderThan(p, MIN_VERSION) ? "outdated" : "ok", version: v };
    if (st.state === "ok") supported = st;
    return st;
  }

  /**
   * Ids winget shortened with "…" (older winget in a narrow table): the export has them in full.
   * track(handle) gets the export run, so the check that started it can end it too.
   */
  async function exportIds(track = () => {}) {
    let data = null;
    if (fixtures) {
      try {
        data = JSON.parse(readText(path.join(fixtures, "export.json")) || "null");
      } catch {
        data = null;
      }
    } else {
      const file = path.join(os.tmpdir(), `wincleaner-winget-export-${process.pid}-${Date.now()}.json`);
      const h = run(["export", "-o", file, "--accept-source-agreements", "--disable-interactivity"], { timeout: LIST_TIMEOUT_MS });
      track(h);
      await h.done;
      try {
        data = JSON.parse(readText(file) || "null");
      } catch {
        data = null;
      }
      fs.rm(file, { force: true }, () => {});
    }
    const out = [];
    for (const src of (data && Array.isArray(data.Sources) && data.Sources) || []) {
      const source = String((src && src.SourceDetails && src.SourceDetails.Name) || "");
      for (const p of (src && Array.isArray(src.Packages) && src.Packages) || []) {
        if (p && typeof p.PackageIdentifier === "string") out.push({ id: p.PackageIdentifier, source });
      }
    }
    return out;
  }

  async function restoreTruncated(packages, track) {
    if (!packages.some((p) => p.truncated)) return;
    let ids = [];
    try {
      ids = await exportIds(track);
    } catch {
      ids = [];
    }
    for (const p of packages) {
      if (!p.truncated) continue;
      const prefix = p.id.slice(0, -1).toLowerCase();
      const hits = ids.filter((x) => x.source.toLowerCase() === p.source.toLowerCase() && x.id.toLowerCase().startsWith(prefix));
      if (hits.length !== 1) continue;
      p.id = hits[0].id;
      p.key = `${p.source}:${p.id}`;
      p.truncated = false;
    }
  }

  async function finishList(r, track) {
    if (r.missing) throw checkError({ hex: "", message: "winget is not installed." });
    const parsed = parseUpgradeOutput(r.out);
    if (parsed.tables) {
      await restoreTruncated(parsed.packages, track);
      const warnings = sourceWarnings(r.out);
      if (r.timedOut) warnings.push("winget did not finish within 3 minutes. Some results may be missing.");
      else if (!warnings.length && r.code !== 0) warnings.push(`Some results may be missing (winget error 0x${hexOf(r.code)}).`);
      return { packages: firstPerKey(parsed.packages), warnings };
    }
    if (!r.timedOut && (r.code === 0 || hexOf(r.code) === "8A150014")) return { packages: [], warnings: sourceWarnings(r.out) };
    throw checkError(describeCheckError(r.code, { timedOut: r.timedOut }));
  }

  /** Lists the available upgrades; kill() ends the check. */
  function listUpgrades({ includeUnknown = false } = {}) {
    if (fixtures) {
      let cancelled = false;
      const done = new Promise((resolve) => setTimeout(resolve, 1200)).then(() => {
        if (cancelled) return { packages: [], warnings: [] };
        const failCode = readText(path.join(fixtures, "check-exit.txt")).trim();
        if (failCode) throw checkError(describeCheckError(Number(failCode)));
        const unknown = includeUnknown ? readText(path.join(fixtures, "upgrade-unknown.txt")) : "";
        const text = unknown || readText(path.join(fixtures, "upgrade.txt"));
        return finishList({ code: text ? 0 : 0x8a150014, out: text });
      });
      return { done, kill: () => (cancelled = true) };
    }
    const args = ["upgrade", "--accept-source-agreements", "--disable-interactivity"];
    if (includeUnknown) args.push("--include-unknown");
    const h = run(args, { timeout: LIST_TIMEOUT_MS });
    // The winget export that restores shortened ids ends with the check.
    let sub = null;
    return {
      done: h.done.then((r) => finishList(r, (x) => (sub = x))),
      kill: () => {
        h.kill();
        if (sub) sub.kill();
      },
    };
  }

  /**
   * Upgrades one package. hooks: admin (WinCleaner runs elevated), onPhase(preparing |
   * downloading | installing), onProgress({ bytes, total, percent }), onApproval(bool),
   * onStall(bool). Returns { done: Promise<{ code, tail, missing }>, kill() }.
   */
  function upgrade(pkg, hooks = {}) {
    if (fixtures) return simulate(pkg, hooks);
    // Answers that arrive after winget exited, such as an approval check or the size request,
    // are dropped, so they can't change a finished item.
    let finished = false;
    const guard = (fn) => (...args) => {
      if (!finished && fn) fn(...args);
    };
    const onPhase = guard(hooks.onPhase);
    const onProgress = guard(hooks.onProgress);
    const onApproval = guard(hooks.onApproval);
    const onStall = guard(hooks.onStall);
    const startedAt = Date.now();
    const tail = [];
    let phase = "preparing";
    let url = "";
    let total = 0;
    let reported = false;
    let lastBytes = 0;
    let lastActivity = Date.now();
    let stalled = false;
    let approval = false;
    let checkingApproval = false;
    const store = String(pkg.source).toLowerCase() === "msstore";

    const setPhase = (p) => {
      if (p === phase) return;
      phase = p;
      onPhase(p);
      if (p !== "installing" && approval) {
        approval = false;
        onApproval(false);
      }
    };
    const active = () => {
      lastActivity = Date.now();
      if (stalled) {
        stalled = false;
        onStall(false);
      }
    };

    const onSegment = (s) => {
      active();
      const progress = BAR_RE.test(s) || PERCENT_RE.test(s) || SIZE_PAIR_RE.test(s) || /^\s*[-\\|/]\s*$/.test(s);
      if (!progress) {
        tail.push(s);
        if (tail.length > TAIL_LINES) tail.shift();
      }
      // "Downloading <url>" in every language. Agreement and publisher links ("License: <url>")
      // end their label with a colon, and Store apps download inside the Store.
      const link = URL_RE.exec(s);
      if (link && !store && phase !== "installing" && !/[:：]$/.test(s.slice(0, link.index).trim())) {
        setPhase("downloading");
        if (link[0] !== url) {
          url = link[0];
          fetch(url, { method: "HEAD", redirect: "follow", headers: { "User-Agent": "winget-cli" }, signal: AbortSignal.timeout(8000) })
            .then((res) => {
              const n = Number(res.headers.get("content-length"));
              if (res.ok && n > 0 && !reported) {
                total = n;
                onProgress({ total });
              }
            })
            .catch(() => {});
        }
        return;
      }
      const pair = SIZE_PAIR_RE.exec(s);
      if (pair) {
        reported = true;
        total = toBytes(pair[3], pair[4]);
        onProgress({ bytes: toBytes(pair[1], pair[2]), total });
        return;
      }
      const pct = PERCENT_RE.exec(s);
      if (pct) {
        onProgress({ percent: Math.min(100, Number(pct[1])) });
        if (store && phase === "preparing") setPhase("installing");
        return;
      }
      if (progress) return;
      if (store) {
        if (phase === "preparing") setPhase("installing");
      } else if (phase === "downloading" || /verified installer hash|starting package install/i.test(s)) {
        setPhase("installing");
      }
    };

    const h = run(
      [
        "upgrade", "--id", pkg.id, "--exact", "--source", pkg.source, "--silent",
        "--accept-package-agreements", "--accept-source-agreements", "--disable-interactivity",
        ...(pkg.unknownVersion ? ["--include-unknown"] : []),
      ],
      { onSegment }
    );
    onPhase("preparing");

    // Recent winget prints no progress bar without a console, so the growing installer file in
    // %TEMP%\WinGet is the download progress.
    const fileTimer = setInterval(() => {
      if (phase !== "downloading" || reported) return;
      const bytes = downloadedBytes(downloads, pkg.id, startedAt);
      if (bytes > lastBytes) {
        lastBytes = bytes;
        active();
        onProgress({ bytes, total });
      }
    }, 500);
    const watchTimer = setInterval(() => {
      if (!stalled && Date.now() - lastActivity > STALL_MS) {
        stalled = true;
        onStall(true);
      }
      // A package without a download line stays in preparing while its installer runs.
      if (hooks.admin || phase === "downloading" || checkingApproval) return;
      checkingApproval = true;
      approvalShown().then((on) => {
        checkingApproval = false;
        if (phase !== "downloading" && on !== approval) {
          approval = on;
          onApproval(on);
        }
      });
    }, 2000);

    const done = h.done.then((r) => {
      finished = true;
      clearInterval(fileTimer);
      clearInterval(watchTimer);
      if (!r.missing) log(`winget upgrade ${pkg.id}: exit 0x${hexOf(r.code)}`);
      return { code: r.code, tail: tail.slice(), missing: !!r.missing, url };
    });
    return { done, kill: h.kill };
  }

  /**
   * Test fixtures: <test-root>\winget\results.json, { "<id>": { "exit": "0x8A150101", "mb": 80,
   * "approval": 2, "stall": true } } ("*" for the rest), drives a pretend attempt.
   */
  function simulate(pkg, { onPhase = () => {}, onProgress = () => {}, onApproval = () => {}, onStall = () => {} } = {}) {
    let spec = {};
    try {
      const all = JSON.parse(readText(path.join(fixtures, "results.json")) || "{}");
      spec = (all && (all[pkg.id] || all["*"])) || {};
    } catch {
      spec = {};
    }
    const timers = new Set();
    const later = (ms, fn) => {
      const t = setTimeout(() => {
        timers.delete(t);
        fn();
      }, ms);
      timers.add(t);
    };
    let finish;
    const done = new Promise((resolve) => {
      finish = (code) => {
        for (const t of timers) clearTimeout(t);
        timers.clear();
        resolve({ code, tail: code ? [`Installer failed with exit code: ${spec.installerExit || 1603}`] : [], missing: false, url: "" });
      };
    });
    const exit = typeof spec.exit === "string" ? parseInt(spec.exit, 16) : Number(spec.exit) || 0;
    const total = Math.round((Number(spec.mb) || 40) * 1048576);
    const store = String(pkg.source).toLowerCase() === "msstore";
    const install = () => {
      onPhase("installing");
      const approvalMs = (Number(spec.approval) || 0) * 1000;
      if (approvalMs) {
        onApproval(true);
        later(approvalMs, () => onApproval(false));
      }
      if (spec.stall) {
        later(2000, () => onStall(true));
        return;
      }
      later(approvalMs + 2000, () => finish(exit));
    };
    onPhase("preparing");
    later(800, () => {
      if (store) {
        install();
        return;
      }
      onPhase("downloading");
      onProgress({ bytes: 0, total });
      let step = 0;
      const tick = () => {
        step++;
        onProgress({ bytes: Math.round((total * step) / 8), total });
        if (step < 8) later(500, tick);
        else install();
      };
      later(500, tick);
    });
    return { done, kill: () => finish(1) };
  }

  function killAll() {
    for (const child of active) killTree(child);
  }

  return { version, listUpgrades, upgrade, exportIds, killAll };
}

module.exports = { createWinget, parseUpgradeOutput, describeExit, describeCheckError, sourceWarnings, textWidth, cleanLine, installerCodeFrom };
