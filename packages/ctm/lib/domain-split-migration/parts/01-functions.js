'use strict';
const S = require('../state');
const crypto = require('node:crypto');
const fs = require('node:fs');
const RETIRED_PREFIX = '_retired_split__';
const SPLIT_STATE_TABLE = 'ctm_domain_split_state';
const ROUTING_FLAG_SETTING_PREFIX = 'domain_routing_flip:';


function setErrorSink(sink) {
  if (sink && typeof sink.report === 'function') S.errorSink = sink;
}

// ---------------------------------------------------------------------------
// Split-state store (deliverable #1) — durable, drives resumability. Always
// lives in the BASE/firehose file (see db-domains.js: classified 'firehose'
// for exactly the same "must never move" reason as `settings` is exempted
// above, except this table is the split's OWN bookkeeping, not a pre-existing
// general-purpose table, so it is simply never a member of any domain's
// extractable-table list in the first place — see extractableTablesForDomain).
// ---------------------------------------------------------------------------

// NOTE: the table name below is intentionally the LITERAL string
// 'ctm_domain_split_state' (matching the SPLIT_STATE_TABLE constant, asserted
// in the module's own tests) rather than a `${SPLIT_STATE_TABLE}` template
// interpolation — tests/domain-tagging-gate.test.js's Gate 2a-full scans this
// file's source text with a regex for `CREATE TABLE ...` and needs a real
// identifier to classify (see db-domains.js's SCHEMA_SOURCE_FILES doc).
function ensureSplitStateSchema(baseDb) {
  baseDb.exec(`
    CREATE TABLE IF NOT EXISTS ctm_domain_split_state (
      domain TEXT PRIMARY KEY,
      phase TEXT NOT NULL,
      table_list TEXT NOT NULL DEFAULT '[]',
      cursor TEXT NOT NULL DEFAULT '{}',
      classification_hash TEXT,
      classification_error TEXT,
      pre_split_backup_path TEXT,
      verified_at INTEGER,
      flipped_at INTEGER,
      updated_at INTEGER NOT NULL
    )
  `);
  const columns = new Set(
    baseDb.prepare(`PRAGMA table_info("${SPLIT_STATE_TABLE}")`).all().map((row) => row.name),
  );
  if (!columns.has('classification_hash')) {
    baseDb.exec(`ALTER TABLE ${SPLIT_STATE_TABLE} ADD COLUMN classification_hash TEXT`);
  }
  if (!columns.has('classification_error')) {
    baseDb.exec(`ALTER TABLE ${SPLIT_STATE_TABLE} ADD COLUMN classification_error TEXT`);
  }
}

function getDomainSplitState(baseDb, domain) {
  ensureSplitStateSchema(baseDb);
  const row = baseDb.prepare(`SELECT * FROM ${SPLIT_STATE_TABLE} WHERE domain = ?`).get(domain);
  if (!row) return null;
  return {
    ...row,
    table_list: JSON.parse(row.table_list || '[]'),
    cursor: JSON.parse(row.cursor || '{}'),
  };
}

function getAllDomainSplitStates(baseDb) {
  const out = {};
  for (const domain of S.EXTRACTABLE_DOMAINS) out[domain] = getDomainSplitState(baseDb, domain);
  return out;
}

function _upsertSplitState(baseDb, domain, patch) {
  ensureSplitStateSchema(baseDb);
  const existing = getDomainSplitState(baseDb, domain);
  const merged = {
    domain,
    phase: patch.phase !== undefined ? patch.phase : (existing ? existing.phase : 'enrolled'),
    table_list: JSON.stringify(patch.table_list !== undefined ? patch.table_list : (existing ? existing.table_list : [])),
    cursor: JSON.stringify(patch.cursor !== undefined ? patch.cursor : (existing ? existing.cursor : {})),
    classification_hash: patch.classification_hash !== undefined
      ? patch.classification_hash
      : (existing ? existing.classification_hash : null),
    classification_error: patch.classification_error !== undefined
      ? patch.classification_error
      : (existing ? existing.classification_error : null),
    pre_split_backup_path: patch.pre_split_backup_path !== undefined ? patch.pre_split_backup_path : (existing ? existing.pre_split_backup_path : null),
    verified_at: patch.verified_at !== undefined ? patch.verified_at : (existing ? existing.verified_at : null),
    flipped_at: patch.flipped_at !== undefined ? patch.flipped_at : (existing ? existing.flipped_at : null),
    updated_at: Date.now(),
  };
  baseDb.prepare(`
    INSERT INTO ${SPLIT_STATE_TABLE}
      (domain, phase, table_list, cursor, classification_hash, classification_error,
       pre_split_backup_path, verified_at, flipped_at, updated_at)
    VALUES
      (@domain, @phase, @table_list, @cursor, @classification_hash, @classification_error,
       @pre_split_backup_path, @verified_at, @flipped_at, @updated_at)
    ON CONFLICT(domain) DO UPDATE SET
      phase = excluded.phase,
      table_list = excluded.table_list,
      cursor = excluded.cursor,
      classification_hash = excluded.classification_hash,
      classification_error = excluded.classification_error,
      pre_split_backup_path = excluded.pre_split_backup_path,
      verified_at = excluded.verified_at,
      flipped_at = excluded.flipped_at,
      updated_at = excluded.updated_at
  `).run(merged);
  return getDomainSplitState(baseDb, domain);
}

function currentClassificationHash() {
  const snapshot = {
    tableDomains: Object.entries(S.TABLE_DOMAINS)
      .map(([table, domain]) => [table, domain])
      .sort(([a], [b]) => a.localeCompare(b)),
    baseResidentTables: Array.from(S.BASE_RESIDENT_TABLES).sort(),
  };
  return crypto.createHash('sha256').update(JSON.stringify(snapshot)).digest('hex');
}

function _persistedTableOwners(baseDb) {
  const owners = new Map();
  for (const [domain, state] of Object.entries(getAllDomainSplitStates(baseDb))) {
    for (const table of state?.table_list || []) {
      if (!owners.has(table)) owners.set(table, new Set());
      owners.get(table).add(domain);
    }
  }
  return owners;
}

