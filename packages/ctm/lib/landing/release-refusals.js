'use strict';
// The
// RE-CUT MEMO.
//
// THE INCIDENT. Six of twelve queued jobs were copies of ONE auto-generated quarantine
// release (`land-quarantine-release/root-*`), each held `quarantine_release_unvalidated` on a single
// untraceable row (`tests/quarantine.json`: `tests/remote-shard-core.test.js :: (file)`). The release
// sweep had no in-flight check (the APPEND path did), so every sweep rebuilt the same release; and
// admission held the WHOLE job for the one row the fence had not proved.
//
// WHAT THIS FILE OWNS. The one fact that breaks that loop: WHICH rows admission refused, and at WHICH V.
// When a queue-owned release is re-cut (`quarantine-release-admission.js#refuseUnvalidated`), the
// refused rows are recorded here keyed by V. The next sweep (`auto-quarantine.js#releaseExecute`) drops
// any candidate this memo refuses at the CURRENT V — so the release is built WITHOUT the row it was cut
// for, instead of being rebuilt whole and refused again. The memo is worthless the moment V moves: a V
// change replaces the map (`recordRefusals`), and `isRefused` only fires for the V it was written at.
//
// It is a small, atomic, monotonic JSON file under the landing root — the same shape and the same writer
// (`state.js#writeJsonAtomic`, tmp + rename) every other landing state file uses. It is TELEMETRY-SHAPED
// state, never a decision on its own: the sweep reads it as one more exclusion beside the in-flight set,
// and a missing or corrupt file reads as "nothing refused", so a bad file can only ever make the sweep
// release MORE, never wedge it.
const path = require('node:path');
const state = require('./state');

// The file, under the landing root (`<root>/quarantine-release-refusals.json`), and its contract.
const FILE_REL = 'quarantine-release-refusals.json';
const CONTRACT = 1;

// `<landing root>/quarantine-release-refusals.json`.
function refusalsFile(root) {
  return path.join(root, FILE_REL);
}

// The memo's ONE row identity, spelled exactly as the file stores it: `<ledger>\t<file>\t<test>`. `key`
// is the caller's `file\tkey` spelling (`entryKey`), so the two join on one string.
function rowKey(ledger, key) {
  return `${ledger}\t${key}`;
}

// `{ v: <40-hex>|null, rows: { "<ledger>\t<file>\t<test>": { jobId, at } } }`.
//
// A MISSING file is `{ v: null, rows: {} }` — nothing has been refused, the ordinary empty answer. A
// CORRUPT file (bad JSON, unreadable, or the wrong shape) is reported with `console.error` and read the
// same empty way, never thrown: this reader is on the release sweep's hot path, and a broken memo must
// only make the sweep release MORE (rebuild the whole release), never wedge the queue.
function readRefusals(root) {
  const file = refusalsFile(root);
  let parsed;
  try {
    parsed = state.readJson(file);
  } catch (error) {
    console.error(`[release-refusals] unreadable memo ${file}: ${(error && error.message) || error} — treating as empty`);
    return { v: null, rows: {} };
  }
  if (parsed === null || parsed === undefined) return { v: null, rows: {} };
  if (typeof parsed !== 'object' || typeof parsed.v !== 'string' || !parsed.rows || typeof parsed.rows !== 'object' || Array.isArray(parsed.rows)) {
    console.error(`[release-refusals] malformed memo ${file} — treating as empty`);
    return { v: null, rows: {} };
  }
  return { v: parsed.v, rows: { ...parsed.rows } };
}

// Record the rows a re-cut refused, at V. ATOMIC (tmp + rename, `state.writeJsonAtomic`). A DIFFERENT
// `v` REPLACES the map: a refusal was measured against one V, and a memo from an older V says nothing
// about the current one. The same V merges, so two re-cuts at one V accumulate.
//
// `rows` are `[{ file, test }]` (the re-cut's refused identities); `ledger` is the one ledger they came
// from. Returns the file it wrote.
function recordRefusals(root, { v, ledger, rows = [], jobId = null, nowIso = null } = {}) {
  const at = typeof nowIso === 'function' ? nowIso() : (typeof nowIso === 'string' && nowIso ? nowIso : new Date().toISOString());
  const previous = readRefusals(root);
  const next = previous.v === v ? { ...previous.rows } : {};
  for (const row of Array.isArray(rows) ? rows : []) {
    if (!row || row.file === undefined || row.test === undefined) continue;
    next[rowKey(ledger, `${row.file}\t${row.test}`)] = { jobId: jobId === undefined ? null : jobId, at };
  }
  return state.writeJsonAtomic(refusalsFile(root), { contract: CONTRACT, v, rows: next });
}

// Is `(ledger, key)` refused at V? Pure: `memo` is `readRefusals`'s result, `v` the V being measured
// against (a null V never matches — an unproved fence has no memo), `key` the caller's `file\tkey`.
function isRefused(memo, v, ledger, key) {
  if (!memo || !v || memo.v !== v || !memo.rows) return false;
  return Boolean(memo.rows[rowKey(ledger, key)]);
}

// Moved here so auto-quarantine.js stays under the 1,500-line cap: the release twin of
// auto-quarantine's `inFlightQuarantineKeys` -- the `file\ttest` keys an ACTIVE release job of `ledger`
// will remove. `activeStates` is queue.ACTIVE_STATES (passed in, so this module keeps no queue edge).
function inFlightReleaseKeys(jobs, ledger, activeStates) {
  const keys = new Set();
  for (const job of Array.isArray(jobs) ? jobs : []) {
    const q = job && job.quarantineOf;
    if (!q || q.ledger !== ledger || q.release !== true || !activeStates.includes(job.state)) continue;
    for (const entry of Array.isArray(q.removed) ? q.removed : []) {
      if (entry && entry.file !== undefined && entry.test !== undefined) keys.add(`${entry.file}\t${entry.test}`);
    }
  }
  return keys;
}

// The sweep's two filters: single-flight (a row an in-flight release carries) and
// re-cut (a row admission refused at the CURRENT V). Each dropped row is logged and pushed to
// `skipped` in the sweep's own shape; returns the rows that may still be released.
function dropReleaseRows({ candidates, jobs, ledger, activeStates, memo, validated, skipped }) {
  const inFlight = inFlightReleaseKeys(jobs, ledger, activeStates);
  return candidates.filter((row) => {
    const key = `${row.file}\t${row.test}`;
    if (inFlight.has(key)) {
      console.error(`[auto-quarantine] release skipped (in_flight): ${row.file} :: ${row.test}`);
      skipped.push({ ledger, skipped: 'exists', file: row.file, test: row.test, pending: true });
      return false;
    }
    if (validated && isRefused(memo, validated, ledger, key)) {
      console.error(`[auto-quarantine] release skipped (refused_at_v): ${row.file} :: ${row.test}`);
      skipped.push({ ledger, skipped: 'refused_at_v', file: row.file, test: row.test, v: validated });
      return false;
    }
    return true;
  });
}

module.exports = {
  inFlightReleaseKeys,
  dropReleaseRows,
  FILE_REL,
  CONTRACT,
  refusalsFile,
  rowKey,
  readRefusals,
  recordRefusals,
  isRefused,
};
