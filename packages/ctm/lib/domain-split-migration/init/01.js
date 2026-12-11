'use strict';
const S = require('../state');
const functions1 = require('../parts/01-functions');
const functions2 = require('../parts/02-functions');
const RETIRED_PREFIX = '_retired_split__';
const SPLIT_STATE_TABLE = 'ctm_domain_split_state';
const ROUTING_FLAG_SETTING_PREFIX = 'domain_routing_flip:';



/*
 * Part of the CTM main-loop / DB-lock "once-for-all"
 * fix — the four-phase migration and Gate 4.
 *
 * THE KEYSTONE MIGRATION ENGINE. Pure, synchronous, dependency-light functions
 * over already-open better-sqlite3 handles — no driver loading, no write-lock
 * installation, no file-path resolution beyond what's passed in. That keeps
 * every function here directly unit-testable against synthetic temp-DB
 * fixtures (this module's own doc/tests never call db.initDb()) while db.js's
 * migrateToV18 (the actual ladder entry point) is the ONLY caller responsible
 * for opening the real sibling files with the real driver/write-lock recipe
 * and for the CTM_DB_DOMAIN_SPLIT gate itself — see db.js's migrateToV18 doc
 * comment for the full safety-gating contract.
 *
 * ---------------------------------------------------------------------------
 * Four phases, each a small resumable function here:
 *
 *   1. enroll         — enrollOrFastForwardDomain(): instant. Clones the REAL
 *                        schema (read verbatim from the SOURCE db's own
 *                        sqlite_master.sql — never a hand-typed placeholder)
 *                        for every live, classified, extractable table of a
 *                        domain onto its new sibling file. If the domain is
 *                        already 100% empty (fresh install, or an existing
 *                        install that simply has no rows in any of that
 *                        domain's tables yet) there is nothing to lose by
 *                        skipping straight to flipped — phase 1's
 *                        "fresh install ⇒ create the schemas and mark all
 *                        domains flipped immediately."
 *   2. copy            — copyDomainStep(): one bounded batch across every
 *                        enrolled table, persisted per-table rowid cursor
 *                        (JSON in ctm_domain_split_state.cursor), INSERT OR
 *                        IGNORE so a re-run of an already-copied row is a
 *                        no-op. No ATTACH — rows move through JS as plain
 *                        objects between two independent handles, exactly the
 *                        established cross-handle batched-copy pattern
 *                        (lib/migrations/dc-legacy-row-store-upgrade.js).
 *   3. verify + flip   — verifyDomain(): coverage proof (row count + a
 *                        streaming sha256 over every row, batched so large
 *                        tables never load fully into memory) between source
 *                        and destination. flipDomain(): ONE transaction on
 *                        the BASE db that (a) renames every extracted table
 *                        to `_retired_split__<table>` (rename-if-exists, so a
 *                        re-run after a kill mid-rename is a no-op past the
 *                        tables already renamed) and (b) writes the
 *                        `domain_routing_flip:<domain>` = 'flipped' settings
 *                        flag IN THE SAME TRANSACTION — the rename + flag
 *                        pair together are the atomic completion marker
 *                        lib/domain-split-boot-assertion.js's Gate 4 already
 *                        expects (readDomainRoutingFlags reads this exact
 *                        key).
 *   4. reclaim         — reclaimDomain(): deferred, grace-guarded DROP of the
 *                        `_retired_split__*` tables once a domain has been
 *                        flipped for >= a grace window. No VACUUM (v10's
 *                        established rule — freed pages return to the
 *                        freelist and are reabsorbed by ongoing firehose
 *                        appends, db.js:5376-5378).
 *
 * Kill-safety: every step re-derives its next action from
 * ctm_domain_split_state (never from an in-memory cursor), every DDL
 * statement is IF NOT EXISTS / rename-if-exists / DROP IF EXISTS, every row
 * copy is INSERT OR IGNORE with a persisted cursor, and the rename+flip is one
 * transaction. A kill at ANY point leaves a domain either fully at its last
 * completed phase or, at worst, mid-batch-copy with a persisted cursor a
 * re-run picks up exactly where it left off (never a partial rename: the
 * rename transaction is all-or-nothing per SQLite's transaction semantics,
 * and the loop that builds it is itself rename-if-exists so a second run
 * after a kill DURING that transaction — which SQLite already guarantees
 * rolled back whole — just redoes the same idempotent renames).
 *
 * ---------------------------------------------------------------------------
 * Why `settings` is the one table that NEVER extracts (see NEVER_SPLIT_TABLES
 * below), despite being classified 'core' in db-domains.js's TABLE_DOMAINS:
 *
 * `schema_version` (db.js's getSchemaVersion/setSchemaVersion) and the very
 * `domain_routing_flip:<domain>` flag this migration itself writes at flip
 * time both live as rows IN the `settings` table, read/written via db.js's
 * plain, un-domain-routed getDb() handle (i.e. the BASE file) from thousands
 * of call sites across the whole ~17k-line db.js that this stage does not
 * (and a later "burn the boundary to zero" phase eventually will) rewire to a
 * domain-aware handle. If `settings` were extracted+renamed away from the
 * base file at core's flip, EVERY one of those call sites — including
 * db.js's own migration ladder — would start seeing "no such table" the
 * instant core flips: a self-inflicted, migration-caused outage, and a
 * chicken-and-egg for the flip flag itself (you cannot read whether core has
 * flipped from a settings row that only exists once core has NOT flipped).
 * `settings` is small, boot-critical, cross-domain control-plane bookkeeping
 * — not user content — and stays physically resident in the base/firehose
 * file forever, by design, regardless of any domain's flip state. Its
 * TABLE_DOMAINS classification ('core') is preserved unchanged because it is
 * still correct for OP_META/Gate 2's LOGICAL write-domain purposes (a future
 * fully-domain-routed write path, once every call site is converted, is
 * expected to route setSetting-family writes to core.db too — that is out of
 * scope here). lib/domain-split-boot-assertion.js's Gate 4 has a matching physical
 * exemption (ALWAYS_BASE_RESIDENT_TABLES) so a live `settings` table in the
 * base file is never flagged as a post-flip dual-write hazard.
 */



