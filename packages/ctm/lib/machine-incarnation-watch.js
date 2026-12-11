'use strict';

// The
// OBSERVER side of the incarnation hello. Every machine-link / hub-bridge hello now carries
// `incarnation` (this process, minted once) and `hostBootAt` (the host's boot instant). This module
// remembers the LAST value it saw for each machine and, on a CHANGE, classifies it:
//
//   no previous record, or the hello's fields are missing (an OLD peer)  -> record only, NO transition
//   |hostBootAt - prev.hostBootAt| > HOST_BOOT_SKEW_MS                    -> cause 'host-reboot'
//   same boot, changed incarnation, NO planned-restart hold               -> cause 'process-restart'
//   same boot, changed incarnation, a hold open (or ended within 5 s)     -> NO extra row (the hold owns it)
//   same incarnation                                                      -> nothing at all
//
// A classification writes ONE row through the EXISTING health-transition ledger
// (lib/machine-health-transitions.js `recordHealthTransition` — reused, never duplicated: from/to are
// both the machine's current health, cause the classification, detail the human phrase), and records
// `{incarnation, hostBootAt, at, lastEvent:{cause, at}}`. The map is persisted in
// `<dataDir>/machine-incarnations.json` (the repo's async atomic writer, temp file + rename, so a
// crash mid-write cannot leave a truncated file), READ once asynchronously on first use; a missing
// file is an empty map and a CORRUPT one is an empty map REPORTed once — never a throw into a socket
// handler. This module runs on the CTM main thread (the hello readers are socket handlers), so the
// load and the persist are BOTH off the main thread via fs/promises — a classic sync fs call here
// would be an unledgered main-thread sync-api the ratchet refuses.
//
// `recentRestart(id, nowMs)` is the READ the Situation notice uses: `{cause, at}` while the last
// classification is within RECENT_RESTART_NOTE_MS, else null. The notice then renders
// `up (rebooted HH:MMZ)` / `up (restarted HH:MMZ)`.
//
// Called fire-and-forget from BOTH hello readers: the box side (lib/hub-bridge-box.js `noteHello`,
// the hub's `hub-bridge-hello`) and the dialer side (lib/remote-machine-link/parts/01-configure.js
// `_onHello`, the box's machine-link `hello`). BOTH call it BEFORE the same hello ends a planned-restart
// hold, so the hold is still visible here and the planned case writes no extra row; the self-tracked
// 5 s window is the belt-and-suspenders for any caller that ends the hold first.

const fsp = require('node:fs/promises');
const path = require('node:path');
const { getDataDir } = require('./data-dir');
const { atomicWriteFile } = require('../atomic-write');
const { recordHealthTransition } = require('./machine-health-transitions');
const { createErrorSink } = require('./error-sink');
const { HOST_BOOT_SKEW_MS } = require('./process-incarnation');

/** How long the notice shows the `(rebooted|restarted HH:MMZ)` suffix after a classification. */
const RECENT_RESTART_NOTE_MS = 3_600_000;
/** A hold is treated as "just ended" for this long when the caller observes it already gone. */
const HOLD_RECENT_MS = 5_000;

const FILE_NAME = 'machine-incarnations.json';

/** REPORT sink for the persistence faults (a failed write must never reach a hello handler). */
const errorSink = createErrorSink({ name: 'machine-incarnation-watch' });

// Module state by design (like lib/machine-planned-restart.js): the map is what THIS process last
// saw. `null` until the first noteIncarnation/recentRestart; `_loading` is the ONE async read kicked
// off then. The public reads stay SYNCHRONOUS — they answer from the in-memory map, whose records
// this process writes as hellos arrive — so a caller never awaits; only the disk round-trip is async.
let _records = null;
let _loading = null;
let _corruptReported = false;
/** In-flight persists, so a test (via `_readyForTests`) can await the fire-and-forget writes. */
const _pendingWrites = new Set();

function _key(instanceId) {
  return String(instanceId == null ? '' : instanceId).trim().slice(0, 160);
}

function _filePath() {
  return path.join(getDataDir(), FILE_NAME);
}

function _reportCorrupt(deps, error) {
  if (_corruptReported) return; // REPORT once — a corrupt file read on every hello would flood the log
  _corruptReported = true;
  const message = `machine-incarnations.json unreadable, starting empty: ${error?.message || error}`;
  try {
    if (deps && typeof deps.report === 'function') deps.report(message);
    else errorSink.report('load', error);
  } catch {
    /* expected: a report-sink fault must never escape the lazy read */
  }
}