function _classificationError(baseDb, domain, existing, details) {
  const message = `domain-split classification moved or declassified table(s) for ${domain}: ${details.join(', ')}; domain is parked`;
  _upsertSplitState(baseDb, domain, {
    classification_error: message,
    classification_hash: existing.classification_hash || null,
  });
  const error = new Error(message);
  error.code = 'DOMAIN_SPLIT_CLASSIFICATION_UNSAFE';
  throw error;
}

function _setRoutingFlag(baseDb, domain, value) {
  baseDb.exec(`CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT, updated_at TEXT DEFAULT (datetime('now')))`);
  baseDb.prepare(`
    INSERT INTO settings (key, value, updated_at) VALUES (?, ?, datetime('now'))
    ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at
  `).run(`${ROUTING_FLAG_SETTING_PREFIX}${domain}`, JSON.stringify(value));
}

function isDomainFlipped(baseDb, domain) {
  try {
    const row = baseDb.prepare('SELECT value FROM settings WHERE key = ?').get(`${ROUTING_FLAG_SETTING_PREFIX}${domain}`);
    if (!row) return false;
    return JSON.parse(row.value) === 'flipped';
  } catch (error) {
    void error;
    return false;
  }
}

// Boot-time routing truth: the domains whose base tables have been RENAMED AWAY (phase
// 'flipped' or 'reclaimed') — for these, sibling-file routing is mandatory no matter what
// the environment says, because the base file can no longer answer their queries at all.
// Deliberately a pure read (no ensureSplitStateSchema DDL) so it is safe on readonly
// handles; a DB that never enrolled has no state table and correctly reports [].
function listFlippedDomains(baseDb) {
  try {
    return baseDb.prepare(
      `SELECT domain FROM ${SPLIT_STATE_TABLE} WHERE phase IN ('flipped','reclaimed') ORDER BY domain`,
    ).all().map((row) => String(row.domain));
  } catch {
    return [];
  }
}

// ---------------------------------------------------------------------------
// Schema introspection + cloning — "reuse the real CREATE TABLE DDL", never a
// hand-typed placeholder: read the CURRENT live DDL straight out of the
// source db's own sqlite_master, which is guaranteed byte-identical to
// whatever db.js's ~17k-line schema ladder actually produced on THIS
// install (including every historical ALTER TABLE ADD COLUMN), and replay it
// verbatim (made idempotent) on the destination file.
// ---------------------------------------------------------------------------

function _ifNotExistsify(sql) {
  if (/\bIF\s+NOT\s+EXISTS\b/i.test(sql)) return sql;
  return sql.replace(
    /^CREATE\s+(UNIQUE\s+)?(VIRTUAL\s+)?(TABLE|INDEX)\s+/i,
    (_m, uniq, virt, kind) => `CREATE ${uniq || ''}${virt || ''}${kind} IF NOT EXISTS `,
  );
}

// Is `tableName` an FTS5 virtual table? Its index lives in protected shadow tables that
// cannot be copied by row (see db-domains.js's FTS_REBUILD_SQL doc), so the copy/verify/
// finalize paths treat FTS tables specially — schema-cloned like any table, but their index
// is REBUILT on the destination from the (already-copied) content table, never row-copied.
function _tableCreateSql(db, tableName) {
  const row = db.prepare("SELECT sql FROM sqlite_master WHERE name = ?").get(tableName);
  return (row && row.sql) || '';
}
function isFtsTable(db, tableName) {
  return /CREATE\s+VIRTUAL\s+TABLE.*\bUSING\s+fts[45]\b/is.test(_tableCreateSql(db, tableName));
}

// Rebuild a domain's FTS indexes on the DESTINATION from its (already-reconciled) content
// tables, using the recipes in db-domains.js's FTS_REBUILD_SQL. Idempotent: safe to call on a
// fresh empty index (first build) or an existing one (re-derive after a content delta). A table
// with no recipe is left as-is with a warning rather than silently shipping an empty index.
function rebuildFtsIndex(destDb, ftsTable) {
  const stmts = S.FTS_REBUILD_SQL[ftsTable];
  if (!stmts) {
    console.warn(`[domain-split] no FTS rebuild recipe for "${ftsTable}" — its destination index may be empty/stale after flip`);
    return { rebuilt: false };
  }
  for (const sql of stmts) {
    try {
      destDb.exec(sql);
    } catch (e) {
      // 'delete-all' is unsupported on some FTS variants — fall back to a plain DELETE (allowed
      // for contentless_delete tables and external-content tables alike).
      if (/delete-all/i.test(sql)) {
        try { destDb.exec(`DELETE FROM "${ftsTable}"`); } catch { /* empty index — nothing to clear */ }
      } else {
        throw e;
      }
    }
  }
  return { rebuilt: true };
}

function cloneTableSchema(sourceDb, destDb, tableName) {
  const tableRow = sourceDb.prepare("SELECT sql FROM sqlite_master WHERE type='table' AND name = ?").get(tableName);
  if (!tableRow || !tableRow.sql) {
    throw new Error(`domain-split-migration: sqlite_master has no schema SQL for "${tableName}" in source db`);
  }
  destDb.exec(_ifNotExistsify(tableRow.sql));
  const indexRows = sourceDb.prepare(
    "SELECT sql FROM sqlite_master WHERE type='index' AND tbl_name = ? AND sql IS NOT NULL",
  ).all(tableName);
  for (const { sql } of indexRows) destDb.exec(_ifNotExistsify(sql));
}

// Tables classified into `domain`, present live in `baseDb` right now, minus
// the never-split exemptions. A table classified but absent from THIS
// particular install (e.g. a retired legacy table already dropped by an
// earlier migration) is simply skipped — not an error.
function extractableTablesForDomain(baseDb, domain) {
  const live = new Set(
    baseDb.prepare("SELECT name FROM sqlite_master WHERE type IN ('table')").all().map((r) => r.name),
  );
  return Object.keys(S.TABLE_DOMAINS)
    .filter((name) => S.TABLE_DOMAINS[name] === domain)
    .filter((name) => !S.NEVER_SPLIT_TABLES.has(name))
    .filter((name) => live.has(name))
    .sort();
}

function _domainHasNoData(baseDb, tables) {
  for (const t of tables) {
    let row;
    try {
      row = baseDb.prepare(`SELECT COUNT(*) AS n FROM "${t}"`).get();
    } catch {
      continue; // unreadable/odd table — treat as no evidence of data, not fatal here
    }
    if (row && row.n > 0) return false;
  }
  return true;
}

