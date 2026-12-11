'use strict';
// THE SEAM MODULE, and the one place the production wiring for the queue-owned retry lives.
//
// WHY IT IS ITS OWN FILE. The queue-owned retry's two seams (`lib/landing/queue-holds.js`'s
// `queueOwnedSeams`) are the fix-request writer and the "is this quarantined test still red?" reader.
// Neither may be `require`d from inside the queue's load graph: `fix-request.js` reaches EVERY file in
// it (`fix-request -> stats -> queue -> …`), so a static require of either from `queue.js`,
// `queue/init/01.js`, `queue-holds.js` or `queue-batches.js` closes a cycle that
// `lint/dependency-baseline.json` allows zero of. Nothing in the queue graph requires THIS file, so it
// may require both `./stats` and `./fix-request`, and the runner — which already requires the queue,
// stats and merge-first — hands the pair in with one line (`lib/landing/batch-runner/init/01.js`).
//
// THE RULE IT CARRIES. A quarantine job exists to hold `[skip]` entries that unstick main, so
// landing it for a test that PASSES NOW is a wrong landing, not a stale hold: `stillRed` answers
// `'red' | 'green' | 'unknown'` from the verifier's OWN records, and `releaseQueueOwned` releases only
// on `'red'`. `'unknown'` leaves the job held (never a green landing on unreadable evidence), and a
// process that never configures the seams keeps the pre-fix behaviour (release on the tip move).

const fs = require('fs');
const path = require('path');

const fixRequest = require('./fix-request');
const failureIdentity = require('./failure-identity');
const stats = require('./stats');
// The ONE lazy loader for the OSS export tooling (see its own header). `null` from it means
// "this runtime has no export tooling", never an error — `destLedgerRel` below reads it that way.
const ossSyncModules = require('./export-modules');

// The verdicts a gated verify row can carry, and the two fences that are NOT a gated run: the hold
// probe and the hold load run a NARROWER selection than the gate, so a row they write says nothing
// about a test they did not run (`lib/landing/strict-changed-base.js#NON_GATED_FENCES`,
// `lib/landing/fence-decision.js`). Everything else (`advance`, `advance_cached`, `advance_flaky`, a
// per-failure decision token) is a full gated run.
const GATED_VERDICTS = Object.freeze(['PASS', 'FAIL']);
const UNGATED_FENCES = Object.freeze(['hold_probe', 'hold_load']);

function isGatedVerifyRow(row) {
  if (!row || typeof row !== 'object') return false;
  if (row.event !== 'verify') return false;
  if (!GATED_VERDICTS.includes(row.verdict)) return false;
  return !UNGATED_FENCES.includes(row.fence);
}

// The metrics files, oldest name first (the name is the date, so this is chronological — the same
// iteration `stats.listMetricsFiles` makes, and `stats.metricsDir` is the same one directory).
//
// SYNC ON PURPOSE: `stillRed` is called from `releaseQueueOwned`, which runs INSIDE `state.withMutex`
// (`lib/landing/state.js:206`, not re-entrant), and an `await` there would hold the queue's one lock
// across a read. `lib/landing/` is exempt from `bin/main-thread-lint.js`'s sync-fs rule, and
// `lib/landing/eta.js#recentTrainSeconds` is the same reader in the same shape.
//
// `null` (not `[]`) means "this repository has never metered anything" — `metrics/` does not exist.
function metricsFiles(root) {
  const dir = stats.metricsDir(root);
  let names;
  try {
    names = fs.readdirSync(dir);
  } catch (error) {
    /* expected: nothing has ever been metered here, so landing/metrics/ does not exist — no rows, which
       the caller reads as "no newer evidence" (a red, i.e. release), never as an unreadable store */
    if (error && error.code === 'ENOENT') return null;
    throw error; // RETHROW: a metrics store this process cannot open at all is 'unknown', not 'no rows'
  }
  return names.filter((name) => name.endsWith('.jsonl')).sort().map((name) => path.join(dir, name));
}

// Every gated verify row in the store. A torn line is skipped, exactly as `stats.readMetrics` and
// `eta.js` skip one (the stream is append-only, so a killed process can leave a partial tail); a file
// that VANISHED between the listing and the read is skipped for the same reason; any other read error
// is rethrown for the caller to answer `'unknown'`.
function gatedVerifyRows(root) {
  const files = metricsFiles(root);
  if (!files) return [];
  const rows = [];
  for (const file of files) {
    let text;
    try {
      text = fs.readFileSync(file, 'utf8');
    } catch (error) {
      /* expected: a metrics file rotated away between the listing and this read — its rows are simply
         absent, and the files that are still there answer for themselves */
      if (error && error.code === 'ENOENT') continue;
      throw error; // RETHROW: unreadable evidence is 'unknown', never "no evidence"
    }
    for (const line of text.split('\n')) {
      if (!line.trim()) continue;
      let row;
      try {
        row = JSON.parse(line);
      } catch (error) {
        /* expected: a torn / partial trailing line (one JSON object per line, appended) */
        void error;
        continue;
      }
      if (isGatedVerifyRow(row)) rows.push(row);
    }
  }
  return rows;
}