{ const __split_t = require('../../error-sink'); S.createErrorSink = __split_t.createErrorSink; }

{ const __split_t = require('../../db-domains'); S.TABLE_DOMAINS = __split_t.TABLE_DOMAINS; S.BASE_RESIDENT_TABLES = __split_t.BASE_RESIDENT_TABLES; S.FTS_REBUILD_SQL = __split_t.FTS_REBUILD_SQL; }
{ const __split_t = require('../../domain-db-paths'); S.resolveDomainDbPath = __split_t.resolveDomainDbPath; }
{ const __split_t = require('../../domain-base-resident-sweep'); S.sweepBaseResidentStrays = __split_t.sweepBaseResidentStrays; }


S.errorSink = S.createErrorSink({ name: 'domain-split-migration' });

// Must match lib/domain-split-boot-assertion.js's ROUTING_FLAG_SETTING_PREFIX
// exactly — that module is the reader, this module is the (only) writer.


// See the module doc's "Why `settings` is the one table that NEVER extracts"
// section above.
S.NEVER_SPLIT_TABLES = S.BASE_RESIDENT_TABLES; // canonical set from db-domains.js

// firehose never moves — only these two are ever extracted.
S.EXTRACTABLE_DOMAINS = Object.freeze(['core', 'telemetry']);

S.PHASES = Object.freeze(['enrolled', 'copying', 'copied', 'verified', 'flipped', 'reclaimed']);

// ---------------------------------------------------------------------------
// --unpark — an explicit, offline, operator-
// invoked repair for a domain parked by DOMAIN_SPLIT_CLASSIFICATION_UNSAFE
// when the ONLY drift is a table db.js's legacy-table guards are known to
// recreate post-flip (the recreation bug is itself fixed at its source; this is the
// repair for damage a pre-fix boot already did) or a table that is simply
// empty in the sibling — i.e. nothing would be lost by teaching table_list
// about it. Anything else refuses: this is a narrow, evidence-gated escape
// hatch from reconcileEnrolledDomain's terminal-phase-immutability rule, NOT
// a general "trust the operator" override.
// ---------------------------------------------------------------------------

