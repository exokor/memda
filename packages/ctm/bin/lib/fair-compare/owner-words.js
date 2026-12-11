'use strict';

// The staffed words for the TL pick, read READ-ONLY at run time from the primary workbench's stored
// staffing — never invented, never composed, never hard-coded.
//
// Why: the harness's TL `setStaffing` sites must pass the stored words as `said`, because the
// staffing door (`lib/program/staffing.js#setStaffing`) refuses `model_not_in_owner_words` unless the
// words name the resolved option (`ownerWordsName`, staffing.js:349). The words live in the primary
// CTM's `settings.staffing_defaults` row (key `staffing_defaults`, JSON v1); the example below is
// synthetic:
//
//   tl: { 'claude-code': { model: 'model-strong-example', effort: null } }
//   set_by: [ { role:'tl', harness:'claude-code', said:'Example Strong 1', at:'<ISO date>' }, … ]
//
// This module reads THAT row (and only that row — no credential column) with `{readOnly:true}` and
// returns the `said` VERBATIM + its date. It is used for the configured strong model's TL pick ONLY:
// any other model keeps the harness's own line (never reuse that string for any model other
// than an id in `OWNER_RULING_MODEL_IDS`).
//
// CONTAMINATION (the reason `--owner-ctm-dir` exists): the EM `run-em` process runs INSIDE a dev CTM
// session and inherits `CTM_DATA_DIR=<devDir>` (tools/dev.sh → lib/create/resolve-launch-params.js),
// so it must NOT resolve the primary dir from its own `process.env`. The OUTER process (cmd-probe /
// cmd-run, whose `CTM_DATA_DIR` is unset) resolves it with `primaryStaffingDbPath` and passes
// `--owner-ctm-dir <dir>` down; `run-em` then joins `task-manager.db` onto that.
//
// The model id and the source label below are provenance FACTS, not a model→provider
// table. The `said` itself is never a literal here — it always comes from the DB.

const path = require('node:path');

const { ownerWordsName, STAFFING_SETTING_KEY } = require('../../../lib/program/staffing');
const { primaryDataDir } = require('./dev-instance');

/** The primary CTM's settings database file name inside its data dir. */
const STAFFING_DB_NAME = 'task-manager.db';

/** The stored staffing entry this module reads: the TL pick on the claude-code harness. */
const OWNER_STAFFING_ROLE = 'tl';
const OWNER_STAFFING_HARNESS = 'claude-code';

/**
 * The WIRE IDs of the model(s) whose stored `said` this harness may reuse (the configured strong
 * TL pick ONLY; every other model keeps the harness's own line). A one-entry ALIAS LIST, so it is not a
 * hard-coded model decision (regexes, lookup tables, alias lists and display names are not findings).
 * This names an identity, never a provider/route table. The id is a public model name (no owner data).
 */
const OWNER_RULING_MODEL_IDS = Object.freeze(['claude-opus-5-5']);

/** True when `model` is the model whose stored words this harness may reuse. */
function isOwnerRulingModel(model) {
  return OWNER_RULING_MODEL_IDS.includes(String(model == null ? '' : model).trim());
}

/** The manifest's provenance label for the reused `said` (exact string the brief names). */
const OWNER_SAID_SOURCE = 'primary stored staffing_defaults tl/claude-code';

/**
 * A typed refusal from the owner-words read. `.code` is one of:
 *   * `owner_staffing_missing`         — the row, or its tl/claude-code entry, is absent;
 *   * `owner_staffing_model_mismatch`  — the stored tl/claude-code model is not one of `OWNER_RULING_MODEL_IDS`;
 *   * `owner_words_mismatch`           — `ownerWordsName(said, option)` is false;
 *   * `owner_staffing_unreadable`      — the primary db could not be opened/read.
 * There is NO fallback: every caller must refuse.
 */
class OwnerSaidError extends Error {
  constructor(code, message, detail = {}) {
    super(message);
    this.name = 'OwnerSaidError';
    this.code = code;
    Object.assign(this, detail);
  }
}

/** The read-only open options the primary settings reader ALWAYS uses (passed to `openDb`). */
const READONLY_OPEN_OPTS = Object.freeze({ readOnly: true, fileMustExist: true });

/** Open the primary settings db READ-ONLY (injectable for tests; never writes, never migrates). */
function defaultOpenDb(file, opts) {
  return new (require('node:sqlite').DatabaseSync)(file, { ...READONLY_OPEN_OPTS, ...(opts || {}) });
}

/**
 * The primary workbench's stored-staffing db path, resolved the SAME way `dev-instance.primaryDataDir`
 * resolves the primary data dir (`DEV_SOURCE_CTM_DATA_DIR`, then `CTM_DATA_DIR`, then `$HOME/.memda/data`).
 * Call this from the OUTER process only (see the module header for the contamination note).
 *
 * @param {object} [env] the caller's env bag (never a raw `process.env` read — tools/flag-lint.js)
 * @returns {string} `/…/.memda/data/task-manager.db`
 */
function primaryStaffingDbPath(env = {}) {
  return path.join(primaryDataDir(env), STAFFING_DB_NAME);
}

/**
 * Read the ONE primary `settings` row (`staffing_defaults`) READ-ONLY and return it parsed, or `null`
 * when the db or the row is absent. No other row, no credential column.
 *
 * @param {{dbPath:string, openDb?:Function}} opts
 * @returns {object|null}
 */