function _reconciledTablesForState(baseDb, destDb, domain, phase) {
  if (phase !== 'flipped' && phase !== 'reclaimed') {
    return extractableTablesForDomain(baseDb, domain);
  }
  const present = new Set();
  for (const row of baseDb.prepare(
    "SELECT name FROM sqlite_master WHERE type='table'",
  ).all()) {
    const name = String(row.name);
    present.add(name.startsWith(RETIRED_PREFIX)
      ? name.slice(RETIRED_PREFIX.length)
      : name);
  }
  for (const row of destDb.prepare(
    "SELECT name FROM sqlite_master WHERE type='table'",
  ).all()) {
    present.add(String(row.name));
  }
  return Object.keys(S.TABLE_DOMAINS)
    .filter((name) => S.TABLE_DOMAINS[name] === domain)
    .filter((name) => !S.BASE_RESIDENT_TABLES.has(name))
    .filter((name) => !S.NEVER_SPLIT_TABLES.has(name))
    .filter((name) => present.has(name))
    .sort();
}

// ---------------------------------------------------------------------------
// Phase 1 — boot/enroll (phase 1). Instant: schema only, no row
// data moves in the slow path; the fast path (empty domain) also performs the
// rename+flag flip immediately since there is nothing to lose.
// ---------------------------------------------------------------------------

// Reconcile an already-enrolled (but not-yet-flipped) domain's persisted
// `table_list` against the CURRENT extractable set. Enrollment computes the list
// exactly once; if the classification later changes — most importantly a table
// being ADDED to BASE_RESIDENT_TABLES (control-plane tables like ctm_device_tokens,
// ctm_auth_audit, ctm_push_*, ctm_remote_*) — a stale enrollment would still carry
// that table and `flipDomain` would rename it out of base, breaking every reader
// that (correctly) routes it base-resident: a silent auth/device/push/remote outage.
// So on every boot, drop any now-non-extractable table from the list AND from
// the sibling file, and add any newly-extractable table (schema + fresh copy).
// A flipped/reclaimed domain may safely shed a newly base-resident stale copy,
// but any change that needs new sibling data remains blocked.
// The pure delta-computation half of reconcileEnrolledDomain — what changed
// between the persisted `table_list` and what the CURRENT classification
// would compute, with no state writes and no throwing. Exported so
// bin/run-domain-split-migration.js's --unpark can
// recompute the SAME delta reconcileEnrolledDomain would, then evaluate it
// against its own (looser, operator-confirmed) safety rule instead of
// reconcileEnrolledDomain's terminal-phase-immutability rule — see
// computeUnparkPlan below. Do not duplicate this arithmetic elsewhere.
function computeClassificationDelta(baseDb, destDb, domain, existing) {
  const classificationHash = currentClassificationHash();
  const current = _reconciledTablesForState(
    baseDb, destDb, domain, existing.phase,
  );
  const persisted = Array.isArray(existing.table_list) ? existing.table_list : [];
  const currentSet = new Set(current);
  const persistedSet = new Set(persisted);
  return {
    classificationHash,
    current,
    persisted,
    stale: persisted.filter((t) => !currentSet.has(t)), // now base-resident / declassified
    added: current.filter((t) => !persistedSet.has(t)), // newly extractable
  };
}

function reconcileEnrolledDomain(baseDb, destDb, domain, existing) {
  const { classificationHash, current, persisted, stale, added } =
    computeClassificationDelta(baseDb, destDb, domain, existing);
  if (existing.classification_hash === classificationHash && !existing.classification_error
      && stale.length === 0 && added.length === 0) return existing;
  const persistedOwners = _persistedTableOwners(baseDb);
  const unsafe = [];
  for (const table of stale) {
    if (S.BASE_RESIDENT_TABLES.has(table)) continue;
    const owner = S.TABLE_DOMAINS[table];
    unsafe.push(owner && owner !== domain
      ? `${table} (${domain}->${owner})`
      : `${table} (${domain}->unclassified)`);
  }
  for (const table of added) {
    const oldOwners = Array.from(persistedOwners.get(table) || [])
      .filter((owner) => owner !== domain);
    if (oldOwners.length) unsafe.push(`${table} (${oldOwners.join('+')}->${domain})`);
  }

  if (unsafe.length) _classificationError(baseDb, domain, existing, unsafe);
  const terminalPhase = existing.phase === 'flipped' || existing.phase === 'reclaimed';
  const terminalUnsafeChange = added.length > 0
    || stale.some((table) => !S.BASE_RESIDENT_TABLES.has(table));
  if (terminalPhase && terminalUnsafeChange) {
    // npx-upgrade reliability: before parking,
    // self-heal the strictly-safe case — drift consisting only of empty legacy-guard
    // shells (or losslessly-rebuildable external-content FTS shells). An npx install has
    // no operator to read logs or run `--unpark`; a park there is a permanent silent
    // degradation. computeUnparkPlan applies the SAME refusal rules as the manual CLI,
    // so anything it declines still parks exactly as before. Owner-move drift never
    // reaches this branch (the `unsafe` park above fires first).
    if (process.env.CTM_DOMAIN_SPLIT_AUTO_UNPARK !== '0') {
      const plan = computeUnparkPlan(baseDb, destDb, domain);
      if (plan.ok && plan.apply) {
        const healed = applyUnpark(baseDb, plan);
        try {
          console.warn(`[domain-split] self-healed classification drift for ${domain}: taught [${plan.drift.join(',')}] into table_list (auto-unpark; disable with CTM_DOMAIN_SPLIT_AUTO_UNPARK=0)`);
        } catch { /* expected: console unavailable on exotic hosts — heal already applied */ }
        return healed;
      }
    }
    _classificationError(baseDb, domain, existing, [
      `terminal phase ${existing.phase} cannot change [${persisted.join(',')}] to [${current.join(',')}]`,
    ]);
  }
  if (!stale.length && !added.length) {
    return _upsertSplitState(baseDb, domain, {
      classification_hash: classificationHash,
      classification_error: null,
    });
  }

  const cursor = { ...(existing.cursor || {}) };
  const staleBaseResident = stale.filter((table) => S.BASE_RESIDENT_TABLES.has(table));
  if (staleBaseResident.length) {
    const sweep = S.sweepBaseResidentStrays({
      baseDb,
      siblingDb: destDb,
      domain,
      logger: console,
    });
    if (!sweep.ok) {
      const details = [
        ...sweep.refused.map((item) => `${item.table}: ${item.reason}`),
        ...sweep.failed.map((item) => `${item.table}: ${item.error}`),
      ];
      _classificationError(baseDb, domain, existing, details);
    }
  }
  for (const t of staleBaseResident) {
    delete cursor[t];
    delete cursor[`${t}__done`];
  }
  // Newly-extractable tables must be schema-cloned and copied from scratch.
  for (const t of added) {
    cloneTableSchema(baseDb, destDb, t);
    delete cursor[t];
    delete cursor[`${t}__done`];
  }
  // Table set changed → any prior verify is void; re-copy the added tables and
  // re-verify. Keep 'enrolled' as-is; otherwise fall back to 'copying'.
  const nextPhase = terminalPhase
    ? existing.phase
    : (existing.phase === 'enrolled' ? 'enrolled' : 'copying');
  console.log(`[domain-split] reconciled ${domain} table_list: -${stale.length} stale (${stale.slice(0, 6).join(',')}${stale.length > 6 ? '…' : ''}) +${added.length} added; phase ${existing.phase}→${nextPhase}`);
  return _upsertSplitState(baseDb, domain, {
    phase: nextPhase,
    table_list: current,
    cursor,
    classification_hash: classificationHash,
    classification_error: null,
    verified_at: null,
  });
}

