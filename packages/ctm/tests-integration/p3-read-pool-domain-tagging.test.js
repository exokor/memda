'use strict';

// P3 read-pool domain-TAGGING proof (the follow-up to the read-pool
// routing MECHANISM — server.js's _domainRouteReadPayload, applied at both
// _runReadPoolOp and _offthreadRead). That mechanism was a no-op until read
// ops carried an OP_META.domain tag; this test proves the tags actually
// route, for a representative core op (getAllSessionsData) and a
// representative telemetry op (readSessionDiagnostics):
//
//   1. dal.resolveDomain(op) resolves the tag OP_META carries for each op
//      (packages/shared/storage/contract.js) — the exact lookup
//      _domainRouteReadPayload performs.
//   2. dal.resolveFlipAwareReadDbPath(domain, base) — the exact resolution
//      _domainRouteReadPayload performs once a domain is real — stays on the
//      BASE file pre-flip (flag on, not yet flipped: never route to an
//      empty/stale sibling ahead of the real migration).
//   3. After driving the REAL migration engine (lib/domain-split-migration.js
//      enroll -> copy -> verify -> flip, the same engine every other P3 slice
//      test uses) to physically flip BOTH core and telemetry, the resolved
//      path is the domain's SIBLING file, and — the proof that matters —
//      dispatching the op through a REAL read-pool worker (workers/read-pool-
//      worker.js, via lib/read-pool-client.js, exactly server.js's dispatch
//      choke points) with that resolved dbPath reads the migrated data back
//      from the sibling, not the base (whose table was renamed away by the
//      flip — the base file no longer HAS a live copy to accidentally read).
//   4. Flag-OFF identity: with CTM_DB_DOMAIN_SPLIT off, resolveFlipAwareReadDbPath
//      resolves to the base file regardless of the (already-flipped) settings
//      state — the mechanism's flag-off early return is provably inert, byte-
//      identical to the pre-routing-mechanism behavior.
//
// Also asserts the STATIC OP_META wiring for a broader sample of ops from the
// audit (both tagged and deliberately left untagged), as a regression net
// against a future accidental tag/untag.
//
// Isolated temp DB; never bare db.initDb(); never the real DB path.

