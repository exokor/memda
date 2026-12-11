'use strict';

/**
 * Garbage
 * collection for the box-side agent-bundle store (lib/agent-bundle/store.js).
 *
 * EVENT-DRIVEN, never a timer (stabilization lint + bin/deadline-lint.js: no new
 * `setTimeout`/`setInterval` in lib code). The store only ever grows at two moments — a boot, and a
 * manifest PUT that materialized a tree — so those are exactly the two moments that schedule a sweep
 * (`scheduleCollectGarbage`). A sweep is single-flight: concurrent triggers share one run, and a
 * trigger that lands while a run is in flight is absorbed by it rather than queued.
 *
 * What a sweep does, in order:
 *   1. sessions/<id>.json for a session the box's own session table no longer has → removed.
 *      `sessionExists` is INJECTED (server.js wires it to the DB read) so this module owns no notion
 *      of "a session"; a throw or an unreadable record KEEPS the record and REPORTs — a sweep never
 *      deletes on uncertainty.
 *   2. referenced trees = every `hubs/*.json` pointer's treeHash ∪ every surviving session record's
 *      createdTreeHash ∪ every hex the injected `liveTreeHexes()` names.
 *   3. trees/<hex> is removed only when it is BOTH unreferenced AND older than `treeMaxAgeMs`.
 *      Trees are read-only (dirs 0555, files 0444/0555), so removal reuses store.js's
 *      `removeTree`, which chmods the directory tree writable first.
 *
 * A tree can also be
 * referenced by a PROCESS rather than by a record. A session whose RUNNING process was spawned onto
 * tree A keeps that tree's skills directory loaded (Claude Code watches it), and the hub's pointer
 * moved to tree B in the meantime — so A is alias-free by pointer and record alike, and the 7-day
 * ceiling alone would delete the directory out from under a live process (Claude Code drops the
 * removed skills from the picker). `liveTreeHexes()` is the injected answer to "which trees do live
 * processes hold right now"; server.js wires it to the live session map's `agentBundleTreeHash`
 * stamps. It defaults to `() => []`, so a caller with no session table keeps today's behaviour.
 *   4. abandoned temporaries — `trees/.tmp-*` directories (an interrupted materialization) and blob
 *      temp files written next to their final path — are removed once older than `tempGraceMs`.
 *   5. blobs nobody references any more, older than `blobGraceMs` (a younger one may belong to a
 *      push in flight), and the `blobs/<hh>/` shard directory once it is empty AND no blob write
 *      holds it (`shardWriteInFlight`, store.js — the writer owns its directory).
 *
 * The blob reference set is derived from the manifest COPIES store.js now keeps beside each tree
 * (`trees/<hex>.manifest.json`) rather than from a manifest the box would have to remember: the tree
 * directory itself is the truth, and a tree written before this change (no copy) is hashed file by file —
 * correct, just slower, and only ever for legacy trees.
 *
 * Every per-entry failure REPORTs through the injected `report(error)` sink and the sweep continues;
 * an ENOENT race (another sweep, or a concurrent request) is expected and silent.
 */

const crypto = require('crypto');
const fsp = require('fs/promises');
const path = require('path');

const { storeRoot, removeTree, shardWriteInFlight } = require('./store');

/** An unreferenced tree older than this is gone; the constant is the default, the caller may override. */
const TREE_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;
/** An unreferenced blob younger than this may belong to a push whose manifest has not landed yet. */
const BLOB_GRACE_MS = 60 * 60 * 1000;
/** A temp file/tree younger than this may still be in use by the write that created it. */
const TEMP_GRACE_MS = 60 * 60 * 1000;

const HEX_RE = /^[0-9a-f]{64}$/;
const TREE_HASH_RE = /^sha256:([0-9a-f]{64})$/;
const MANIFEST_SUFFIX = '.manifest.json';
const TMP_PREFIX = '.tmp-';
const SESSION_SUFFIX = '.json';

/** REPORT sink: a throwing reporting backend must never abort a sweep (or be mistaken for a fault). */
function _report(report, error) {
  if (typeof report !== 'function') return;
  try {
    report(error);
  } catch {
    /* expected: the report sink is best-effort telemetry; its own failure is not a sweep failure */
  }
}

/** readdir, or [] when the directory does not exist yet (an empty/never-used store is not an error). */
async function _readdirOrEmpty(dir) {
  try {
    return await fsp.readdir(dir, { withFileTypes: true });
  } catch (error) {
    if (error && (error.code === 'ENOENT' || error.code === 'ENOTDIR')) {
      /* expected: the store (or this section of it) has never been written */
      return [];
    }
    throw error; // RETHROW: an unreadable store directory is a real fault the caller must REPORT
  }
}

