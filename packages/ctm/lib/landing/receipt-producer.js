'use strict';
// THE QUEUE-SIDE TRIGGER for an automatic whole-file pass receipt.
//
// `tools/whole-file-pass-receipt.js` made a quarantine release require a
// whole-file pass receipt at the tip the release is checked against; the release sweep
// (`auto-quarantine.js#releaseExecute`) now HOLDS a row whose receipt is absent as
// `receipt_missing` (`tools/quarantine-release-guard.js#filterReleaseCandidates`). Nothing produced
// those receipts automatically, so a row the queue quarantined itself sat until expiry.
//
// This module is the missing producer's TRIGGER, and only the trigger:
//   * `request` is NON-BLOCKING. It runs in the landing runner's drain loop while the runner holds
//     the repository lease, so it may never await a test run here — a whole-file deflake is
//     minutes-to-tens-of-minutes (`verifier-claim.js:14-17` records the ~1 h stall a blocking
//     handoff once caused). It decides, SPAWNS a detached driver, writes the claim naming that
//     child's pid and returns.
//   * SINGLE FLIGHT: one claim file (`<landing root>/receipt-producer/claim.json`) modelled on
//     `lib/landing/verifier-claim.js` — its own named cross-process mutex, atomic write. A live
//     claim (pid alive, or a durable-job unit still inside its deadline, AND now < deadlineAt) means
//     a producer is already running: do nothing. A dead/expired claim is reclaimed. At most ONE
//     producer run exists on the machine.
//   * MANY (file, layout) per run: the ordered worklist rows not already satisfied in the store at an
//     equal-or-newer ancestor sha, and not backing off after a red run
//     (`<landing root>/receipt-producer/history.jsonl`, one line per run). The rows are written to
//     `<base>/worklist.json`; the driver works through them SERIALLY, one file at a time, until its
//     deadline is near, then leaves the rest for the next sweep.
//
// The DRIVER (`tools/receipt-producer.js`, launched as a `tools/durable-job.js` transient systemd --user
// service in its OWN cgroup) does the real work: a dedicated worktree at the tip, the project's own
// deflake/export producer, and a verified copy of the receipt into
// `<landing root>/receipt-producer/store/<rel>` -- once per worklist row. A later sweep reads that
// store and folds the receipt into the release commit (`receiptStore`).
//
// Kept free of raw sync fs and of process-launch sites: this module is new, and
// `packages/ctm/bin/main-thread-lint.js` ledgers every new sync fs call under `lib/` and every
// process-launch site (`verifier-claim.js:54-59` made the same choice). The one spawn lives in
// `tools/receipt-producer.js`, reached lazily so a runtime snapshot without the repo-root `bin/`
// simply reports `tooling_absent`.

const fs = require('node:fs');
const path = require('node:path');

const state = require('./state');

// `bin/` is outside the public create-memda payload, so the receipt reader/writer is reached on first
// use (the `repoLayout()` pattern), never by a load-time require. A runtime snapshot without the
// repo-root `bin/` gets null (the same shape `releaseGuard()` uses in `auto-quarantine.js`: a direct
// literal require inside the try, so the public-runtime-closure guard can resolve it), and every caller
// treats null as "no producer tooling here": nothing is read from the store and nothing spawns.
function receiptLib() {
  try {
    return require('../../../../tools/whole-file-pass-receipt');
  } catch (error) {
    /* HANDLE: MODULE_NOT_FOUND in a runtime snapshot without the repo-root bin/ — no receipts are read */
    if (error && error.code === 'MODULE_NOT_FOUND') return null;
    throw error; // RETHROW: a module that is present and broken is a defect, not an absence
  }
}

// The DETACHED DRIVER (`tools/receipt-producer.js`) is reached the same lazy way; null means the
// producer tooling is not in this runtime, so `request` reports `unavailable` and spawns nothing.
function driverModule() {
  try {
    return require('../../../../tools/receipt-producer');
  } catch (error) {
    /* HANDLE: MODULE_NOT_FOUND in a runtime snapshot without the repo-root bin/ — nothing is spawned */
    if (error && error.code === 'MODULE_NOT_FOUND') return null;
    throw error; // RETHROW: a module that is present and broken is a defect, not an absence
  }
}