/** Lazily kick off the ONE async read and return the live map. The map is created empty
 *  synchronously (so the caller's own write lands), then filled from disk as missing keys only —
 *  never clobbering a record this process already wrote. A missing file (ENOENT) is an ordinary
 *  empty map, a corrupt one is an empty map REPORTed once. Never throws. */
function _load(deps) {
  if (!_records) {
    _records = new Map();
    _loading = _readFromDisk(_records, deps);
  }
  return _records;
}

/** The async half of `_load`: read, parse and merge the persisted map. Never rejects (a read/parse
 *  fault whose code is not ENOENT is REPORTed once and read as empty). */
async function _readFromDisk(records, deps) {
  let raw;
  try {
    raw = await fsp.readFile(_filePath(), 'utf8');
  } catch (error) {
    if (error && error.code !== 'ENOENT') _reportCorrupt(deps, error);
    return;
  }
  let parsed = null;
  try {
    parsed = JSON.parse(raw);
  } catch (error) {
    _reportCorrupt(deps, error);
    return;
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    _reportCorrupt(deps, new Error('root is not an object'));
    return;
  }
  for (const [id, record] of Object.entries(parsed)) {
    // Only MISSING keys: a value this process already wrote is newer than the file it read.
    if (record && typeof record === 'object' && !Array.isArray(record) && !records.has(String(id))) {
      records.set(String(id), record);
    }
  }
}

/** Async atomic persist (temp file + rename). Fire-and-forget: a write fault is REPORTed, never
 *  thrown. Waits for the initial read first so a hello that lands before the boot read resolves can
 *  never overwrite the file with a map that is missing the records the read would have supplied. */
function _persist() {
  const write = (async () => {
    try {
      if (_loading) await _loading;
      await fsp.mkdir(getDataDir(), { recursive: true });
      await atomicWriteFile(_filePath(), `${JSON.stringify(Object.fromEntries(_records))}\n`);
    } catch (error) {
      errorSink.report('persist', error);
    }
  })();
  _pendingWrites.add(write);
  void write.then(() => _pendingWrites.delete(write), () => _pendingWrites.delete(write));
}

/** The clock the classification and the record are stamped with: `deps.now` (function or number) or
 *  the real clock — the same convention lib/machine-planned-restart.js uses. */
function _now(deps) {
  const value = typeof deps?.now === 'function' ? deps.now() : deps?.now;
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? n : Date.now();
}

function _hostBootOf(fields) {
  const n = Number(fields && fields.hostBootAt);
  return Number.isFinite(n) && n > 0 ? n : null;
}

function _incarnationOf(fields) {
  const value = fields && fields.incarnation;
  return typeof value === 'string' && value ? value : '';
}

/** Is a planned-restart hold open for this id right now? Injected seam, else the real store. A
 *  hold-read fault degrades to "no hold", never to a throw on the hello path. */
function _holdOpen(deps, id) {
  try {
    const holdFor = typeof deps?.holdFor === 'function' ? deps.holdFor : require('./machine-planned-restart').holdFor;
    return !!holdFor(id);
  } catch {
    return false; /* expected: a hold-read fault must not fail the classification */
  }
}

/** The machine's current health (from/to of the ledger row; the hello is proof of life, so the
 *  default is 'reachable'). Injected seam; a fault falls back to 'reachable'. */
function _healthOf(deps, id) {
  try {
    if (typeof deps?.healthFor === 'function') {
      const value = String(deps.healthFor(id) || '').trim();
      return value || 'reachable';
    }
  } catch {
    /* expected: a health-read fault falls back to the hello's own verdict */
  }
  return 'reachable';
}

/** `HH:MMZ` — the same stamp lib/situation-notice.js `_clock` renders, kept local so this leaf pulls
 *  no display module in. */
function _pad(n) { return String(n).padStart(2, '0'); }
function _clock(ms) {
  const d = new Date(Number(ms) || 0);
  return `${_pad(d.getUTCHours())}:${_pad(d.getUTCMinutes())}Z`;
}

function _detailFor(cause, hostBootAt, incarnation) {
  return cause === 'host-reboot'
    ? `rebooted (host boot ${_clock(hostBootAt)})`
    : `restarted (new process ${incarnation})`;
}

function _writeRecord(deps, id, record) {
  _load(deps).set(id, record);
  _persist();
}

/**
 * Classify one hello's incarnation fields against the last record for `instanceId`.
 *
 * @param {string} instanceId the machine the hello came from
 * @param {{incarnation?:string, hostBootAt?:number}} fields the hello's fields (missing on an old peer)
 * @param {{now?, holdFor?, healthFor?, healthTransitions?, report?}} [deps]
 * @returns {{cause:string, at:number}|null} the classification, or null (record-only / nothing / missing)
 */
