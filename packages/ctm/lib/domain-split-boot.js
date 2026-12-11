'use strict';

/*
 * Part of the CTM main-loop / DB-lock "once-for-all" fix.
 *
 * OPTIONAL, purely-additive boot hook — called once from server.js right
 * after dbModule.initDb(), ONLY when CTM_DB_DOMAIN_SPLIT=1 (server.js's own
 * `if` guard skips requiring/calling this module at all when the flag is
 * off — see the call site in server.js). It exists so the split infrastructure
 * can be exercised against a real /ctm-dev boot, not only synthetic-fixture
 * unit tests.
 *
 * What it does, flag ON:
 *   - resolves core.db / telemetry.db sibling paths (lib/domain-db-paths.js)
 *   - opens each with a minimal connection + the SAME write-lock recipe
 *     db.js's real connections use (packages/shared/sqlite-write-lock.js), runs the
 *     SYNTHETIC placeholder schema (lib/domain-schema-init.js — NOT the real
 *     production schema; that is the split's later work), then closes that bootstrap handle
 *   - lazily starts the core/telemetry owner-worker THREADS
 *     via lib/domain-writer-router.js, so they register in the same
 *     activeClientsByDbPath registry dal.write() already consults when
 *     routing by domain — the worker's own connectDb() (NOT initDb()) then
 *     reopens the same file read/write without touching db.js's real schema.
 *
 * Firehose is deliberately untouched here: it stays task-manager.db, served
 * by the EXISTING single owner worker server.js already starts (its own
 * `_getCtmDbWorkerClient()`) — this hook only stands up the two NEW sibling
 * files/workers.
 *
 * Failure posture: best-effort. Any error here is caught and logged; it must
 * never prevent the primary task-manager.db boot path from completing (the
 * call site in server.js also wraps this in its own try/catch belt-and-braces).
 *
 * Gate 4 addition: right after schema
 * init, before starting either domain's writer, this module also runs the
 * "one file owns each table" boot assertion (lib/domain-split-boot-assertion.js)
 * across the base file + whichever sibling files it just opened. Same
 * best-effort posture for the OVERALL CTM boot (a Gate 4 failure never
 * prevents task-manager.db/firehose from serving — it is caught here exactly
 * like every other per-domain error above), but it is treated as fatal FOR
 * THAT DOMAIN specifically: a domain whose files fail the assertion never
 * gets its writer client started, so nothing routes new writes to a file this
 * process has just proven is not the sole owner of its tables. The violation
 * is always logged loud (`[domain-split-gate4] FATAL ...`) regardless of this
 * best-effort wrapping.
 */

const { loadSqliteDriver } = require('./sqlite-driver');
const { installSqliteWriteLock } = require('@memda/shared/sqlite-write-lock');
const { resolveAllDomainDbPaths, isDomainSplitEnabled } = require('./domain-db-paths');
const { ensureDomainSchema } = require('./domain-schema-init');
const { getDomainWriterClient } = require('./domain-writer-router');
const { checkDomainFileOwnership, readDomainRoutingFlags } = require('./domain-split-boot-assertion');
const { isSweepEnabled, sweepBaseResidentStrays } = require('./domain-base-resident-sweep');
const { readClassificationBlocks } = require('./domain-split-migration');

// firehose stays the existing single file/worker — only these two are new.
const BOOT_DOMAINS = Object.freeze(['core', 'telemetry']);

function _safeLog(logger, method, message) {
  try {
    logger?.[method]?.(message);
    return true;
  } catch {
    return false;
  }
}

function _closeQuietly(handle) {
  try {
    handle?.close();
    return true;
  } catch {
    return false;
  }
}

function _openDomainBootstrapHandle(dbPath, domain) {
  const Database = loadSqliteDriver({ source: `domain-split-boot:${domain}` });
  const d = new Database(dbPath);
  installSqliteWriteLock(d, dbPath, { label: `ctm-domain-${domain}` });
  d.pragma('journal_mode = WAL');
  d.pragma('foreign_keys = ON');
  return d;
}