// Tables db.js's legacy-table guards are known to (pre-fix) recreate
// inside a routed sibling file when their existence probe false-negatives
// against the base file post-flip. --unpark treats one of these appearing as
// unexpected `added` drift as safe to absorb into table_list REGARDLESS of its
// row count (a duplicated prompts_fts is exactly the damage this repair
// exists for) — every other unexpected table must additionally be empty in the
// sibling (see computeUnparkPlan) to be treated as safe.
S.LEGACY_RECREATED_SHELL_TABLES = Object.freeze(new Set([
  'sessions', 'prompts_fts', 'session_index', 'skill_usage', 'session_analyses_fts',
]));

// Pure delay-computation for server.js's single self-rescheduling reclaim wake-up timer: given
// the earliest timestamp a flipped-but-not-yet-reclaimed domain becomes eligible for reclaim
// (db.js's advanceDomainSplitMigration `reclaimPendingUntil`), returns how many ms from `now` to
// wait before re-arming the coop-scheduler job. A 60s floor avoids an immediate/zero/negative
// delay (e.g. `pendingUntil` already in the past, or clock skew) hammering a setTimeout(0) loop;
// the clamp to Node's max signed 32-bit setTimeout delay (2^31-1 ms, ~24.8 days) avoids the
// silent 1ms-timeout bug Node has for delays that overflow a 32-bit int — a 72h+ grace window
// alone wouldn't overflow, but a custom CTM_DB_DOMAIN_SPLIT_RECLAIM_GRACE_MS could push it well
// past that. Extracted here (not inlined in server.js) so it's unit-testable without loading
// server.js, which tests in this repo generally cannot require directly.


S.__module.exports = {
  setErrorSink: functions1.setErrorSink,
  RETIRED_PREFIX,
  SPLIT_STATE_TABLE,
  ROUTING_FLAG_SETTING_PREFIX,
  NEVER_SPLIT_TABLES: S.NEVER_SPLIT_TABLES,
  EXTRACTABLE_DOMAINS: S.EXTRACTABLE_DOMAINS,
  PHASES: S.PHASES,
  ensureSplitStateSchema: functions1.ensureSplitStateSchema,
  getDomainSplitState: functions1.getDomainSplitState,
  getAllDomainSplitStates: functions1.getAllDomainSplitStates,
  isDomainFlipped: functions1.isDomainFlipped,
  listFlippedDomains: functions1.listFlippedDomains,
  cloneTableSchema: functions1.cloneTableSchema,
  isFtsTable: functions1.isFtsTable,
  rebuildFtsIndex: functions1.rebuildFtsIndex,
  extractableTablesForDomain: functions1.extractableTablesForDomain,
  currentClassificationHash: functions1.currentClassificationHash,
  computeClassificationDelta: functions1.computeClassificationDelta,
  LEGACY_RECREATED_SHELL_TABLES: S.LEGACY_RECREATED_SHELL_TABLES,
  computeUnparkPlan: functions1.computeUnparkPlan,
  applyUnpark: functions1.applyUnpark,
  reconcileEnrolledDomain: functions1.reconcileEnrolledDomain,
  enrollOrFastForwardDomain: functions1.enrollOrFastForwardDomain,
  runBootEnroll: functions1.runBootEnroll,
  runClassificationReconcile: functions1.runClassificationReconcile,
  readClassificationBlocks: functions1.readClassificationBlocks,
  preSplitBackupPath: functions1.preSplitBackupPath,
  ensurePreSplitBackup: functions1.ensurePreSplitBackup,
  restorePreSplitBackup: functions1.restorePreSplitBackup,
  copyDomainStep: functions1.copyDomainStep,
  runCopyToCompletion: functions1.runCopyToCompletion,
  syncTableDelta: functions1.syncTableDelta,
  verifyDomain: functions1.verifyDomain,
  flipDomain: functions1.flipDomain,
  finalizeConvergingCutover: functions2.finalizeConvergingCutover,
  rollbackFlip: functions2.rollbackFlip,
  reclaimDomain: functions2.reclaimDomain,
  reclaimTimerDelayMs: functions2.reclaimTimerDelayMs,
  resolveDomainDbPath: S.resolveDomainDbPath, // re-exported for callers that only need this module
};