function _tableRowCountInHandle(db, table) {
  try {
    const exists = db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name=?").get(table);
    if (!exists) return 0;
    const row = db.prepare(`SELECT COUNT(*) AS n FROM "${table}"`).get();
    return row ? row.n : 0;
  } catch {
    // Unreadable (e.g. a virtual/FTS table whose plain COUNT(*) form differs) —
    // treat as "not provably empty" so it falls through to refusal rather than
    // silently being taught in as safe.
    return Infinity;
  }
}

function _tableExistsInHandle(db, table) {
  try {
    return !!db.prepare(
      "SELECT 1 FROM sqlite_master WHERE type='table' AND name=?",
    ).get(table);
  } catch {
    return false;
  }
}

// A table the CURRENT classification assigns to this domain, but that the flip never
// carried out of the base file, is provably safe to teach into a terminal phase's
// `table_list` when the base file holds no rows for it under EITHER name (the live
// name, or the `_retired_split__*` rename a flip leaves behind) and no other domain
// claims it in the persisted split state. "No base-file rows" is the whole proof:
// the base file is the only place a flip's rename/rollback trail can hold data, so
// nothing can be shadowed or stranded — the domain is terminal, so its reads already
// route to the sibling where the rows sit, and the update is pure bookkeeping.
// An unreadable base table counts as Infinity, i.e. NOT provably empty, and refuses.
//
// This proof was previously restricted to a `reclaimed` domain (`_postReclaimAuthoritativeAddition`).
// It was later found that a merely-`flipped` domain hits the same shape routinely: a flip
// freezes `table_list` at boot-enroll time, and later boot phases of the SAME code
// version keep creating the rest of the domain's classified tables — in the sibling,
// because the domain is flipped. The next boot therefore sees purely-additive drift
// against a terminal phase; refusing there parked `core` on every later boot of a fresh
// install (interrupted or cleanly restarted). The proof is phase-independent now; a
// base copy that carries rows, or another domain's persisted ownership, still refuses.
function _additionWithNoBaseData(baseDb, domain, table, owners) {
  if (_tableRowCountInHandle(baseDb, table) !== 0) return false;
  if (_tableRowCountInHandle(baseDb, `${RETIRED_PREFIX}${table}`) !== 0) return false;
  const otherOwners = Array.from(owners.get(table) || []).filter((owner) => owner !== domain);
  return otherOwners.length === 0;
}

// Compute (never write) what --unpark WOULD do for `domain`. Reuses the exact
// same delta computeClassificationDelta/reconcileEnrolledDomain would produce,
// then evaluates it against the narrower "provably safe" rule above instead of
// reconcileEnrolledDomain's terminal-phase rule. Returns:
//   { ok:true, noop:true, domain, tableList }               — already clean
//   { ok:true, apply:true, domain, tableList, classificationHash, drift }
//   { ok:false, refused:true, domain, reason, drift, unsafe }
function computeUnparkPlan(baseDb, destDb, domain) {
  const existing = getDomainSplitState(baseDb, domain);
  if (!existing) {
    return { ok: false, refused: true, domain, reason: `domain "${domain}" is not enrolled — nothing to unpark` };
  }
  const delta = computeClassificationDelta(baseDb, destDb, domain, existing);
  const alreadyClean = !delta.stale.length && !delta.added.length
    && existing.classification_hash === delta.classificationHash
    && !existing.classification_error;
  if (alreadyClean) {
    return { ok: true, noop: true, domain, tableList: delta.current };
  }
  const drift = [...delta.stale, ...delta.added];
  const persistedOwners = _persistedTableOwners(baseDb);
  // Additions the flip never carried out of the base file at all are
  // absorbed (see _additionWithNoBaseData) — this is what recovers a
  // domain the frozen table_list left permanently parked.
  const absorbedAdditions = delta.added.filter((table) => (
    _additionWithNoBaseData(baseDb, domain, table, persistedOwners)
  ));
  const absorbedAdditionsSet = new Set(absorbedAdditions);
  const unsafe = drift.filter((table) => {
    if (absorbedAdditionsSet.has(table)) return false;
    // External-content FTS shells are exempt from the row-count test: COUNT(*)
    // reads through to the content table (always non-zero on a live install),
    // and a rebuild recovers the index losslessly from content regardless.
    if (table === 'prompts_fts' || table === 'session_analyses_fts') {
      return !S.LEGACY_RECREATED_SHELL_TABLES.has(table);
    }
    // Every other table — including non-FTS members of the legacy-shell set —
    // must be EMPTY in the sibling. A "shell" carrying rows is not a shell; it
    // is data this repair must not quietly legitimize away.
    return _tableRowCountInHandle(destDb, table) !== 0;
  });
  if (unsafe.length) {
    return {
      ok: false,
      refused: true,
      domain,
      reason: `refusing to unpark ${domain}: drift includes table(s) that are neither a known legacy shell nor empty in the sibling: ${unsafe.join(', ')}`,
      drift,
      unsafe,
    };
  }
  return {
    ok: true,
    apply: true,
    domain,
    tableList: delta.current,
    classificationHash: delta.classificationHash,
    drift,
    absorbedAdditions,
  };
}