// Short-lived, read-only probe handle — used ONLY for the Gate 4 sqlite_master
// read, never for writes/DDL, never held past a single check.
function _openReadOnlyProbeHandle(dbPath) {
  const Database = loadSqliteDriver({ source: 'domain-split-gate4-probe' });
  return new Database(dbPath, { readonly: true });
}

// Runs the Gate 4 "one file owns each table" check against the
// base file + whichever sibling domain files exist. Never throws — every
// failure (can't open a file, assertion itself errors) is caught and logged,
// matching this module's overall best-effort-to-the-primary-boot posture. A
// genuine table-ownership violation IS still logged as a loud
// `[domain-split-gate4] FATAL` line and its domain(s) are returned in
// `violatedDomains` so the caller can refuse to start that domain's writer —
// "fatal for that domain", not fatal for the process.
function _runGate4Check(baseDbPath, paths, domainResults, logger) {
  const violatedDomains = new Set();
  const violations = [];
  let checked = false;
  const handles = {};
  try {
    handles.firehose = _openReadOnlyProbeHandle(baseDbPath);
  } catch (err) {
    _safeLog(logger, 'warn', `[domain-split-gate4] could not open base file for check (non-fatal): ${err.message}`);
    return { checked: false, violations, violatedDomains };
  }
  for (const domain of BOOT_DOMAINS) {
    if (domainResults[domain]?.error) continue; // schema init already failed for this domain — nothing to check
    try {
      handles[domain] = _openReadOnlyProbeHandle(paths[domain]);
    } catch (err) {
      _safeLog(logger, 'warn', `[domain-split-gate4] could not open ${domain}.db for check (non-fatal): ${err.message}`);
    }
  }
  try {
    const routingFlags = readDomainRoutingFlags(handles.firehose);
    const check = checkDomainFileOwnership({
      core: handles.core || null,
      firehose: handles.firehose,
      telemetry: handles.telemetry || null,
      routingFlags,
    });
    checked = true;
    violations.push(...check.violations);
    const classificationBlocks = readClassificationBlocks(handles.firehose);
    for (const [domain, block] of Object.entries(classificationBlocks)) {
      violations.push({
        file: domain,
        table: null,
        domain,
        reason: `domain classification is unsafe: ${block.error}`,
      });
    }
    if (violations.length) {
      const summary = violations
        .map((v) => `${v.file}:${v.table || '(missing-file)'}(${v.domain || 'unclassified'})`)
        .join(', ');
      _safeLog(logger, 'error', `[domain-split-gate4] FATAL: ${violations.length} table-ownership/classification violation(s): ${summary}`);
      for (const v of violations) {
        if (v.file === 'core' || v.file === 'telemetry') violatedDomains.add(v.file);
        if (v.domain === 'core' || v.domain === 'telemetry') violatedDomains.add(v.domain);
      }
    }
  } catch (err) {
    _safeLog(logger, 'warn', `[domain-split-gate4] check failed to run (non-fatal): ${err.message}`);
  } finally {
    for (const h of Object.values(handles)) _closeQuietly(h);
  }
  return { checked, violations, violatedDomains };
}

