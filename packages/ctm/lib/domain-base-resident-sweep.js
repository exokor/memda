'use strict';

/*
 * Base-resident stray sweep — repairs installs whose sibling domain files
 * (core.db / telemetry.db) contain COPIES of tables that must only ever live
 * in the base task-manager.db file.
 *
 * ---------------------------------------------------------------------------
 * How the strays get there (this is a real, observed defect, not a hypothetical)
 *
 * A table can be BOTH classified to a domain in db-domains.js's TABLE_DOMAINS
 * *and* listed in BASE_RESIDENT_TABLES — e.g. `ctm_device_tokens` is
 * domain 'core' but base-resident. The two facts serve different readers:
 *
 *   - dbFor(table) honors the base-resident exemption, so every read AND write
 *     of such a table goes to the BASE file. This is the authoritative path.
 *   - domain-split-migration.js's extractableTablesForDomain() filters
 *     NEVER_SPLIT_TABLES (=== BASE_RESIDENT_TABLES) out of the extraction list,
 *     so a domain enrolled TODAY never copies them.
 *
 * But `table_list` is frozen at ENROLMENT. An install that enrolled before a
 * table was added to BASE_RESIDENT_TABLES carries it in the persisted list, and
 * the copy step duly copied it — WITH ITS ROWS — into the sibling file. At flip,
 * finalizeDomainFlip's defense-in-depth guard correctly REFUSED to rename it out
 * of base (that would have been an instant "no such table" outage for every
 * base-resident reader) and pruned it from table_list. What no step ever did was
 * delete the rows already sitting in the sibling. On an affected install that
 * left a set of tables with orphaned rows across core.db and telemetry.db,
 * including `ctm_device_tokens`, `ctm_webauthn_credentials` and `ctm_auth_audit`.
 *
 * Why that matters beyond tidiness: those copies are frozen at copy time and no
 * revocation, prune, or retention sweep ever touches them, because every writer
 * goes to base. A revoked device token still exists, verbatim, in core.db — and
 * gets shipped into every backup SET. A table whose sibling copy diverges from
 * base diverges in the safe direction, which is itself the proof that writes
 * correctly go to base and the sibling copy is nothing but a stale snapshot.
 *
 * ---------------------------------------------------------------------------
 * Why Gate 4 could not see this
 *
 * lib/domain-split-boot-assertion.js classifies a live table via
 * domainForTable(), which returns 'core' for ctm_device_tokens. A sibling file
 * is allowed to hold its own domain's tables, so 'core' in core.db looked
 * legitimate and the check passed. The base-resident exemption was only applied
 * on the firehose branch. That blindness is fixed alongside this sweep — but the
 * ORDER is load-bearing: a Gate 4 violation makes that domain's writer refuse to
 * start, and for an already-flipped domain that is a hard outage. So the sweep
 * runs in Phase 1, BEFORE the Gate 4 check, and leaves nothing for Gate 4 to
 * trip on. Tightening the assertion without this sweep would brick every
 * affected install on its next restart.
 *
 * ---------------------------------------------------------------------------
 * Safety posture
 *
 * DROP is irreversible, so every drop must be provably redundant:
 *   1. The table is in BASE_RESIDENT_TABLES — i.e. the routing layer guarantees
 *      nothing reads or writes the sibling copy.
 *   2. The SAME table exists in the base file. If it does not, we refuse and log
 *      loudly rather than destroy what might be the only copy — that shape means
 *      the topology is broken in a way that needs human eyes.
 * Row counts are never compared: the sibling can legitimately hold MORE rows
 * than base (base prunes; the frozen copy does not), and those extra rows are
 * precisely the ones base deliberately deleted.
 *
 * Foreign keys are DISABLED on the sibling handle for the duration of the
 * drops (and restored after). Two reasons:
 *   1. Under foreign_keys=ON, DROP TABLE runs an implicit DELETE FROM first,
 *      which FAILS if another stray still references the table with a
 *      NO ACTION FK (ctm_device_claims -> ctm_device_tokens). Whether the
 *      sweep succeeds would then depend on sqlite_master creation order:
 *      on a schema with the opposite order the sweep would fail, Gate 4
 *      would flag the domain, and an already-flipped domain would lose its
 *      writer: the exact outage this module exists to prevent.
 *   2. The implicit DELETE also fires ON DELETE CASCADE into child tables
 *      before they are counted, so the report undercounts what was removed.
 * All FK edges into base-resident tables come from OTHER base-resident tables
 * by construction, and a legitimate domain table can never
 * validly reference a base-resident one anyway — post-split that would be a
 * cross-file FK, which SQLite cannot enforce. So suppressing enforcement here
 * cannot orphan legitimate rows; it only stops SQLite from destroying or
 * miscounting rows in tables this sweep is about to drop regardless.
 */

