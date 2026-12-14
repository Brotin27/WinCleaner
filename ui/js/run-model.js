// Builds per-location statistics and record lists from the engine's JSON lines.

import { parseStamp } from "./format.js";

function blankTarget() {
  return {
    state: "waiting",
    included: true,
    reason: null,
    total: 0,
    proc: 0,
    found: 0,
    foundBytes: 0,
    del: 0,
    freed: 0,
    use: 0,
    den: 0,
    fail: 0,
    miss: 0,
    list: [],
  };
}

function blankTotals() {
  return { proc: 0, found: 0, foundBytes: 0, del: 0, freed: 0, use: 0, den: 0, fail: 0, miss: 0 };
}

export function createRun({ runId, action, kind, silent = false }) {
  return {
    runId,
    action,
    kind,
    silent,
    mode: "manual",
    state: "running",
    ended: false,
    startedAt: null,
    endedAt: null,
    error: null,
    lastSeq: 0,
    logFile: null,
    isAdmin: null,
    plan: null,
    active: null,
    stopRequested: false,
    meta: {},
    targets: {},
    totals: blankTotals(),
  };
}

export function ensureTarget(run, key) {
  if (!run.targets[key]) run.targets[key] = blankTarget();
  return run.targets[key];
}

function countRecord(ts, r) {
  if (r.loc) {
    if (r.result === "denied") ts.den++;
    else ts.fail++;
    return;
  }
  ts.proc++;
  const size = r.size || 0;
  switch (r.result) {
    case "found":
      ts.found++;
      ts.foundBytes += size;
      break;
    case "deleted":
      ts.del++;
      ts.freed += size;
      break;
    case "in_use":
      ts.use++;
      break;
    case "denied":
      ts.den++;
      break;
    case "missing":
      ts.miss++;
      break;
    default:
      ts.fail++;
  }
  if (r.freed && r.result !== "deleted") ts.freed += r.freed;
}

function recomputeTotals(run) {
  const t = blankTotals();
  for (const ts of Object.values(run.targets)) {
    t.proc += ts.proc;
    t.found += ts.found;
    t.foundBytes += ts.foundBytes;
    t.del += ts.del;
    t.freed += ts.freed;
    t.use += ts.use;
    t.den += ts.den;
    t.fail += ts.fail;
    t.miss += ts.miss;
  }
  run.totals = t;
}

/** Applies engine lines in order and returns the file records among them. */
export function applyLines(run, lines) {
  const batch = [];
  for (const l of lines) {
    if (typeof l.seq !== "number" || l.seq <= run.lastSeq) continue;
    run.lastSeq = l.seq;
    switch (l.type) {
      case "start":
        run.startedAt = l.startedAt;
        run.isAdmin = l.isAdmin;
        run.logFile = l.logFile;
        run.mode = l.mode || run.mode;
        run.action = l.action || run.action;
        for (const t of l.targets || []) {
          run.meta[t.key] = t;
          ensureTarget(run, t.key).included = !!t.included;
        }
        break;
      case "target": {
        const ts = ensureTarget(run, l.key);
        ts.state = l.state;
        if (l.included !== undefined) ts.included = l.included;
        if (l.reason !== undefined) ts.reason = l.reason;
        if (l.state === "active") run.active = l.key;
        else if (run.active === l.key) run.active = null;
        if (l.processed !== undefined) {
          // Final per-location counts from the engine are authoritative.
          ts.found = l.found;
          ts.foundBytes = l.foundBytes;
          ts.del = l.deleted;
          ts.freed = l.freed;
          ts.use = l.inUse;
          ts.den = l.denied;
          ts.fail = l.failed;
          ts.miss = l.missing;
          ts.proc = l.processed;
        }
        break;
      }
      case "listing":
        // Progress while a clean run is still listing files, per location.
        run.listing = run.listing || {};
        run.listing[l.target] = l.files || 0;
        break;
      case "plan":
        run.plan = { files: l.files, bytes: l.bytes };
        for (const [key, v] of Object.entries(l.targets || {})) ensureTarget(run, key).total = v.files;
        break;
      case "rec": {
        const ts = ensureTarget(run, l.target);
        ts.list.push(l);
        countRecord(ts, l);
        batch.push(l);
        break;
      }
      case "end":
        run.state = l.state || "failed";
        run.endedAt = l.endedAt || Date.now();
        run.error = l.error || null;
        run.ended = true;
        run.active = null;
        break;
      default:
        break;
    }
  }
  recomputeTotals(run);
  return batch;
}

/** Marks locations that were mid-run as stopped, for runs that ended without a final event. */
export function settleRun(run, state) {
  run.ended = true;
  if (state) run.state = state;
  run.active = null;
  for (const ts of Object.values(run.targets)) {
    if (ts.state === "active") ts.state = "stopped";
  }
}

/** Summary-only run for history entries without a saved log. */
export function runFromHistory(e) {
  const run = createRun({ runId: e.runId || null, action: e.action === "reset" ? "reset" : "clean", kind: "saved" });
  run.appId = e.appId || null;
  run.mode = e.mode || "manual";
  run.state = e.state || "completed";
  run.ended = true;
  run.startedAt = e.startedAt || parseStamp(e.timestamp);
  run.endedAt = e.endedAt || null;
  run.logFile = e.logFile || null;
  run.error = e.error || null;
  run.isAdmin = e.isAdmin;
  let planned = 0;
  for (const t of e.targets || []) {
    const ts = ensureTarget(run, t.key);
    const included = t.included ?? t.enabled ?? true;
    const eligible = t.eligible ?? t.accessible ?? true;
    ts.included = included;
    ts.reason = t.reason ?? (eligible ? null : "admin");
    let state = t.state;
    if (!state || state === "running") state = !eligible ? "skipped" : !included ? "excluded" : "done";
    if (state === "active") state = "stopped";
    ts.state = state;
    ts.del = t.deletedFiles || 0;
    ts.freed = t.freedBytes || 0;
    ts.use = t.inUse ?? t.skippedLocked ?? 0;
    ts.den = t.denied || 0;
    ts.fail = t.failed || 0;
    ts.miss = t.missing || 0;
    ts.proc = ts.del + ts.use + ts.den + ts.fail + ts.miss;
    ts.total = t.files ?? ts.proc;
    planned += ts.total;
    run.meta[t.key] = {
      key: t.key,
      label: t.label,
      kind: t.kind,
      appId: t.appId,
      icon: t.icon,
      categories: t.categories,
      paths: t.paths || (t.path ? [t.path] : []),
      profiles: t.profiles || [],
    };
  }
  run.plan = { files: e.plannedFiles ?? planned, bytes: 0 };
  recomputeTotals(run);
  return run;
}