// Idempotent-ish: safe to call more than once per process (schema DDL is `IF
// NOT EXISTS`; worker start is memoized by the activeClientsByDbPath registry
// lib/domain-writer-router.js reuses).
async function bootDomainSplitInfra(baseDbPath, { logger = console } = {}) {
  if (!isDomainSplitEnabled()) return { enabled: false, domains: {} };
  const paths = resolveAllDomainDbPaths(baseDbPath);
  const result = { enabled: true, domains: {} };

  // Phase 1: ensure each domain's synthetic schema exists on its own file
  // (unchanged from the initial split boot), then sweep any base-resident stray tables out of it.
  //
  // ORDER IS LOAD-BEARING: the sweep must finish BEFORE Phase 2's Gate 4 check.
  // Gate 4 now treats a base-resident table sitting in a sibling file as a
  // violation, and a violated domain never gets its writer started — which for
  // an already-flipped domain is a hard outage. Repairing first means an
  // affected install heals itself on the next boot instead of bricking on it.
  // See lib/domain-base-resident-sweep.js for how the strays got there.
  const sweepEnabled = isSweepEnabled();
  let baseProbe = null;
  if (sweepEnabled) {
    try {
      baseProbe = _openReadOnlyProbeHandle(baseDbPath);
    } catch (err) {
      _safeLog(logger, 'warn', `[domain-split-sweep] could not open base file; skipping sweep (non-fatal): ${err.message}`);
    }
  }
  try {
    for (const domain of BOOT_DOMAINS) {
      const dbPath = paths[domain];
      try {
        const handle = _openDomainBootstrapHandle(dbPath, domain);
        let tableCount = 0;
        let sweep = null;
        try {
          // Honesty fix: report the REAL sqlite_master table count of this
          // sibling, not ensureDomainSchema's statement-count return value — on a
          // real install (where ensureDomainSchema now refuses to run its
          // synthetic DDL, see lib/domain-schema-init.js) the old
          // `tableCount = ensureDomainSchema(...)` reported the number of DDL
          // statements attempted (1), not the sibling's actual table count,
          // making the boot report claim a near-empty file when it in fact
          // holds the full production schema.
          ensureDomainSchema(handle, domain, { logger });
          try {
            const row = handle.prepare("SELECT COUNT(*) AS n FROM sqlite_master WHERE type='table'").get();
            tableCount = row ? row.n : 0;
          } catch { /* expected: best-effort report only — leave tableCount at 0 */ }
          if (baseProbe) {
            sweep = sweepBaseResidentStrays({ baseDb: baseProbe, siblingDb: handle, domain, logger });
          }
        } finally {
          _closeQuietly(handle);
        }
        result.domains[domain] = { dbPath, tableCount };
        if (sweep && (sweep.dropped.length || sweep.refused.length || sweep.failed.length)) {
          result.domains[domain].sweep = {
            dropped: sweep.dropped.length,
            refused: sweep.refused.length,
            failed: sweep.failed.length,
          };
        }
      } catch (err) {
        _safeLog(logger, 'warn', `[domain-split-boot] ${domain} init failed (non-fatal): ${err.message}`);
        result.domains[domain] = { dbPath, error: err.message };
      }
    }
  } finally {
    _closeQuietly(baseProbe);
  }

  // Phase 2: Gate 4 — never blocks the base task-manager.db boot
  // path; only decides which domain(s) get a writer started below.
  const gate4 = _runGate4Check(baseDbPath, paths, result.domains, logger);

  // Phase 3: start each domain's writer client — but ONLY for a domain that
  // passed Gate 4. A domain that failed Gate 4 stays inert this boot: its
  // schema file exists on disk (harmless), but nothing routes new writes to
  // it, so a proven-wrong-file dual-write hazard can't compound.
  for (const domain of BOOT_DOMAINS) {
    if (result.domains[domain]?.error) continue; // already failed phase 1
    result.domains[domain].gate4Checked = gate4.checked;
    if (gate4.violatedDomains.has(domain)) {
      result.domains[domain].gate4Violation = true;
      result.domains[domain].workerStarted = false;
      continue;
    }
    try {
      const client = await getDomainWriterClient(domain, baseDbPath);
      result.domains[domain].workerStarted = !!client;
    } catch (err) {
      _safeLog(logger, 'warn', `[domain-split-boot] ${domain} writer start failed (non-fatal): ${err.message}`);
      result.domains[domain].error = err.message;
    }
  }

  return result;
}

module.exports = { bootDomainSplitInfra, BOOT_DOMAINS };