// Apply a plan computeUnparkPlan returned with `apply:true`. Teaches
// table_list + classification_hash and clears classification_error — the
// SAME three fields reconcileEnrolledDomain's clean-reconcile branch writes —
// without touching any table data. A no-op plan (already clean, or refused)
// is a caller error to apply; returns null rather than writing.
function applyUnpark(baseDb, plan) {
  if (!plan || !plan.apply) return null;
  return _upsertSplitState(baseDb, plan.domain, {
    table_list: plan.tableList,
    classification_hash: plan.classificationHash,
    classification_error: null,
  });
}

function enrollOrFastForwardDomain(baseDb, destDb, domain) {
  const existing = getDomainSplitState(baseDb, domain);
  if (existing) return reconcileEnrolledDomain(baseDb, destDb, domain, existing);

  const tables = extractableTablesForDomain(baseDb, domain);
  for (const table of tables) cloneTableSchema(baseDb, destDb, table);

  if (!_domainHasNoData(baseDb, tables)) {
    return _upsertSplitState(baseDb, domain, {
      phase: 'enrolled',
      table_list: tables,
      cursor: {},
      classification_hash: currentClassificationHash(),
      classification_error: null,
    });
  }

  // Fresh install / trivially-empty domain — phase 1: "mark all
  // domains flipped immediately (nothing to copy)."
  _upsertSplitState(baseDb, domain, {
    phase: 'enrolled',
    table_list: tables,
    cursor: {},
    classification_hash: currentClassificationHash(),
    classification_error: null,
  });
  const tx = baseDb.transaction(() => {
    for (const table of tables) {
      const stillLive = baseDb.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name = ?").get(table);
      if (stillLive) baseDb.exec(`ALTER TABLE "${table}" RENAME TO "${RETIRED_PREFIX}${table}"`);
    }
    _setRoutingFlag(baseDb, domain, 'flipped');
  });
  tx();
  return _upsertSplitState(baseDb, domain, { phase: 'flipped', flipped_at: Date.now(), verified_at: Date.now() });
}

function runBootEnroll(baseDb, domainHandles) {
  const results = {};
  let ok = true;
  for (const domain of S.EXTRACTABLE_DOMAINS) {
    const destDb = domainHandles && domainHandles[domain];
    if (!destDb) {
      results[domain] = { error: 'no destination handle open for this domain' };
      ok = false;
      continue;
    }
    try {
      results[domain] = enrollOrFastForwardDomain(baseDb, destDb, domain);
    } catch (err) {
      results[domain] = { error: err.message };
      ok = false;
    }
  }
  return { domains: results, ok };
}

function runClassificationReconcile(baseDb, domainHandles) {
  const results = {};
  let ok = true;
  for (const domain of S.EXTRACTABLE_DOMAINS) {
    const existing = getDomainSplitState(baseDb, domain);
    if (!existing) {
      results[domain] = { skipped: true, reason: 'not-enrolled' };
      continue;
    }
    const destDb = domainHandles && domainHandles[domain];
    if (!destDb) {
      results[domain] = { error: 'no destination handle open for this domain' };
      ok = false;
      continue;
    }
    try {
      results[domain] = reconcileEnrolledDomain(baseDb, destDb, domain, existing);
    } catch (error) {
      results[domain] = { error: error.message, code: error.code || null };
      ok = false;
    }
  }
  return { domains: results, ok };
}

function readClassificationBlocks(baseDb) {
  const blocks = {};
  let rows;
  try {
    rows = baseDb.prepare(`
      SELECT domain, classification_hash, classification_error
      FROM ${SPLIT_STATE_TABLE}
      WHERE domain IN ('core', 'telemetry')
    `).all();
  } catch {
    return blocks;
  }
  const expectedHash = currentClassificationHash();
  for (const row of rows) {
    if (row.classification_error || row.classification_hash !== expectedHash) {
      blocks[row.domain] = {
        expectedHash,
        storedHash: row.classification_hash || null,
        error: row.classification_error || 'classification hash has not been reconciled',
      };
    }
  }
  return blocks;
}

// ---------------------------------------------------------------------------
// Pre-split backup — VACUUM INTO, once, before the first copy batch.
// ---------------------------------------------------------------------------

function preSplitBackupPath(baseDbPath) {
  return `${baseDbPath}.pre-split-backup`;
}

function ensurePreSplitBackup(baseDb, baseDbPath) {
  const backupPath = preSplitBackupPath(baseDbPath);
  const created = !fs.existsSync(backupPath);
  if (created) baseDb.exec(`VACUUM INTO '${backupPath.replace(/'/g, "''")}'`);
  // Record the path on every currently-enrolled (not yet terminal) domain's
  // split-state row — purely informational (rollback only ever needs the
  // deterministic preSplitBackupPath() derivation), but keeps the schema's
  // pre_split_backup_path column meaningful for anyone inspecting the table
  // directly mid-migration.
  for (const domain of S.EXTRACTABLE_DOMAINS) {
    const state = getDomainSplitState(baseDb, domain);
    if (state && !state.pre_split_backup_path) {
      _upsertSplitState(baseDb, domain, { pre_split_backup_path: backupPath });
    }
  }
  return { backupPath, created };
}

function restorePreSplitBackup(baseDbPath) {
  const backupPath = preSplitBackupPath(baseDbPath);
  if (!fs.existsSync(backupPath)) {
    throw new Error(`domain-split-migration: no pre-split backup found at ${backupPath}`);
  }
  fs.copyFileSync(backupPath, baseDbPath);
  return backupPath;
}

// ---------------------------------------------------------------------------
// Phase 2 — copy (phase 2). Generic, resumable, batched cross-handle
// row copy via a persisted rowid cursor per table. Works for any ordinary
// rowid table (every table in TABLE_DOMAINS is); a WITHOUT ROWID table (none
// today) falls back to plain LIMIT/OFFSET pagination.
// ---------------------------------------------------------------------------