function readStaffingDefaultsRow({ dbPath, openDb = defaultOpenDb } = {}) {
  if (!dbPath) return null;
  let db = null;
  try { db = openDb(dbPath, READONLY_OPEN_OPTS); } catch { return null; /* expected: no primary db at this path */ }
  try {
    const row = db.prepare('SELECT value FROM settings WHERE key = ?').get(STAFFING_SETTING_KEY);
    if (!row || row.value == null) return null;
    return JSON.parse(String(row.value));
  } catch {
    return null; // expected: a db/table/row that is missing or unparseable reads as absent
  } finally {
    try { db.close(); } catch { /* expected: the read-only handle was already closed */ }
  }
}

/**
 * Resolve the stored verbatim words for the strong TL pick, or REFUSE (no fallback).
 *
 * Refuses when: the row (or its `tl/claude-code` entry) is missing; the stored model is not one of
 * `OWNER_RULING_MODEL_IDS`; no `set_by` entry records the tl/claude-code `said`; or `ownerWordsName(said,
 * option)` is false (the words must name the catalog option they are attached to).
 *
 * @param {{dbPath:string, option:object, openDb?:Function}} opts `option` is the catalog option row the
 *   pick resolved to (`{model, displayName?, identityId?}`) — from `resolveStaffingRoute(...).options`.
 * @returns {{model:string, said:string, source:string, setAt:string|null}}
 * @throws {OwnerSaidError}
 */
function ownerSaidFor({ dbPath, option, openDb = defaultOpenDb } = {}) {
  const row = readStaffingDefaultsRow({ dbPath, openDb });
  if (!row) {
    throw new OwnerSaidError('owner_staffing_missing',
      `no primary staffing_defaults row at ${dbPath || '(no path)'} — refuse (no fallback)`);
  }
  const entry = row[OWNER_STAFFING_ROLE] && row[OWNER_STAFFING_ROLE][OWNER_STAFFING_HARNESS];
  if (!entry || !entry.model) {
    throw new OwnerSaidError('owner_staffing_missing',
      `no staffing_defaults.${OWNER_STAFFING_ROLE}['${OWNER_STAFFING_HARNESS}'] entry — refuse (no fallback)`);
  }
  if (!isOwnerRulingModel(entry.model)) {
    throw new OwnerSaidError('owner_staffing_model_mismatch',
      `the stored ${OWNER_STAFFING_ROLE}/${OWNER_STAFFING_HARNESS} model is "${entry.model}", not one of ${JSON.stringify(OWNER_RULING_MODEL_IDS)} — refuse (no fallback)`,
      { model: String(entry.model) });
  }
  const setBy = Array.isArray(row.set_by) ? row.set_by : [];
  const record = setBy.find((b) => b && b.role === OWNER_STAFFING_ROLE && b.harness === OWNER_STAFFING_HARNESS && typeof b.said === 'string' && b.said) || null;
  if (!record) {
    throw new OwnerSaidError('owner_staffing_missing',
      `no set_by ${OWNER_STAFFING_ROLE}/${OWNER_STAFFING_HARNESS} entry with \`said\` — refuse (no fallback)`);
  }
  const said = record.said;
  if (!option || !ownerWordsName(said, option)) {
    // The mismatch detail carries no raw wording: the stored `said` is private, and the caller needs
    // only the refusal code.
    throw new OwnerSaidError('owner_words_mismatch',
      'the stored words do not name the catalog option — refuse (no fallback)');
  }
  return { model: String(entry.model), said, source: OWNER_SAID_SOURCE, setAt: record.at == null ? null : String(record.at) };
}

/**
 * The `said` for ONE resolved catalog pick (the `{model, route, staffingRoute, options}` that
 * `resolveStaffingRoute` returns). For the configured strong TL pick (`OWNER_RULING_MODEL_IDS`) this is
 * the stored words (read READ-ONLY via `ownerSaidFor`, using the pick's own catalog option to prove the
 * words name it); for every OTHER model it is the harness's own `fallbackSaid`. Those stored words are
 * NEVER attached to another model.
 *
 * @param {{model:string, options?:object[]}} pick
 * @param {string} ownerCtmDir the primary CTM data dir (`--owner-ctm-dir`); '' refuses the strong case
 * @param {string} fallbackSaid the harness's own ruled line for a non-strong pick
 * @returns {{said:string, staffingSaid:{model,said,source,setAt}|null}}
 * @throws {OwnerSaidError} the strong pick's stored words could not be read/validated (NO fallback)
 */
function saidForCatalogPick(pick, ownerCtmDir, fallbackSaid) {
  if (!pick || !isOwnerRulingModel(pick.model)) return { said: fallbackSaid, staffingSaid: null };
  const option = (Array.isArray(pick.options) ? pick.options : []).find((o) => o && o.model === pick.model) || null;
  const dbPath = ownerCtmDir ? path.join(ownerCtmDir, STAFFING_DB_NAME) : '';
  const staffingSaid = ownerSaidFor({ dbPath, option });
  return { said: staffingSaid.said, staffingSaid };
}

module.exports = {
  STAFFING_DB_NAME,
  OWNER_STAFFING_ROLE,
  OWNER_STAFFING_HARNESS,
  OWNER_RULING_MODEL_IDS,
  OWNER_SAID_SOURCE,
  isOwnerRulingModel,
  OwnerSaidError,
  primaryStaffingDbPath,
  readStaffingDefaultsRow,
  ownerSaidFor,
  saidForCatalogPick,
};