// The phase-row predicate (`phase:<name>` — a LINT PHASE, not a test file) has ONE
// home, `tools/quarantine-lib.js#isPhaseFile`. Reached lazily like the two loaders above: a runtime
// snapshot without the repo-root `bin/` gets null, and `normalizeRows` then drops nothing — but that
// runtime has no release guard either, so no phase row is ever put on this worklist there.
function quarantineLib() {
  try {
    return require('../../../../tools/quarantine-lib');
  } catch (error) {
    /* HANDLE: MODULE_NOT_FOUND in a runtime snapshot without the repo-root bin/ — no phase predicate */
    if (error && error.code === 'MODULE_NOT_FOUND') return null;
    throw error; // RETHROW: a module that is present and broken is a defect, not an absence
  }
}

const DIRNAME = 'receipt-producer';
const WT_NAME = 'wt';
const STORE_NAME = 'store';
const LOGS_NAME = 'logs';
const CLAIM_NAME = 'claim.json';
const HISTORY_NAME = 'history.jsonl';
// ONE launch drains EVERY row it was handed, one file at a time, serially. The
// ordered worklist is passed to the detached driver as a JSON file (argv cannot carry ~74 rows
// comfortably): `<base>/worklist.json`, written atomically under the same mutex as the claim.
const WORKLIST_NAME = 'worklist.json';
// A SEPARATE name from the queue mutex and from `verifier-claim`'s / `train-claim`'s, so an acquire
// made while another mutex of this root is held can never deadlock on it.
const MUTEX_NAME = 'receipt-producer-claim';
// The bounded run's own budget (`tools/bounded.js --deadline-ms`), and the claim's deadline: a run that
// dies without releasing its claim is reclaimed once this lapses.
const DEADLINE_MS = 5400000;
// A red run is not retried for 6 h, so one persistently-failing file cannot monopolise the producer.
const BACKOFF_MS = 6 * 60 * 60 * 1000;
// A `not_run` run judged no attempt at all — the campaign never got a test admitted (broker admission
// expired, setup spent the budget, the launcher never started one). Nothing was learned about the file,
// so it is not a reason to sit out the red 6 h: retry on the next sweep or two instead.
const NOT_RUN_BACKOFF_MS = 30 * 60 * 1000;

// The back-off a history row earns. Only `not_run` is shortened; `red`, `incomplete` and
// `invalid_receipt` keep the full 6 h (the verdict vocabulary is the tools producer's — see
// `tools/receipt-producer.js#realRun`).
function backoffMsFor(verdict) {
  return verdict === 'not_run' ? NOT_RUN_BACKOFF_MS : BACKOFF_MS;
}

function producerRoot(root) { return path.join(root, DIRNAME); }
function claimPath(base) { return path.join(base, CLAIM_NAME); }
function storeDir(base) { return path.join(base, STORE_NAME); }
function worktreeDir(base) { return path.join(base, WT_NAME); }
function logsDir(base) { return path.join(base, LOGS_NAME); }
function historyPath(base) { return path.join(base, HISTORY_NAME); }
function worklistPath(base) { return path.join(base, WORKLIST_NAME); }

// ── the claim (verifier-claim's shape) ─────────────────────────────────────────────────────────

// A claim is LIVE while its owner is alive AND its own deadline has not lapsed. Either half failing
// means a run that can never finish: reclaim it rather than wedge the producer forever (the same
// dead-pid rule `verifier-claim.js` states, plus the deadline so a leaked pid cannot hold forever).
//
// The producer is launched as a `tools/durable-job.js` transient unit, so between
// `request` writing the claim (naming the SHORT-LIVED launcher, or no pid at all under systemd) and
// the driver re-stamping it with its own pid, the claim names no USABLE pid. Applying the pid rule
// there would read the launcher as dead and start a SECOND run. A claim that names a `unit` but no
// usable pid is therefore held live until its own `deadlineAt`: the unit's `RuntimeMaxSec` is the
// same `deadlineMs`, so it cannot outlive the claim, and once the driver re-stamps the claim with its
// own pid the pid rule governs again (a driver that dies is then reclaimed at once, long before the
// deadline). At most ONE producer still runs.
function claimIsLive(claim, now, isAlive) {
  if (!claim || typeof claim !== 'object') return false;
  const deadline = Date.parse(claim.deadlineAt);
  if (!Number.isFinite(deadline) || now >= deadline) return false;
  if (Number.isInteger(claim.pid) && claim.pid > 0) return (isAlive || state.pidIsAlive)(claim.pid, process.kill);
  // No usable pid yet: a durable-job unit owns the run for the whole claim deadline.
  return typeof claim.unit === 'string' && claim.unit.length > 0;
}