function _copyTableBatch(sourceDb, destDb, table, cursor, batchSize) {
  const startRowid = Number(cursor) || 0;
  let rows;
  try {
    rows = sourceDb.prepare(
      `SELECT rowid AS __rowid, * FROM "${table}" WHERE rowid > ? ORDER BY rowid LIMIT ?`,
    ).all(startRowid, batchSize);
  } catch {
    // WITHOUT ROWID fallback — offset-keyed cursor.
    const offset = startRowid;
    const offRows = sourceDb.prepare(`SELECT * FROM "${table}" LIMIT ? OFFSET ?`).all(batchSize, offset);
    if (!offRows.length) return { copied: 0, nextCursor: offset, done: true };
    const cols = Object.keys(offRows[0]);
    const stmt = destDb.prepare(
      `INSERT OR IGNORE INTO "${table}" (${cols.map((c) => `"${c}"`).join(',')}) VALUES (${cols.map(() => '?').join(',')})`,
    );
    const tx = destDb.transaction((batch) => { for (const r of batch) stmt.run(cols.map((c) => r[c])); });
    tx(offRows);
    return { copied: offRows.length, nextCursor: offset + offRows.length, done: offRows.length < batchSize };
  }
  if (!rows.length) return { copied: 0, nextCursor: startRowid, done: true };
  const cols = Object.keys(rows[0]).filter((c) => c !== '__rowid');
  // Copy the SOURCE rowid explicitly. 55 of the extractable core/telemetry tables have no
  // INTEGER PRIMARY KEY alias, so without this the destination assigns fresh rowids. That
  // breaks two things: (1) external-content FTS (prompts_fts, session_analyses_fts) links to
  // its content table BY rowid, so unpreserved rowids silently decouple the index from its
  // rows; (2) verifyDomain's _hashTable hashes the rowid, so the digest mismatches on
  // otherwise-identical data and the domain can NEVER reach 'verified' — making the
  // sanctioned copy -> verify -> flip path impossible for those tables. Specifying `rowid`
  // alongside an INTEGER-PK alias column is accepted by SQLite when the values agree, and
  // they always do here (both come from the same source row).
  const stmt = destDb.prepare(
    `INSERT OR IGNORE INTO "${table}" (rowid,${cols.map((c) => `"${c}"`).join(',')}) VALUES (?,${cols.map(() => '?').join(',')})`,
  );
  const tx = destDb.transaction((batch) => { for (const r of batch) stmt.run([r.__rowid, ...cols.map((c) => r[c])]); });
  tx(rows);
  const nextCursor = rows[rows.length - 1].__rowid;
  return { copied: rows.length, nextCursor, done: rows.length < batchSize };
}

// Advances a domain's copy by up to `batchSize` total rows across its
// enrolled tables (in table_list order), persisting the cursor after every
// call — kill-safe: a process killed mid-batch loses at most the in-flight
// batch's uncommitted rows (each table's INSERT OR IGNORE batch is its own
// transaction), and the NEXT call resumes from the last persisted cursor.
function copyDomainStep(baseDb, destDb, domain, { batchSize = 500 } = {}) {
  const state = getDomainSplitState(baseDb, domain);
  if (!state) throw new Error(`domain-split-migration: domain "${domain}" is not enrolled`);
  if (state.phase !== 'enrolled' && state.phase !== 'copying') {
    return { phase: state.phase, done: true, copied: 0 };
  }

  // The bulk copy MUST run with FK enforcement OFF on the destination: rows are
  // copied table-by-table by rowid, so a child row is often inserted before its
  // parent, and `INSERT OR IGNORE` does NOT suppress foreign-key violations
  // (SQLite: the ON CONFLICT clause does not apply to FOREIGN KEY constraints).
  // Referential integrity is instead validated once the whole copy is complete
  // by verifyDomain()'s PRAGMA foreign_key_check. PRAGMA foreign_keys cannot be
  // changed inside a transaction, so toggle it here (outside _copyTableBatch's
  // per-batch txns) and restore the destination's prior setting afterward.
  const prevFk = destDb.pragma('foreign_keys', { simple: true });
  if (prevFk) destDb.pragma('foreign_keys = OFF');
  try {
    const tables = state.table_list;
    const cursor = { ...state.cursor };
    let totalCopied = 0;
    for (const table of tables) {
      if (totalCopied >= batchSize) break;
      if (cursor[`${table}__done`]) continue;
      // FTS virtual tables are not row-copied — their protected shadow index can't be written
      // directly, and copying read-through rows yields a divergent/empty index. Mark done here;
      // the index is REBUILT on the destination from the copied content table at finalize
      // (rebuildFtsIndex / FTS_REBUILD_SQL). Skipping also avoids a throwaway index during copy.
      if (isFtsTable(baseDb, table)) { cursor[`${table}__done`] = true; continue; }
      const remaining = batchSize - totalCopied;
      const tableCursor = cursor[table] || 0;
      const result = _copyTableBatch(baseDb, destDb, table, tableCursor, remaining);
      cursor[table] = result.nextCursor;
      totalCopied += result.copied;
      if (result.done) cursor[`${table}__done`] = true;
    }

    const allTablesDone = tables.every((t) => cursor[`${t}__done`]);
    const nextPhase = allTablesDone ? 'copied' : 'copying';
    const updated = _upsertSplitState(baseDb, domain, { phase: nextPhase, cursor });
    return { phase: updated.phase, done: allTablesDone, copied: totalCopied };
  } finally {
    if (prevFk) destDb.pragma('foreign_keys = ON');
  }
}

// Drives copyDomainStep to completion in-process — convenience for tests and
// for a future bounded-batch driver (bin/run-domain-split-migration.js) that
// wants a single "run N batches" call. NOT used by db.js's boot path (copy
// never runs synchronously at boot — phase 2 is explicitly a
// resumable OFF-boot subprocess).
function runCopyToCompletion(baseDb, destDb, domain, { batchSize = 500, maxBatches = Infinity } = {}) {
  let batches = 0;
  let result = copyDomainStep(baseDb, destDb, domain, { batchSize });
  batches++;
  while (!result.done && batches < maxBatches) {
    result = copyDomainStep(baseDb, destDb, domain, { batchSize });
    batches++;
  }
  return { ...result, batches };
}

// ---------------------------------------------------------------------------
// Phase 3a — verify (coverage proof: row count + streaming hash).
// ---------------------------------------------------------------------------