const { BASE_RESIDENT_TABLES } = require('./db-domains');

function _safeLog(logger, method, message) {
  try {
    logger?.[method]?.(message);
    return true;
  } catch {
    return false;
  }
}

// Default-ON with an opt-OUT kill switch, matching every other flag in this
// subsystem. A flag-gated repair that nobody turns on repairs nothing.
function isSweepEnabled(env = process.env) {
  return env.CTM_DOMAIN_SPLIT_BASE_RESIDENT_SWEEP !== '0';
}

function _liveTableNames(db) {
  return db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all().map((r) => r.name);
}

function _hasTable(db, name) {
  return !!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name = ?").get(name);
}

function _countRows(db, name) {
  try {
    return db.prepare(`SELECT COUNT(*) AS n FROM "${name}"`).get().n;
  } catch {
    return null; // unreadable — still safe to drop, we just cannot report a count
  }
}

/*
 * Drop every base-resident stray from ONE sibling domain file.
 *
 * `siblingDb` must be a WRITABLE handle on core.db/telemetry.db; `baseDb` may be
 * read-only (it is only ever probed, never written). Never throws for a single
 * bad table — one undroppable stray must not take down boot — but does surface
 * everything it did and refused to do in the returned report.
 */
function sweepBaseResidentStrays({ baseDb, siblingDb, domain, logger = console } = {}) {
  if (!baseDb || !siblingDb) throw new Error('domain-base-resident-sweep: baseDb and siblingDb handles are required');
  const dropped = [];
  const refused = [];
  const failed = [];

  // Two passes: decide + count EVERYTHING first, then drop. Counting up front
  // keeps the report accurate even where dropping one stray would have
  // cascade-emptied another (see the FK note in the header).
  const candidates = [];
  for (const table of _liveTableNames(siblingDb)) {
    if (!BASE_RESIDENT_TABLES.has(table)) continue;
    if (!_hasTable(baseDb, table)) {
      refused.push({ table, reason: 'absent from base file — refusing to drop what may be the only copy' });
      continue;
    }
    candidates.push({ table, rows: _countRows(siblingDb, table) });
  }

  // FK enforcement OFF for the drops, restored after — see header for why this
  // is required for correctness (order-dependent DROP failures) and safe.
  let priorForeignKeys = null;
  if (candidates.length) {
    try {
      priorForeignKeys = siblingDb.pragma('foreign_keys', { simple: true });
      siblingDb.pragma('foreign_keys = OFF');
    } catch { /* expected: pragma unsupported on exotic handles — drops then run under the handle's own FK mode */ }
  }
  try {
    for (const { table, rows } of candidates) {
      try {
        siblingDb.exec(`DROP TABLE IF EXISTS "${table}"`);
        dropped.push({ table, rows });
      } catch (err) {
        failed.push({ table, rows, error: err.message });
      }
    }
  } finally {
    if (priorForeignKeys !== null) {
      try { siblingDb.pragma(`foreign_keys = ${priorForeignKeys ? 'ON' : 'OFF'}`); } catch { /* expected: handle closing — next opener sets its own FK mode */ }
    }
  }

  if (dropped.length) {
    const detail = dropped.map((d) => `${d.table}(${d.rows == null ? '?' : d.rows})`).join(', ');
    _safeLog(
      logger,
      'warn',
      `[domain-split-sweep] ${domain}: dropped ${dropped.length} base-resident stray table(s) `
      + `carrying ${dropped.reduce((a, d) => a + (d.rows || 0), 0)} orphaned row(s): ${detail}. `
      + 'These were stale copies; the authoritative rows live in task-manager.db.',
    );
  }
  for (const r of refused) {
    _safeLog(
      logger,
      'error',
      `[domain-split-sweep] ${domain}: REFUSED to drop "${r.table}" — ${r.reason}`,
    );
  }
  for (const f of failed) {
    _safeLog(
      logger,
      'error',
      `[domain-split-sweep] ${domain}: failed to drop "${f.table}": ${f.error}`,
    );
  }

  return { domain, dropped, refused, failed, ok: failed.length === 0 && refused.length === 0 };
}

module.exports = {
  isSweepEnabled,
  sweepBaseResidentStrays,
};