function noteIncarnation(instanceId, fields, deps = {}) {
  const id = _key(instanceId);
  if (!id) return null;
  const incarnation = _incarnationOf(fields);
  const hostBootAt = _hostBootOf(fields);
  const now = _now(deps);
  const records = _load(deps);
  const prev = records.get(id) || null;

  // An OLD peer (or a partial hello) names no fields: record the fact once, but never classify and
  // never clobber a good record (a later real hello must still compare against the last real one).
  if (!incarnation || hostBootAt === null) {
    if (!prev) _writeRecord(deps, id, { incarnation, hostBootAt, at: now, lastEvent: null, holdAt: 0 });
    return null;
  }

  // First sight of a peer that carries the fields: record it, classify nothing (nothing to compare).
  if (!prev) {
    _writeRecord(deps, id, { incarnation, hostBootAt, at: now, lastEvent: null, holdAt: 0 });
    return null;
  }

  // Same process as last time: nothing happened and nothing is written ("same incarnation -> nothing").
  if (prev.incarnation === incarnation) return null;

  const prevBoot = Number(prev.hostBootAt);
  let cause = null;
  let nextHoldAt = 0;
  if (Number.isFinite(prevBoot) && Math.abs(hostBootAt - prevBoot) > HOST_BOOT_SKEW_MS) {
    cause = 'host-reboot';
  } else {
    const heldNow = _holdOpen(deps, id);
    const heldRecently = Number(prev.holdAt) > 0 && now - Number(prev.holdAt) <= HOLD_RECENT_MS;
    if (heldNow || heldRecently) {
      // A PLANNED restart: the notice already told the story. Record the new incarnation but write
      // no extra ledger row and no recent-restart event.
      _writeRecord(deps, id, { incarnation, hostBootAt, at: now, lastEvent: null, holdAt: heldNow ? now : Number(prev.holdAt) || 0 });
      return null;
    }
    cause = 'process-restart';
  }

  const health = _healthOf(deps, id);
  recordHealthTransition(deps, id, health, health, _detailFor(cause, hostBootAt, incarnation), now, cause);
  _writeRecord(deps, id, { incarnation, hostBootAt, at: now, lastEvent: { cause, at: now }, holdAt: nextHoldAt });
  return { cause, at: now };
}

/**
 * The notice read: `{cause, at}` while the last classification for `instanceId` is within
 * RECENT_RESTART_NOTE_MS of `nowMs`, else null. Never throws (an unreadable store is null).
 */
function recentRestart(instanceId, nowMs) {
  const id = _key(instanceId);
  if (!id) return null;
  let record = null;
  try {
    record = _load({}).get(id) || null;
  } catch {
    return null; /* expected: the caller renders `up` with no suffix on a store fault */
  }
  const event = record && record.lastEvent;
  if (!event || typeof event.cause !== 'string' || !event.cause) return null;
  const at = Number(event.at);
  const now = Number(nowMs);
  const current = Number.isFinite(now) && now > 0 ? now : Date.now();
  if (!Number.isFinite(at) || current - at > RECENT_RESTART_NOTE_MS) return null;
  return { cause: event.cause, at };
}

/**
 * The LAST incarnation this
 * process recorded for `instanceId` (from `noteIncarnation`), or '' when nothing was ever recorded or
 * the store is unreadable. This is the FALLBACK lib/machine-planned-restart.js#notePlannedRestart
 * reads when its caller has no hello incarnation to hand (the dialer side reads the box's hello here
 * through lib/remote-machine-link-helpers.js), so a hold entered against an OBSERVED incarnation can
 * still tell the announcing process apart from a NEW one. Never throws.
 */
function lastIncarnation(instanceId) {
  const id = _key(instanceId);
  if (!id) return '';
  try {
    return _incarnationOf(_load({}).get(id) || null);
  } catch {
    return ''; /* expected: an unreadable store reads as "no incarnation known" (old behaviour) */
  }
}

/** Test seam: drop the in-memory map so the next call re-reads the CURRENT data dir. */
function _resetForTests() {
  _records = null;
  _loading = null;
  _corruptReported = false;
}

/** Test seam: force the boot read (if not started) and await it plus every in-flight persist, so a
 *  test can assert the on-disk file deterministically. Never part of the production API. */
async function _readyForTests(deps = {}) {
  _load(deps);
  if (_loading) await _loading;
  await Promise.all([..._pendingWrites]);
}

module.exports = {
  RECENT_RESTART_NOTE_MS,
  HOLD_RECENT_MS,
  HOST_BOOT_SKEW_MS,
  noteIncarnation,
  lastIncarnation,
  recentRestart,
  _resetForTests,
  _readyForTests,
};