function _hashTable(db, table, { batchSize = 1000 } = {}) {
  const hash = crypto.createHash('sha256');
  let rowCount = 0;
  let lastRowid = 0;
  for (;;) {
    let rows;
    try {
      rows = db.prepare(
        `SELECT rowid AS __rowid, * FROM "${table}" WHERE rowid > ? ORDER BY rowid LIMIT ?`,
      ).all(lastRowid, batchSize);
    } catch {
      const all = db.prepare(`SELECT * FROM "${table}"`).all();
      for (const r of all) hash.update(JSON.stringify(r));
      rowCount += all.length;
      break;
    }
    if (!rows.length) break;
    for (const r of rows) {
      const { __rowid, ...cols } = r;
      hash.update(String(__rowid));
      hash.update('|');
      hash.update(JSON.stringify(cols));
      hash.update('\n');
    }
    rowCount += rows.length;
    lastRowid = rows[rows.length - 1].__rowid;
    if (rows.length < batchSize) break;
  }
  return { rowCount, digest: hash.digest('hex') };
}

function verifyDomain(baseDb, destDb, domain) {
  const state = getDomainSplitState(baseDb, domain);
  if (!state) throw new Error(`domain-split-migration: domain "${domain}" is not enrolled`);
  if (state.phase === 'verified' || state.phase === 'flipped' || state.phase === 'reclaimed') {
    return { ok: true, mismatches: [], phase: state.phase, already: true };
  }
  if (state.phase !== 'copied') {
    return { ok: false, mismatches: [], phase: state.phase, reason: `not copied yet (phase=${state.phase})` };
  }

  const mismatches = [];
  for (const table of state.table_list) {
    // FTS virtual tables carry no row-copied data (copyDomainStep skips them); their index is
    // rebuilt from the content table and integrity-checked at finalize, not by row digest.
    // Hashing them here is meaningless (a contentless FTS reads back blank; a live external
    // index can even be stale vs its own content) so they are excluded from the digest proof.
    if (isFtsTable(baseDb, table)) continue;
    const src = _hashTable(baseDb, table);
    const dst = _hashTable(destDb, table);
    if (src.rowCount !== dst.rowCount || src.digest !== dst.digest) {
      mismatches.push({ table, srcRowCount: src.rowCount, dstRowCount: dst.rowCount });
    }
  }
  // Integrity: the bulk copy ran with FK enforcement off (see copyDomainStep),
  // so validate referential integrity of the destination now, before ever
  // flipping to it. Ignore violations whose PARENT table is not present in the
  // destination — those reference a base-resident (e.g. settings) or firehose
  // table across files and cannot be checked from this handle (there
  // are no cross-domain FKs, so an intra-domain break is the only real failure).
  let fkViolations = [];
  try {
    const raw = destDb.pragma('foreign_key_check');
    fkViolations = (raw || []).filter((v) => {
      const parent = v && v.parent;
      if (!parent) return false;
      return !!destDb.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name = ?").get(parent);
    });
  } catch { /* very old sqlite without foreign_key_check — skip */ }
  if (fkViolations.length) {
    mismatches.push({ table: '(foreign_key_check)', violations: fkViolations.length });
  }
  const ok = mismatches.length === 0;
  const updated = _upsertSplitState(baseDb, domain, {
    phase: ok ? 'verified' : state.phase,
    verified_at: ok ? Date.now() : state.verified_at,
  });
  return { ok, mismatches, phase: updated.phase };
}

// ---------------------------------------------------------------------------
// Phase 3b — flip (rename-at-flip, the completion marker).
// ---------------------------------------------------------------------------

function flipDomain(baseDb, domain) {
  const state = getDomainSplitState(baseDb, domain);
  if (!state) throw new Error(`domain-split-migration: domain "${domain}" is not enrolled`);
  if (state.phase === 'flipped' || state.phase === 'reclaimed') return { phase: state.phase, already: true };
  if (state.phase !== 'verified') {
    throw new Error(`domain-split-migration: cannot flip domain "${domain}" from phase "${state.phase}" (must be "verified")`);
  }
  // Defense in depth against a stale table_list: NEVER rename a base-resident table
  // out of base, even if it somehow appears in table_list. Renaming e.g.
  // ctm_device_tokens would send every base-resident reader to a "no such table"
  // outage. reconcileEnrolledDomain should already have pruned these, but a flip is
  // irreversible enough to warrant a second, independent guard here.
  const flippable = state.table_list.filter((t) => !S.NEVER_SPLIT_TABLES.has(t));
  const guarded = state.table_list.filter((t) => S.NEVER_SPLIT_TABLES.has(t));
  if (guarded.length) {
    console.warn(`[domain-split] flip ${domain}: REFUSING to rename ${guarded.length} base-resident table(s) still in table_list: ${guarded.join(',')} (pruning from list)`);
  }
  const tx = baseDb.transaction(() => {
    for (const table of flippable) {
      const stillLive = baseDb.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name = ?").get(table);
      if (stillLive) baseDb.exec(`ALTER TABLE "${table}" RENAME TO "${RETIRED_PREFIX}${table}"`);
    }
    _setRoutingFlag(baseDb, domain, 'flipped');
  });
  tx();
  // Persist the pruned list so a later rollback/reclaim operates on the same set.
  return _upsertSplitState(baseDb, domain, { phase: 'flipped', flipped_at: Date.now(), table_list: flippable });
}

// ---------------------------------------------------------------------------
// Phase 3c — converging cutover ("stop-the-world variant", scoped to a single
// base-file write-lock transaction rather than a process restart).
//
// The online INSERT-OR-IGNORE copy (copyDomainStep) CANNOT converge a live install: it cannot
// propagate an in-place UPDATE to an already-copied row (same rowid → IGNOREd) or a DELETE
// (dest keeps the row), so a busy domain's digest never matches and it can never reach
// 'verified'/'flipped'. The fix is a converging cutover: reconcile the residual drift and flip
// atomically inside ONE base transaction. Because installSqliteWriteLock is a real cross-
// connection/cross-process file-lock mutex and the db-owner worker runs ops strictly serially,
// that transaction holds the base write lock for its whole body — the source tables are FROZEN
// (no worker-queued or stray main-thread write can mutate them mid-cutover), so a single
// merge-join pass makes the destination byte-exact and the subsequent rename+flag is a
// consistent snapshot. Measured locked window on a 6GB primary snapshot: ~150ms telemetry
// (dominated by the 41k-row session_diagnostics merge-join), <50ms core.
// ---------------------------------------------------------------------------