async function _statOrNull(target) {
  try {
    return await fsp.stat(target);
  } catch (error) {
    if (error && (error.code === 'ENOENT' || error.code === 'ENOTDIR')) {
      /* expected: a concurrent sweep or request removed it between readdir and stat */
      return null;
    }
    throw error;
  }
}

/** A JSON object read, or null when the file is absent/torn (a torn pointer is missing information). */
async function _readJsonOrNull(target) {
  let text;
  try {
    text = await fsp.readFile(target, 'utf8');
  } catch (error) {
    if (error && (error.code === 'ENOENT' || error.code === 'ENOTDIR')) return null;
    throw error; // RETHROW: an unreadable record is a real fault, not "no record"
  }
  try {
    const parsed = JSON.parse(text);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : null;
  } catch {
    // expected: a torn/garbled record is a missing piece of information, never a reason to delete
    return null;
  }
}

async function _unlinkQuiet(target) {
  try {
    await fsp.unlink(target);
    return true;
  } catch (error) {
    if (error && (error.code === 'ENOENT' || error.code === 'ENOTDIR')) return false; /* expected: the race */
    throw error; // RETHROW: a genuine unlink fault has to reach the caller's REPORT
  }
}

/** `sha256:<hex>` (or a bare 64-hex) → `<hex>`; anything else is "no tree reference here". */
function _treeHex(value) {
  const raw = String(value == null ? '' : value).trim();
  const match = TREE_HASH_RE.exec(raw);
  if (match) return match[1];
  return HEX_RE.test(raw) ? raw : null;
}

function _isStale(stat, maxAgeMs, nowMs) {
  return nowMs - stat.mtimeMs > maxAgeMs;
}

function _emptyResult() {
  return { removedTrees: [], removedBlobs: 0, removedSessions: [], removedTemps: 0, keptTrees: 0 };
}

/**
 * Step 1: drop the session records whose session the box no longer has, and hand back
 * the survivors so step 2 can read their `createdTreeHash`.
 *
 * @returns {Promise<object[]>} the records that survived (the ones whose tree may still be referenced)
 */
async function _sweepSessions(root, sessionExists, result, report) {
  const dir = path.join(root, 'sessions');
  const survivors = [];
  const canCheck = typeof sessionExists === 'function';
  if (!canCheck) {
    // REPORT: without the injected truth we cannot tell "gone" from "unknown" — delete nothing.
    _report(report, new Error('agent-bundle-gc: sessionExists dependency missing; keeping every session record'));
  }
  for (const dirent of await _readdirOrEmpty(dir)) {
    if (!dirent.isFile() || !dirent.name.endsWith(SESSION_SUFFIX)) continue;
    const target = path.join(dir, dirent.name);
    const id = dirent.name.slice(0, -SESSION_SUFFIX.length);
    let record;
    try {
      record = await _readJsonOrNull(target);
    } catch (error) {
      // REPORT: an unreadable record is uncertainty, and uncertainty never deletes.
      _report(report, error);
      continue;
    }
    if (!record) {
      // REPORT: torn/foreign JSON is kept for the same reason — we cannot prove the session is gone.
      // It contributes no tree reference (there is none to read), which costs nothing: a spawn reads
      // the hub's CURRENT pointer, never this record's create-time hash.
      _report(report, new Error(`agent-bundle-gc: unusable session record ${dirent.name}`));
      continue;
    }
    let exists = true;
    if (canCheck) {
      try {
        exists = Boolean(await sessionExists(id));
      } catch (error) {
        // REPORT: a failed existence check keeps the record (never delete on uncertainty).
        _report(report, error);
        exists = true;
      }
    }
    if (exists) {
      survivors.push(record);
      continue;
    }
    try {
      await fsp.unlink(target);
      result.removedSessions.push(id);
    } catch (error) {
      if (error && error.code === 'ENOENT') continue; /* expected: another sweep won the race */
      // REPORT: a failed removal is retried by the next sweep; it must not abort this one.
      _report(report, error);
    }
  }
  return survivors;
}