function instantOf(value) {
  const ms = Date.parse(String(value === undefined || value === null ? '' : value));
  return Number.isFinite(ms) ? ms : null;
}

// The newest gated row whose `at` is strictly later than `sinceMs`. Ties (two rows in the same
// millisecond) resolve to the LAST one in write order, which is the one the store appended later. A
// row whose `at` cannot be read is not evidence of anything and is skipped.
function newestRowAfter(rows, sinceMs) {
  let newest = null;
  let newestMs = -Infinity;
  for (const row of rows) {
    const ms = instantOf(row.at);
    if (ms === null || ms <= sinceMs) continue;
    if (ms >= newestMs) {
      newestMs = ms;
      newest = row;
    }
  }
  return newest;
}

// The same file, printed two ways — one LOCAL copy of `lib/landing/triage.js#sameFile`'s rule (that
// module does not export it, and this file is outside the queue graph on purpose, not in it). The gate
// prints project-relative rows while a failure identity's key is repo-root-relative, so a whole-segment
// suffix either way is one file: `tests/x.test.js` and `packages/ctm/tests/x.test.js` agree.
function sameFile(left, right) {
  const clean = (value) => String(value === undefined || value === null ? '' : value).replace(/\\/g, '/').replace(/^\.\//, '');
  const a = clean(left);
  const b = clean(right);
  if (!a || !b) return false;
  return a === b || a.endsWith(`/${b}`) || b.endsWith(`/${a}`);
}

// The phases a row actually RAN, when it records them. Today's verify rows record none (`merge-first.js`
// writes `target/tip/verdict/seconds/base/identities/fence/…`), so the fallback below is what runs:
// use the recorded phases when the row has them, otherwise count any gated row.
function phasesThatRan(row) {
  const list = row && (row.phases || row.phasesRan);
  return Array.isArray(list) && list.length ? list.map(String) : null;
}

// The phase the verifier
// attributes an EXPORT-LAYOUT red to, and the destination whose ledger those reds live in
// (`auto-quarantine.js#ledgerFor`). The destination's ledger layout comes from the export's own module
// (the export's `ledgerRel`), reached LAZILY through the ONE shared loader —
// and the ONE place that story is told: the module lives under the repo-root `bin/`,
// outside the packed create-memda payload, so a runtime snapshot without it gets `null` and keeps
// today's behaviour (such a snapshot never runs the export-layout phase, so it can hold no
// export-layout entry).
const EXPORT_LAYOUT_PHASE = 'export-layout';
const EXPORT_LAYOUT_DEST = 'oss';
let destLedgerRelCache;
function destLedgerRel() {
  if (destLedgerRelCache !== undefined) return destLedgerRelCache;
  const destQuarantine = ossSyncModules.destQuarantine();
  let rel = null;
  if (destQuarantine) {
    try {
      rel = destQuarantine.ledgerRel(EXPORT_LAYOUT_DEST);
    } catch (error) {
      /* HANDLE: a destination id the export's own reader refuses — there is then no destination ledger,
         so no held entry can be an export-layout entry and every comparison below keeps the answer it
         gave before */
      if (!(error instanceof TypeError)) throw error;
      rel = null;
    }
  }
  destLedgerRelCache = rel;
  return rel;
}

/**
 * Does this row name `phase` among its FAILING identities? A `phase` identity is what the verifier mints
 * for an export-layout red: its log carries no `- <file>.test.js:` row (the phase prints
 * `export-layout: <tools> fails in the export layout as <mapped>`, never a runner row —
 * the export layout suite's runner), so `identitiesFromLog` has no test
 * identity to mint and the phase name is the only handle on the red. PURE.
 */
function rowNamesPhase(row, phase) {
  const identities = Array.isArray(row && row.identities) ? row.identities : [];
  for (const key of identities) {
    const identity = failureIdentity.parseIdentityKey(key);
    if (identity && identity.kind === 'phase' && identity.phase === phase) return true;
  }
  return false;
}

/**
 * Does this row name the entry as a FAILING TEST? A `lint`/`phase` identity is not a test file (the
 * ledger's own `test` field is the test; a lint command is not a path), and the identity's key is parsed
 * with the failure-identity module's own reader — never a second `split('\u0000')` here.
 *
 * An entry held in the PER-DESTINATION ledger (`ledger`) carries the DESTINATION path, while the
 * verifier's export-layout identity names only the phase — so the two can never meet through `sameFile`.
 * Such an entry is named by the row exactly when the row failed the `export-layout` phase, and without
 * this the held red would read as 'green', cancel the quarantine (`superseded_green`) and be rebuilt
 * under the next `-r<N>` ref while the destination stays unquarantined (the anti-dup loop).
 */
function rowNamesEntry(row, entry, ledger) {
  const identities = Array.isArray(row.identities) ? row.identities : [];
  for (const key of identities) {
    const identity = failureIdentity.parseIdentityKey(key);
    if (!identity || identity.kind !== 'test') continue;
    const ran = phasesThatRan(row);
    const phase = identity.phase === undefined || identity.phase === null ? '' : String(identity.phase);
    if (ran && !ran.includes(phase)) continue;
    if (sameFile(identity.key, entry && entry.file)) return true;
  }
  const destLedger = destLedgerRel();
  if (destLedger && ledger === destLedger) return rowNamesPhase(row, EXPORT_LAYOUT_PHASE);
  return false;
}

// The entries a quarantine job HOLDS: a release job (`quarantineOf.release === true`) removes entries
// rather than adding them and is exempt by definition (`lib/landing/auto-quarantine.js#buildReleaseRecord`).
function quarantineEntries(job) {
  const of = job && job.quarantineOf && typeof job.quarantineOf === 'object' ? job.quarantineOf : null;
  if (!of || of.release === true) return [];
  return Array.isArray(of.entries) ? of.entries.filter((entry) => entry && typeof entry === 'object') : [];
}

/**
 * Is the red this quarantine job records STILL RED? Read from the verifier's own metrics — never from
 * `.git/landing`, never from the worktree, never by re-running anything.
 *
 *   'red'     — the newest gated verify run at/after this job was queued still fails one of its
 *               entries, OR no gated run has happened since the evidence this job carries. Release it.
 *   'green'   — a gated run SINCE the job was queued passed, or failed only on tests it does not hold.
 *               The entry is not red any more: landing it would quarantine a test that passes.
 *   'unknown' — the metrics store could not be read. Never a green landing on unreadable evidence.
 *
 * PURE with respect to the repository: it reads `<root>/metrics` and nothing else.
 *
 * @param {string} root the landing root (`ctx.root`)
 * @param {object} job the queue job being released
 * @returns {'red'|'green'|'unknown'}
 */
function stillRed(root, job) {
  const entries = quarantineEntries(job);
  // Nothing it holds, so nothing this can prove: the caller's own rule (the tip moved) stands.
  if (!entries.length) return 'red';
  const timestamps = job && job.timestamps && typeof job.timestamps === 'object' ? job.timestamps : {};
  const since = instantOf(timestamps.queued);
  // Undatable evidence is not "newer" — the original red is still the newest thing known about it.
  if (since === null) return 'red';
  let rows;
  try {
    rows = gatedVerifyRows(root);
  } catch (error) {
    /* HANDLE: an unreadable metrics store cannot prove the entry green, so the answer is 'unknown' and
       the caller leaves the job held rather than landing a quarantine on evidence it could not read */
    void error;
    return 'unknown';
  }
  const newest = newestRowAfter(rows, since);
  // No gated run since the job was queued: the evidence the quarantine was built from is still the
  // newest word on it.
  if (!newest) return 'red';
  if (newest.verdict === 'PASS') return 'green';
  // The job's own ledger is what tells a per-destination (export-layout) row from a tools one —
  // its entries carry destination paths and are named by the `export-layout` phase identity.
  const heldLedger = job && job.quarantineOf && typeof job.quarantineOf === 'object' ? job.quarantineOf.ledger : null;
  return entries.some((entry) => rowNamesEntry(newest, entry, heldLedger)) ? 'red' : 'green';
}

/**
 * The production wiring: hand the queue's holds factory the real fix-request writer and `stillRed`
 * through the facade's own configuration point. Called ONCE, from the runner
 * (`lib/landing/batch-runner/init/01.js`), which is outside the queue graph — see this file's header.
 *
 * A facade with no configuration point is REPORTED on stderr and left alone (the seams stay unwired,
 * which is the pre-fix behaviour: release on the tip move, and the `queue_owned_fix_request_unwired`
 * metric instead of a lost escalation). Never fatal: a boot that threw here would break `bin/land.js`
 * for a wiring mistake.
 *
 * @param {object} queue the landing queue facade
 * @returns {boolean} whether the seams were handed in
 */
function configureQueueOwned(queue) {
  if (!queue || typeof queue.setQueueOwnedSeams !== 'function') {
    process.stderr.write('[landing] queue facade has no setQueueOwnedSeams: queue-owned retry seams stay unwired\n');
    return false;
  }
  queue.setQueueOwnedSeams({ writeFixRequest: fixRequest.writeFixRequest, stillRed });
  return true;
}

module.exports = {
  configureQueueOwned,
  stillRed,
};