function readClaim(base) { return state.readJsonSafe(claimPath(base)); }

// The ONE writer of the claim, so the trigger and the driver never spell the shape differently.
function writeClaim(base, record) { return state.writeJsonAtomic(claimPath(base), record); }

// ASYNC removal on purpose (see the header): `state.writeJsonAtomic`/`readJson` are the only sync fs
// this module touches, both through `state`.
async function releaseClaim(base, pid) {
  const cur = readClaim(base);
  if (!cur || cur.pid !== pid) return false;
  try {
    await fs.promises.rm(claimPath(base), { force: true });
    return true;
  } catch (error) {
    /* expected: claim cleanup is best-effort — a leftover claim is reclaimed by its own deadline */
    return false;
  }
}

// ── history / back-off ────────────────────────────────────────────────────────────────────────

async function readHistory(base) {
  let text;
  try {
    text = await fs.promises.readFile(historyPath(base), 'utf8');
  } catch (error) {
    /* expected: no history yet — the producer has never run for this repo */
    return [];
  }
  const rows = [];
  for (const line of text.split('\n')) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      const parsed = JSON.parse(trimmed);
      if (parsed && typeof parsed === 'object') rows.push(parsed);
    } catch (error) {
      /* expected: a torn last line (a writer killed mid-append) is skipped, never fatal */
    }
  }
  return rows;
}

function lastRunFor(history, file, layout) {
  for (let i = history.length - 1; i >= 0; i -= 1) {
    const row = history[i];
    if (row && row.file === file && row.layout === layout) return row;
  }
  return null;
}

// ── the store: has a valid receipt already been produced for this (file, layout)? ─────────────

async function storeReceiptText(base, workdir, file, layout, lib = receiptLib()) {
  // No producer tooling in this runtime: the store cannot even be named, so read nothing (the caller
  // then treats the row as unsatisfied, exactly as before this module existed).
  if (!lib) return null;
  // `receiptPath` is the STORE-RELATIVE name (`<flat>.<layout>.json`): the driver copies the receipt
  // from the machine state store into this producer store under the same name, so one spelling resolves
  // in both. `workdir` is no longer part of the name.
  const rel = lib.receiptPath(file, layout);
  try {
    return await fs.promises.readFile(path.join(storeDir(base), rel), 'utf8');
  } catch (error) {
    /* expected: no store copy yet for this (file, layout) */
    return null;
  }
}

// The SAME reader the release fence applies at the tip (`receiptVerdict`'s range arm, `rev = tip`):
// the receipt's sha must be an ancestor of `tip` and the file untouched since. So a receipt the store
// holds is exactly one the sweep will accept — no second rule to drift. `lib` is injectable (test seam);
// null means no producer tooling, so nothing is satisfied.
async function satisfiedInStore({ base, workdir, tip, file, layout, run, lib = receiptLib() }) {
  if (!lib) return false;
  const text = await storeReceiptText(base, workdir, file, layout, lib);
  if (!text) return false;
  const verdict = lib.receiptVerdict({
    run: run || lib.defaultRun, cwd: workdir, receiptText: text, file, layout, mainTip: tip, rev: tip,
  });
  return verdict.ok === true;
}

// ── the worklist ──────────────────────────────────────────────────────────────────────────────