const { test, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const Database = require('better-sqlite3');

const db = require('../db.js');
const dal = require('../lib/dal');
const mig = require('../lib/domain-split-migration.js');
const { createReadPoolClient } = require('../lib/read-pool-client');

after(() => {
  dal.reset();
});

test('P3 read-pool domain tagging: static OP_META wiring for the audited ops', () => {
  // Tagged core (single-domain, non-settings-mixed — see the audit comment
  // block in packages/shared/storage/contract.js above these entries).
  assert.equal(dal.resolveDomain('getAllSessionsData'), 'core');
  assert.equal(dal.resolveDomain('listPrompts'), 'core');
  assert.equal(dal.resolveDomain('getSessionRowMetadata'), 'core');
  assert.equal(dal.resolveDomain('searchSessionConversations'), 'core');
  assert.equal(dal.resolveDomain('titleCandidates'), 'core');
  assert.equal(dal.resolveDomain('auditRelink'), 'core');

  // Tagged telemetry.
  assert.equal(dal.resolveDomain('readSessionDiagnostics'), 'telemetry');
  assert.equal(dal.resolveDomain('latestContextTruthBatch'), 'telemetry');
  assert.equal(dal.resolveDomain('readCanonicalAgentEvents'), 'telemetry');
  assert.equal(dal.resolveDomain('listPromptExecutions'), 'telemetry');

  // Deliberately LEFT UNTAGGED — regression net so a future edit can't
  // silently tag a firehose-base or genuinely cross-domain read.
  // Firehose-only (base is always correct; tagging would be a no-op but the
  // audit's convention is to leave these untagged).
  assert.equal(dal.resolveDomain('getSessionMessagesArray'), null);
  assert.equal(dal.resolveDomain('getSessionMessagesPage'), null);
  assert.equal(dal.resolveDomain('readConversationImportDiagnostics'), null);
  // Cross-domain (JOIN or payload-polymorphic — see the callsite inventory).
  assert.equal(dal.resolveDomain('getCanonicalConversationResponse'), null);
  assert.equal(dal.resolveDomain('listSessionRowMetadata'), null);
  assert.equal(dal.resolveDomain('searchSessionFtsCorpus'), null);
  assert.equal(dal.resolveDomain('requestControlRead'), null);
  assert.equal(dal.resolveDomain('readControlSnapshot'), null);
  assert.equal(dal.resolveDomain('readRuntimeProjection'), null);
  assert.equal(dal.resolveDomain('promptHarvestStats'), null);
  assert.equal(dal.resolveDomain('ctmSessionMemorySearch'), null);
});

test('P3 read-pool domain tagging follows the flip: getAllSessionsData (core) and readSessionDiagnostics (telemetry) route to their sibling files and read the migrated data back', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-p3-read-pool-tagging-'));
  const base = path.join(dir, 'task-manager.db');
  let coreSib;
  let telemetrySib;
  let pool;
  t.after(async () => {
    if (pool) await pool.close();
    try { if (coreSib) coreSib.close(); } catch { /* ignore */ }
    try { if (telemetrySib) telemetrySib.close(); } catch { /* ignore */ }
    try { db.closeDb({ checkpointMode: 'NONE' }); } catch { /* ignore */ }
    fs.rmSync(dir, { recursive: true, force: true });
    delete process.env.CTM_DB_DOMAIN_SPLIT;
  });

  process.env.CTM_DB_DOMAIN_SPLIT = '0';
  db.initDb(base);

  // Seed core (ctm_sessions/agent_sessions — getAllSessionsData's tables) and
  // telemetry (session_diagnostics, via the real write helper) BEFORE
  // flag-on init, so neither domain is empty (an empty domain fast-flips
  // immediately, which would skip the pre-flip base-routing assertion below —
  // the same discipline every other P3 slice test in this file family uses).
  const seedDb = db.getDb();
  seedDb.prepare('INSERT INTO ctm_sessions (id, title, starred) VALUES (?, ?, 0)').run('p3rp-s1', 'read-pool tagging seed');
  seedDb.prepare(
    'INSERT INTO agent_sessions (agent_session_id, ctm_session_id, provider) VALUES (?, ?, ?)'
  ).run('p3rp-agent-1', 'p3rp-s1', 'claude');
  db.addSessionDiagnostic('p3rp-s1', 'seed_event', { note: 'read-pool tagging' });
  db.closeDb({ checkpointMode: 'NONE' });

  process.env.CTM_DB_DOMAIN_SPLIT = '1';
  db.initDb(base);
  const baseDb = db.getDb();

  // (2) Flag ON but NOT YET FLIPPED: the mechanism's own resolver must still
  // answer with the base file for both tagged ops — a real domain resolved,
  // but resolveFlipAwareReadDbPath refuses to route ahead of the real flip.
  assert.equal(dal.resolveDomain('getAllSessionsData'), 'core');
  assert.equal(dal.resolveFlipAwareReadDbPath('core', base), base, 'pre-flip: core read routes to base (data has not moved yet)');
  assert.equal(dal.resolveDomain('readSessionDiagnostics'), 'telemetry');
  assert.equal(dal.resolveFlipAwareReadDbPath('telemetry', base), base, 'pre-flip: telemetry read routes to base (data has not moved yet)');

  // Drive the REAL migration engine for both domains.
  coreSib = new Database(path.join(dir, 'core.db'));
  coreSib.pragma('foreign_keys = ON');
  mig.enrollOrFastForwardDomain(baseDb, coreSib, 'core');
  mig.runCopyToCompletion(baseDb, coreSib, 'core', { batchSize: 500 });
  const coreVerify = mig.verifyDomain(baseDb, coreSib, 'core');
  assert.ok(coreVerify.ok, `verify core: ${JSON.stringify(coreVerify)}`);
  mig.flipDomain(baseDb, 'core');

  telemetrySib = new Database(path.join(dir, 'telemetry.db'));
  telemetrySib.pragma('foreign_keys = ON');
  mig.enrollOrFastForwardDomain(baseDb, telemetrySib, 'telemetry');
  mig.runCopyToCompletion(baseDb, telemetrySib, 'telemetry', { batchSize: 500 });
  const telemetryVerify = mig.verifyDomain(baseDb, telemetrySib, 'telemetry');
  assert.ok(telemetryVerify.ok, `verify telemetry: ${JSON.stringify(telemetryVerify)}`);
  mig.flipDomain(baseDb, 'telemetry');

  // (3a) Post-flip: the mechanism's resolver now points at each sibling file.
  const routedCorePath = dal.resolveFlipAwareReadDbPath('core', base);
  assert.equal(routedCorePath, path.join(dir, 'core.db'), 'post-flip: core read routes to core.db');
  const routedTelemetryPath = dal.resolveFlipAwareReadDbPath('telemetry', base);
  assert.equal(routedTelemetryPath, path.join(dir, 'telemetry.db'), 'post-flip: telemetry read routes to telemetry.db');

  // Sanity: the base file no longer has a live copy of either table (renamed
  // away by the flip) — so a read against the ROUTED path is not merely
  // "also correct," it is the ONLY place the live data still exists.
  assert.equal(
    baseDb.prepare("SELECT COUNT(*) n FROM sqlite_master WHERE type='table' AND name='ctm_sessions'").get().n,
    0,
    'post-flip: ctm_sessions no longer live in base (renamed away)',
  );
  assert.equal(
    baseDb.prepare("SELECT COUNT(*) n FROM sqlite_master WHERE type='table' AND name='session_diagnostics'").get().n,
    0,
    'post-flip: session_diagnostics no longer live in base (renamed away)',
  );

  // (3b) The proof that matters: dispatch the REAL read-pool op (same worker
  // code server.js's _runReadPoolOp/_offthreadRead dispatch into, via the
  // same client) with the payload.dbPath the mechanism computed, and confirm
  // it reads the migrated seed data back from the sibling.
  pool = createReadPoolClient({ size: 1, requestTimeoutMs: 10000 });
  await pool.start();

  const sessionsResult = await pool.request('getAllSessionsData', { dbPath: routedCorePath });
  assert.equal(sessionsResult.rows.length, 1, 'getAllSessionsData read the seeded row through the routed core.db path');
  assert.equal(sessionsResult.rows[0].id, 'p3rp-s1');
  assert.equal(sessionsResult.rows[0].title, 'read-pool tagging seed');
  assert.equal(sessionsResult.rows[0].agent_session_ids, 'p3rp-agent-1', 'agent_sessions join also served from core.db');

  const diagnosticsResult = await pool.request('readSessionDiagnostics', {
    dbPath: routedTelemetryPath,
    sessionId: 'p3rp-s1',
    limit: 10,
  });
  assert.equal(diagnosticsResult.diagnostics.length, 1, 'readSessionDiagnostics read the seeded row through the routed telemetry.db path');
  assert.equal(diagnosticsResult.diagnostics[0].event, 'seed_event');
  assert.equal(diagnosticsResult.diagnostics[0].note, 'read-pool tagging', 'details_json payload round-tripped from telemetry.db');

  // Un-routed dispatch control: the SAME op dispatched with the base path must ALSO succeed —
  // the worker's own flip-aware router (_readonlyRoutedDb) reads flip state from base settings
  // and reaches the sibling file. This previously asserted a REJECTION, but that rejection only
  // happened because the earlier sibling-path dispatches above poisoned the worker's flip memo
  // (their settings probe throws — sibling files have no settings table — and the old code
  // cached that failure as "not flipped" for 2s). That stale caching was the defect; a failed
  // probe is no longer cached, so base-path dispatches now route correctly regardless of what
  // ran before them.
  const unroutedResult = await pool.request('getAllSessionsData', { dbPath: base });
  assert.equal(unroutedResult.rows.length, 1, 'base-path dispatch is rescued by worker-side flip routing');
  assert.equal(unroutedResult.rows[0].id, 'p3rp-s1');

  // (4) Flag-OFF identity: even though this same process/DB has REAL flip
  // state recorded in settings, turning the split flag off must make the
  // resolver ignore it entirely and answer with the base file — proving
  // _domainRouteReadPayload's flag-off early return (`!_domainSplitEnabled()`)
  // is genuinely inert, not merely "usually returns the same answer."
  process.env.CTM_DB_DOMAIN_SPLIT = '0';
  assert.equal(dal.resolveFlipAwareReadDbPath('core', base), base, 'flag-off: core read resolves to base regardless of flip state');
  assert.equal(dal.resolveFlipAwareReadDbPath('telemetry', base), base, 'flag-off: telemetry read resolves to base regardless of flip state');
});