// Paged ascending-rowid reader — pull() returns the next row (with __rowid) or null. Buffers a
// page at a time so a large table never loads fully into memory.
function _pagedRowidReader(db, table, batchSize) {
  let cursorRowid = 0;
  let buf = [];
  let i = 0;
  let done = false;
  const stmt = db.prepare(`SELECT rowid AS __rowid, * FROM "${table}" WHERE rowid > ? ORDER BY rowid LIMIT ?`);
  return function pull() {
    if (i >= buf.length) {
      if (done) return null;
      buf = stmt.all(cursorRowid, batchSize);
      i = 0;
      if (buf.length) cursorRowid = buf[buf.length - 1].__rowid;
      if (buf.length < batchSize) done = true;
      if (!buf.length) return null;
    }
    return buf[i++];
  };
}

// Reconcile: make destDb's `table` byte-identical to sourceDb's, with MINIMAL writes (only
// actually-changed rows) — propagates inserts, in-place updates, and deletes alike. Ordinary
// rowid table only (the extractable core/telemetry set has no WITHOUT ROWID tables; FTS tables
// are handled by rebuild, never here). MUST be called with the source frozen (inside the
// finalize base transaction) so it reads a consistent snapshot. Returns {inserted, replaced,
// deleted}.
//
// The destination side is read ONCE into an in-memory rowid→content-hash index BEFORE any write,
// then the frozen source is streamed against it. This is deliberate: a paged cursor over the
// destination while the SAME transaction mutates it is a moving target — inserts/deletes shift
// which rows later pages return, corrupting the diff (observed as a spurious under-count
// on agent_sessions) and making it O(N²)-slow. The hash index is bounded
// (a small fixed cost per row) and read-then-write is race-free.
function syncTableDelta(sourceDb, destDb, table, { batchSize = 4000 } = {}) {
  const colNames = destDb.prepare(`PRAGMA table_info("${table}")`).all().map((c) => c.name);
  if (!colNames.length) throw new Error(`domain-split-migration: syncTableDelta: no columns for "${table}" on destination`);
  const upsert = destDb.prepare(
    `INSERT OR REPLACE INTO "${table}" (rowid,${colNames.map((c) => `"${c}"`).join(',')}) VALUES (?,${colNames.map(() => '?').join(',')})`,
  );
  const del = destDb.prepare(`DELETE FROM "${table}" WHERE rowid = ?`);
  const content = (r) => { const { __rowid, ...cols } = r; return JSON.stringify(cols); };
  const applyUpsert = (r) => { const { __rowid, ...cols } = r; upsert.run([__rowid, ...colNames.map((c) => cols[c])]); };

  // 1. Snapshot the destination (rowid -> serialized content), one pass, before any mutation.
  const dstIndex = new Map();
  const pd = _pagedRowidReader(destDb, table, batchSize);
  for (let d = pd(); d; d = pd()) dstIndex.set(d.__rowid, content(d));

  // 2. Stream the (frozen) source; upsert new/changed rows, remember which dst rowids are still
  //    present in source, then delete the dst rowids source no longer has. (The caller runs the
  //    destination with foreign_keys OFF — INSERT OR REPLACE is a DELETE+INSERT under the hood,
  //    and an ON DELETE CASCADE would otherwise wipe a replaced row's children in another table;
  //    every table's deletes are reconciled explicitly here, so cascade-off is correct.)
  let inserted = 0;
  let replaced = 0;
  let deleted = 0;
  const seen = new Set();
  const ps = _pagedRowidReader(sourceDb, table, batchSize);
  const tx = destDb.transaction(() => {
    for (let s = ps(); s; s = ps()) {
      seen.add(s.__rowid);
      const dc = dstIndex.get(s.__rowid);
      if (dc === undefined) { applyUpsert(s); inserted++; }
      else if (dc !== content(s)) { applyUpsert(s); replaced++; }
    }
    for (const rowid of dstIndex.keys()) if (!seen.has(rowid)) { del.run(rowid); deleted++; }
  });
  tx();
  return { inserted, replaced, deleted };
}
exports.setErrorSink = setErrorSink;
exports.ensureSplitStateSchema = ensureSplitStateSchema;
exports.getDomainSplitState = getDomainSplitState;
exports.getAllDomainSplitStates = getAllDomainSplitStates;
exports._upsertSplitState = _upsertSplitState;
exports.currentClassificationHash = currentClassificationHash;
exports._persistedTableOwners = _persistedTableOwners;
exports._classificationError = _classificationError;
exports._setRoutingFlag = _setRoutingFlag;
exports.isDomainFlipped = isDomainFlipped;
exports.listFlippedDomains = listFlippedDomains;
exports._ifNotExistsify = _ifNotExistsify;
exports._tableCreateSql = _tableCreateSql;
exports.isFtsTable = isFtsTable;
exports.rebuildFtsIndex = rebuildFtsIndex;
exports.cloneTableSchema = cloneTableSchema;
exports.extractableTablesForDomain = extractableTablesForDomain;
exports._domainHasNoData = _domainHasNoData;
exports._reconciledTablesForState = _reconciledTablesForState;
exports.computeClassificationDelta = computeClassificationDelta;
exports.reconcileEnrolledDomain = reconcileEnrolledDomain;
exports._tableRowCountInHandle = _tableRowCountInHandle;
exports._tableExistsInHandle = _tableExistsInHandle;
exports._additionWithNoBaseData = _additionWithNoBaseData;
exports.computeUnparkPlan = computeUnparkPlan;
exports.applyUnpark = applyUnpark;
exports.enrollOrFastForwardDomain = enrollOrFastForwardDomain;
exports.runBootEnroll = runBootEnroll;
exports.runClassificationReconcile = runClassificationReconcile;
exports.readClassificationBlocks = readClassificationBlocks;
exports.preSplitBackupPath = preSplitBackupPath;
exports.ensurePreSplitBackup = ensurePreSplitBackup;
exports.restorePreSplitBackup = restorePreSplitBackup;
exports._copyTableBatch = _copyTableBatch;
exports.copyDomainStep = copyDomainStep;
exports.runCopyToCompletion = runCopyToCompletion;
exports._hashTable = _hashTable;
exports.verifyDomain = verifyDomain;
exports.flipDomain = flipDomain;
exports._pagedRowidReader = _pagedRowidReader;
exports.syncTableDelta = syncTableDelta;