// `rows` are `{file, layout}` with `file` already a repo-relative tools path (the sweep resolves it
// with `quarantine-release-guard.js#rowToolsPath`, never re-spelling it here). Deduped in order.
// `lib` is the phase predicate's module, injectable (test seam) exactly like `receiptLib()`; null is
// the runtime-snapshot case (`quarantineLib()` found no `bin/`), where nothing is dropped.
function normalizeRows(rows, lib = quarantineLib()) {
  const seen = new Set();
  const out = [];
  for (const row of Array.isArray(rows) ? rows : []) {
    if (!row || typeof row.file !== 'string' || !row.file) continue;
    // A `phase:<name>` row quarantines a LINT PHASE, not a test file, so there is no
    // whole-file pass for the producer to run -- drop it here so no producer run is ever spawned for one.
    // The guard already keeps phase rows off this list; this is the defensive second layer.
    if (lib && lib.isPhaseFile(row.file)) continue;
    const layout = row.layout === 'export' ? 'export' : 'tools';
    const key = `${row.file}\t${layout}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({ file: row.file, layout });
  }
  return out;
}

// ── the release-BUILD gate ─────────────────────────────────────────────────────────────

// The QUEUE-side half: `releaseExecute` must never BUILD (or enqueue) an automatic release
// commit for a row whose whole-file pass receipt is missing / stale / case-only / not-green at `tip`: the
// fence reads the receipt from the release commit's OWN message, so a commit with zero trailers is one the
// fence refuses -- and for an AUTOMATIC release (`submittedBy.session: null`) no session exists to ever
// produce the receipt, so the hold can never clear.
//
// The validation is the GUARD's own (`guard.receiptsFromStore` -> `tools/whole-file-pass-receipt.js
// #receiptVerdict`), and the skips mirror the fence's own reader (`wholeFileReceiptFindings`), so the sweep
// and the fence can never disagree: an expired row, a `phase:<name>` row, a row whose file the release tree
// no longer carries (a deleted test), and a non-tools (per-destination) ledger row need no tools receipt.
// `guard`, `lib` (the receipt module) and `phaseLib` are injectable (test seams); `guard` null, or a null
// `receiptStore`, verifies nothing, so NOTHING is releasable -- the safe direction (never build unproven).
function partitionByReceipt({
  guard, run, cwd, ledger, candidates, tip, receiptStore, now = new Date(),
  lib = receiptLib(), phaseLib = quarantineLib(),
} = {}) {
  const rows = Array.isArray(candidates) ? candidates : [];
  const releasable = [];
  const missing = [];
  // No guard: nothing can be verified, so NOTHING is releasable -- never build an unproven release. The
  // row's tools path is unknown without the guard, so it is reported without one (the caller then skips
  // the producer trigger for it).
  if (!guard) return { releasable, missing: rows.map((entry) => ({ file: entry.file, test: entry.test })) };
  const toolsLedger = guard.isToolsLedgerPath(ledger);
  const ossRouted = toolsLedger ? guard.makeOssRouted({ repoRoot: cwd }) : null;
  for (const entry of rows) {
    // A per-destination ledger releases on its own export streak: `filterReleaseCandidates` keeps such a
    // row on its V proof alone, and no tools receipt has ever been required of it.
    if (!toolsLedger) { releasable.push(entry); continue; }
    if (guard.isExpiredEntry(entry, now)) { releasable.push(entry); continue; } // expiry is not a release
    // A `phase:<name>` row quarantines a LINT PHASE, not a test file, so it has no whole-file pass.
    if (phaseLib && phaseLib.isPhaseFile(entry.file)) { releasable.push(entry); continue; }
    const tools = guard.rowToolsPath(ledger, entry);
    // A row whose file the release tree does not carry (its test was deleted) has no pass to prove.
    if (lib && !lib.blobAt(run, cwd, tip, tools)) { releasable.push(entry); continue; }
    const layouts = ['tools'];
    if (ossRouted && ossRouted(tools)) layouts.push('export');
    const folded = receiptStore
      ? guard.receiptsFromStore({ receiptStore, cwd, tip, findings: layouts.map((layout) => ({ tools, layout })), run })
      : null;
    if (folded) { entry.receipts = folded; releasable.push(entry); continue; }
    missing.push({ file: entry.file, test: entry.test, tools, layout: layouts[0] });
  }
  return { releasable, missing };
}

// The sweep's ONE call: drop every `candidates` row with no verifying receipt, report each as a
// `receipt_missing` hold (`skipped`) and name it for the producer trigger (`missingReceipts`, asked
// for ONCE per sweep), then return the rows a release commit may be built for. Never throws.
function requireWholeFileReceipts({ guard, run, cwd, ledger, candidates, tip, receiptStore, skipped, missingReceipts, lib, phaseLib, now } = {}) {
  const { releasable, missing } = partitionByReceipt({ guard, run, cwd, ledger, candidates, tip, receiptStore, lib, phaseLib, now });
  for (const row of missing) {
    if (Array.isArray(skipped)) skipped.push({ ledger, skipped: 'receipt_missing', file: row.file, test: row.test });
    if (Array.isArray(missingReceipts) && row.tools) missingReceipts.push({ ledger, file: row.tools, layout: row.layout });
  }
  if (missing.length) {
    console.error(`[auto-quarantine] release held (receipt_missing): ${missing.length} row(s) have no whole-file pass receipt at ${tip} -- ${missing.map((row) => `${row.file} :: ${row.test}`).join(', ')}`);
  }
  return releasable;
}

// ── the spawn (lazy: `bin/` is outside the create-memda payload) ───────────────────────────────

function defaultSpawn(opts, load = driverModule) {
  // Reached on first use, exactly as `repoLayout()` above reaches `tools/lib-repo-layout` — a runtime
  // snapshot without the repo-root `bin/` gets null from `driverModule()`, so this returns null and
  // `request` reports `unavailable` (the sweep then simply holds the row, as it did before this
  // module existed).
  const mod = load();
  return mod ? mod.spawnDetached(opts) : null;
}

/**
 * Ask for receipts to be produced for the usable rows of `rows`, without blocking.
 *
 * ONE launch now drains EVERY usable row, serially, instead of one row per sweep.
 * `request` classifies the worklist exactly as the old single-row selection did -- store-satisfied rows
 * and rows inside their red/not_run back-off are skipped -- and hands the ORDERED remainder to ONE
 * detached driver run as `<base>/worklist.json`. The driver loops over it one file at a time and stops
 * when its deadline is near (remaining rows wait for the next sweep).
 *
 * The launch is a `tools/durable-job.js` transient unit (its own cgroup), so the
 * claim records the spawned UNIT as well as any pid — see `claimIsLive`.
 *
 * @param {{workdir?: string, root?: string, tip?: string, rows?: object[], spawn?: Function,
 *          now?: Function, deadlineMs?: number, run?: Function, isAlive?: Function}} input
 * @returns {Promise<{started: boolean, reason?: string, file?: string, layout?: string, count?: number,
 *                    pid?: number|null, unit?: string|null, logPath?: string|null, satisfied?: number}>}
 */
async function request({ workdir, root, tip, rows, spawn, driver = driverModule, now = () => Date.now(), deadlineMs = DEADLINE_MS, run, isAlive } = {}) {
  if (!workdir || !tip) return { started: false, reason: 'invalid_input' };
  // No producer tooling in this runtime (`bin/` is outside the create-memda public payload, so both
  // loaders above return null): nothing can be spawned and no store can be read, so say so plainly and
  // spawn nothing. `produceReceipts` (auto-quarantine.js) logs this and the swept row simply stays held
  // as `receipt_missing`, exactly as it was before this module existed. `driver` is injectable so a unit
  // test can drive the absent-tooling path without uninstalling `bin/`.
  if (!spawn && !driver()) return { started: false, reason: 'unavailable', skipped: 'unavailable' };
  const landingRoot = root || state.landingDir(workdir);
  const base = producerRoot(landingRoot);
  const work = normalizeRows(rows);
  if (!work.length) return { started: false, reason: 'nothing_to_do' };

  // Classify the WHOLE worklist in order: rows already satisfied in the store, and rows inside
  // their back-off window, are skipped EXACTLY as the old first-usable-row selection skipped them; every
  // other row joins the ordered `usable` list the driver drains.
  const history = await readHistory(base);
  const usable = [];
  let backingOff = null;
  let satisfied = 0;
  for (const item of work) {
    // eslint-disable-next-line no-await-in-loop
    if (await satisfiedInStore({ base, workdir, tip, file: item.file, layout: item.layout, run })) {
      satisfied += 1;
      continue;
    }
    const last = lastRunFor(history, item.file, item.layout);
    const at = last ? Date.parse(last.at) : NaN;
    if (last && last.verdict !== 'green' && Number.isFinite(at) && at <= now() && now() - at < backoffMsFor(last.verdict)) {
      if (!backingOff) backingOff = { file: item.file, layout: item.layout, logPath: last.logPath || null, at: last.at };
      continue;
    }
    usable.push(item);
  }
  if (!usable.length) {
    if (backingOff) return { started: false, reason: 'backing_off', satisfied, ...backingOff };
    return { started: false, reason: 'satisfied', satisfied };
  }

  const spawnFn = spawn || defaultSpawn;
  const first = usable[0];
  const worklist = worklistPath(base);

  // The claim is taken under one named cross-process mutex so the check, the WORKLIST WRITE, the SPAWN
  // and the claim write are atomic: two runners racing here cannot both spawn (the same fix as the verifier claim,
  // same shape).
  //
  // SPAWN FIRST, then write the claim with the SPAWNED child's identity. `request` runs in the
  // landing runner's drain loop, so writing the RUNNER's pid here left a window: if the runner died
  // before the driver re-stamped the claim with its own pid, the next sweep would read a dead pid and
  // could start a SECOND run on the same worktree. The launch is a durable-job unit, so the claim
  // records the UNIT as well as any pid the launcher reported — `claimIsLive` holds a unit-only claim
  // live until its deadline, which closes the launcher-to-driver handoff window under systemd (where
  // the launcher's pid is already gone by the time the driver starts).
  const startedAt = now();
  let claim;
  try {
    claim = state.withMutex(base, () => {
      const current = readClaim(base);
      if (claimIsLive(current, now(), isAlive)) return { held: current };

      let res;
      try {
        // The worklist the driver drains: written BEFORE the spawn so the child always finds it. Its
        // write failure is a spawn failure (nothing owns the run), so the next sweep may retry.
        state.writeJsonAtomic(worklist, { contract: 1, tip, rows: usable });
        res = spawnFn({
          base, workdir, tip, rows: usable, worklist, file: first.file, layout: first.layout,
          claim: claimPath(base), store: storeDir(base), deadlineMs, now,
        }) || {};
      } catch (error) {
        // Write NO claim: nothing was spawned, so nothing owns the run — the next sweep may retry.
        return { spawnFailed: true, error: error && error.message ? error.message : String(error) };
      }
      const pid = Number.isInteger(res.pid) && res.pid > 0 ? res.pid : null;
      const unit = typeof res.unit === 'string' && res.unit ? res.unit : null;
      if (pid === null && unit === null) {
        // Neither a pid nor a unit — nothing owns the run, so a claim naming one would be a lie.
        return { spawnFailed: true, error: res.error || 'spawn returned no pid or unit' };
      }
      state.writeJsonAtomic(claimPath(base), {
        contract: 1,
        pid,
        unit,
        file: first.file,
        layout: first.layout,
        tip,
        startedAt: new Date(startedAt).toISOString(),
        deadlineAt: new Date(startedAt + deadlineMs).toISOString(),
      });
      return { written: true, res };
    }, { name: MUTEX_NAME });
  } catch (error) {
    // HANDLE: another process holds the mutex through its own acquire — not an error for a sweep.
    if (error && error.code === 'mutex_timeout') return { started: false, reason: 'busy', satisfied };
    throw error; // RETHROW: a real failure (bad permissions) is not this sweep's to swallow
  }
  if (claim && claim.held) {
    const held = claim.held;
    return {
      started: false, reason: 'running', satisfied, file: held.file || null, layout: held.layout || null, pid: held.pid || null,
    };
  }
  if (claim && claim.spawnFailed) {
    return { started: false, reason: 'spawn_failed', error: claim.error, satisfied };
  }

  const res = (claim && claim.res) || {};
  return {
    started: true, file: first.file, layout: first.layout, count: usable.length,
    pid: res.pid || null, unit: res.unit || null, logPath: res.logPath || null, satisfied,
  };
}

module.exports = {
  DIRNAME,
  MUTEX_NAME,
  DEADLINE_MS,
  BACKOFF_MS,
  NOT_RUN_BACKOFF_MS,
  backoffMsFor,
  producerRoot,
  claimPath,
  storeDir,
  worktreeDir,
  logsDir,
  historyPath,
  worklistPath,
  claimIsLive,
  receiptLib,
  driverModule,
  quarantineLib,
  defaultSpawn,
  readClaim,
  writeClaim,
  releaseClaim,
  readHistory,
  lastRunFor,
  satisfiedInStore,
  normalizeRows,
  partitionByReceipt,
  requireWholeFileReceipts,
  request,
};