/** Step 2: the trees a live pointer, a surviving session record, or a LIVE PROCESS still names. */
async function _referencedTrees(root, sessionRecords, report, liveTreeHexes) {
  const referenced = new Set();
  const hubsDir = path.join(root, 'hubs');
  for (const dirent of await _readdirOrEmpty(hubsDir)) {
    if (!dirent.isFile() || !dirent.name.endsWith('.json')) continue;
    let pointer;
    try {
      pointer = await _readJsonOrNull(path.join(hubsDir, dirent.name));
    } catch (error) {
      // REPORT: an unreadable hub pointer means we cannot prove its tree is unreferenced.
      _report(report, error);
      continue;
    }
    if (!pointer) continue;
    const hex = _treeHex(pointer.treeHash);
    if (hex) referenced.add(hex);
  }
  for (const record of sessionRecords) {
    const hex = _treeHex(record && record.createdTreeHash);
    if (hex) referenced.add(hex);
  }
  // A tree a live process is still holding is referenced, whatever the records say. Each entry
  // goes through the same normaliser as every other reference, so `'unknown'`, a bare name or a
  // malformed hash contributes nothing (an unusable entry is "no reference here", never a wildcard).
  const live = typeof liveTreeHexes === 'function' ? liveTreeHexes() : null;
  if (live) {
    for (const value of live) {
      const hex = _treeHex(value);
      if (hex) referenced.add(hex);
    }
  }
  return referenced;
}

/**
 * Step 3: remove the trees that are unreferenced AND older than the ceiling, and hand back
 * the ones that survive (their blobs are the referenced set).
 *
 * @returns {Promise<Array<{hex: string, dir: string}>>}
 */
async function _sweepTrees(root, referenced, { nowMs, treeMaxAgeMs }, result, report) {
  const treesDir = path.join(root, 'trees');
  const kept = [];
  for (const dirent of await _readdirOrEmpty(treesDir)) {
    if (!dirent.isDirectory()) continue; // trees/<hex>.manifest.json and blob temps live here too
    const hex = dirent.name;
    if (hex.startsWith(TMP_PREFIX) || hex.endsWith(MANIFEST_SUFFIX) || !HEX_RE.test(hex)) continue; // step 4's and not ours
    const dir = path.join(treesDir, hex);
    if (referenced.has(hex)) {
      kept.push({ hex, dir });
      continue;
    }
    let stat;
    try {
      stat = await _statOrNull(dir);
    } catch (error) {
      // REPORT: an unstat-able tree is kept by not being removed; the next sweep retries.
      _report(report, error);
      continue;
    }
    if (!stat) continue;
    if (!_isStale(stat, treeMaxAgeMs, nowMs)) {
      kept.push({ hex, dir });
      continue;
    }
    try {
      await removeTree(dir);
      await _unlinkQuiet(path.join(treesDir, `${hex}${MANIFEST_SUFFIX}`));
      result.removedTrees.push(hex);
    } catch (error) {
      if (error && error.code === 'ENOENT') continue; /* expected: another sweep removed it first */
      // REPORT: a failed removal leaves the tree for the next sweep; the run continues.
      _report(report, error);
      kept.push({ hex, dir });
    }
  }
  result.keptTrees = kept.length;
  return kept;
}

/**
 * Step 4: abandoned temporaries — `trees/` entries whose name starts with a dot (`.tmp-<hex>-<random>`
 * materialization directories, and the atomic-write temp of a manifest copy) and blob temp files
 * (`blobs/<hh>/.<hex>.tmp-<pid>-<random>`, store.js's `putBlob` naming).
 */
async function _sweepTemps(root, { nowMs, tempGraceMs }, result, report) {
  const treesDir = path.join(root, 'trees');
  for (const dirent of await _readdirOrEmpty(treesDir)) {
    if (!dirent.name.startsWith('.')) continue;
    await _removeTemp(path.join(treesDir, dirent.name), dirent, { nowMs, tempGraceMs }, result, report);
  }
  const blobsDir = path.join(root, 'blobs');
  for (const shard of await _readdirOrEmpty(blobsDir)) {
    if (!shard.isDirectory()) continue;
    const shardDir = path.join(blobsDir, shard.name);
    for (const dirent of await _readdirOrEmpty(shardDir)) {
      if (!dirent.name.startsWith('.')) continue; // a real blob is a bare 64-hex name
      await _removeTemp(path.join(shardDir, dirent.name), dirent, { nowMs, tempGraceMs }, result, report);
    }
  }
}

async function _removeTemp(target, dirent, { nowMs, tempGraceMs }, result, report) {
  let stat;
  try {
    stat = await _statOrNull(target);
  } catch (error) {
    // REPORT: an unstat-able temp is left alone; the next sweep retries.
    _report(report, error);
    return;
  }
  if (!stat) return;
  if (!_isStale(stat, tempGraceMs, nowMs)) return;
  try {
    if (dirent.isDirectory()) await removeTree(target);
    else await fsp.unlink(target);
    result.removedTemps += 1;
  } catch (error) {
    if (error && error.code === 'ENOENT') return; /* expected: a concurrent sweep or write consumed it */
    // REPORT: a failed temp removal is retried by the next sweep.
    _report(report, error);
  }
}

/** The blob hexes a legacy tree (materialized before manifest copies existed) actually holds. */
async function _hashTreeFiles(dir) {
  const digests = new Set();
  const stack = [dir];
  while (stack.length) {
    const current = stack.pop();
    let dirents;
    try {
      dirents = await fsp.readdir(current, { withFileTypes: true });
    } catch (error) {
      if (error && error.code === 'ENOENT') continue; /* expected: removed under us mid-walk */
      throw error;
    }
    for (const dirent of dirents) {
      const target = path.join(current, dirent.name);
      if (dirent.isDirectory()) {
        stack.push(target);
        continue;
      }
      if (!dirent.isFile()) continue;
      try {
        digests.add(crypto.createHash('sha256').update(await fsp.readFile(target)).digest('hex'));
      } catch (error) {
        if (error && error.code === 'ENOENT') continue; /* expected: removed under us mid-walk */
        throw error;
      }
    }
  }
  return digests;
}

/**
 * Step 5's input: every blob hex a KEPT tree still needs. `trees/<hex>.manifest.json` is authoritative
 * when present; a legacy tree without one is hashed instead. An unreadable/unhashable kept tree makes
 * the set INCOMPLETE, and an incomplete set means "remove no blobs at all" — never a guess.
 *
 * @returns {Promise<{blobs: Set<string>, complete: boolean}>}
 */
async function _referencedBlobs(treesDir, keptTrees, report) {
  const blobs = new Set();
  let complete = true;
  for (const { hex, dir } of keptTrees) {
    let entries = null;
    try {
      const copy = await _readJsonOrNull(path.join(treesDir, `${hex}${MANIFEST_SUFFIX}`));
      if (copy && copy.schema === 1 && Array.isArray(copy.entries)) entries = copy.entries;
    } catch (error) {
      // REPORT: an unreadable copy is not fatal — the tree directory yields the same hashes below.
      _report(report, error);
    }
    if (entries) {
      for (const entry of entries) {
        const sha = String((entry && entry.sha256) || '');
        if (HEX_RE.test(sha)) blobs.add(sha);
      }
      continue;
    }
    try {
      for (const sha of await _hashTreeFiles(dir)) blobs.add(sha);
    } catch (error) {
      // REPORT: a legacy tree we cannot hash leaves the set incomplete — see the caller's guard.
      _report(report, error);
      complete = false;
    }
  }
  return { blobs, complete };
}

/** Step 5: unreferenced blobs past the grace, then the empty shard directory they leave behind. */
async function _sweepBlobs(root, referenced, { nowMs, blobGraceMs }, result, report) {
  const blobsDir = path.join(root, 'blobs');
  for (const shard of await _readdirOrEmpty(blobsDir)) {
    if (!shard.isDirectory()) continue;
    const shardDir = path.join(blobsDir, shard.name);
    for (const dirent of await _readdirOrEmpty(shardDir)) {
      if (!dirent.isFile() || dirent.name.startsWith('.')) continue; // dotfiles are step 4's temps
      if (referenced.has(dirent.name)) continue;
      const target = path.join(shardDir, dirent.name);
      let stat;
      try {
        stat = await _statOrNull(target);
      } catch (error) {
        // REPORT: an unstat-able blob is left alone; the next sweep retries.
        _report(report, error);
        continue;
      }
      if (!stat || !_isStale(stat, blobGraceMs, nowMs)) continue;
      try {
        await fsp.unlink(target);
        result.removedBlobs += 1;
      } catch (error) {
        if (error && error.code === 'ENOENT') continue; /* expected: another sweep or a store write */
        // REPORT: a failed blob removal is retried by the next sweep.
        _report(report, error);
      }
    }
    // The writer owns its directory: a shard a blob write is creating/using RIGHT NOW is never removed
    // (store.js `shardWriteInFlight`). An rmdir landing inside that write's mkdir->open window is what
    // answered a valid re-push with 500 (`agent_bundle_push_http_500`, flake), and under load
    // several passes land in one write — one per retry attempt — so no retry budget can absorb it. The
    // next sweep reaps the shard if it is still empty by then.
    if (shardWriteInFlight(shardDir)) continue;
    try {
      await fsp.rmdir(shardDir);
    } catch (error) {
      if (error && (error.code === 'ENOENT' || error.code === 'ENOTEMPTY' || error.code === 'EEXIST')) {
        /* expected: still holds a live blob, a young temp, or was just removed */
        continue;
      }
      // REPORT: an undeletable empty shard is litter, not a correctness problem.
      _report(report, error);
    }
  }
}

/**
 * One sweep of `<dataDir>/agent-bundles/`. Never rejects for a per-entry problem — every such failure
 * goes to `report` — but a caller that passes no `report` still gets a resolved result.
 *
 * @param {string} dataDir
 * @param {object} [options]
 * @param {(ctmSessionId: string) => Promise<boolean>} [options.sessionExists] the box's own truth
 * @param {() => Iterable<string>} [options.liveTreeHexes] the trees live PROCESSES still hold
 * @param {() => number} [options.now] injected clock (tests never sleep)
 * @param {number} [options.treeMaxAgeMs]
 * @param {number} [options.blobGraceMs]
 * @param {number} [options.tempGraceMs]
 * @param {(error: Error) => void} [options.report]
 * @returns {Promise<{removedTrees: string[], removedBlobs: number, removedSessions: string[], removedTemps: number, keptTrees: number}>}
 */
async function collectGarbage(dataDir, {
  sessionExists = null,
  liveTreeHexes = () => [],
  now = Date.now,
  treeMaxAgeMs = TREE_MAX_AGE_MS,
  blobGraceMs = BLOB_GRACE_MS,
  tempGraceMs = TEMP_GRACE_MS,
  report = null,
} = {}) {
  const root = storeRoot(dataDir);
  const result = _emptyResult();
  const nowMs = Number(now());
  const records = await _sweepSessions(root, sessionExists, result, report);
  const referencedTrees = await _referencedTrees(root, records, report, liveTreeHexes);
  const keptTrees = await _sweepTrees(root, referencedTrees, { nowMs, treeMaxAgeMs }, result, report);
  await _sweepTemps(root, { nowMs, tempGraceMs }, result, report);
  const { blobs, complete } = await _referencedBlobs(path.join(root, 'trees'), keptTrees, report);
  if (complete) {
    await _sweepBlobs(root, blobs, { nowMs, blobGraceMs }, result, report);
  } else {
    // REPORT: an incomplete reference set means any removal would be a guess — skip the blob pass.
    _report(report, new Error('agent-bundle-gc: blob reference set incomplete; skipped blob removal'));
  }
  return result;
}

let _inFlight = null;

/**
 * Single-flight trigger for the two event-driven call sites (boot, and a materializing manifest PUT).
 * A call while a sweep is running returns THAT sweep's promise; a call after it settles starts a new
 * one. Never rejects: the returned promise always resolves (faults reach `report`).
 *
 * `deps` is handed to `collectGarbage` verbatim, so `liveTreeHexes` rides through from the
 * caller exactly like `sessionExists` does — the two reference sources are both the caller's truth.
 *
 * Deliberately not `async` — an async wrapper would hand every caller a fresh promise and break the
 * "same promise" contract the single-flight test asserts.
 */
function scheduleCollectGarbage(dataDir, deps = {}) {
  if (_inFlight) return _inFlight;
  const run = Promise.resolve()
    .then(() => collectGarbage(dataDir, deps))
    .catch((error) => {
      // REPORT: a sweep that fails as a whole (not per entry) must not reject into a `void` caller.
      _report(deps && deps.report, error);
      return _emptyResult();
    });
  _inFlight = run;
  // `run` never rejects, so this settlement tail cannot itself create an unhandled rejection.
  run.then(
    () => { if (_inFlight === run) _inFlight = null; },
    () => { if (_inFlight === run) _inFlight = null; },
  );
  return run;
}

/** Test-only: drop the single-flight latch so each test observes its own run. */
function _resetGcForTests() {
  _inFlight = null;
}

module.exports = {
  collectGarbage,
  scheduleCollectGarbage,
  // The manifest copy store.js keeps beside each tree, and the temp-name shape this sweep
  // knows about — exported so the store test and the GC test assert against ONE definition.
  MANIFEST_SUFFIX,
  TMP_PREFIX,
  _resetGcForTests,
};
