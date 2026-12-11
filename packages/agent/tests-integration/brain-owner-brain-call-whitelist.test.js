'use strict';
// The four readonly loops' converted write sites now
// route through packages/agent/loops/brain-write.js -> parent-brain-owner-client.js's
// brainCall -> the daemon's brain-owner-worker.js `_brainCall` RPC. That RPC
// only executes a method on brain.js (or a CUSTOM_BRAIN_CALLS entry) if it's
// in BRAIN_CALL_WHITELIST — this test proves the base methods added,
// plus commitThinkExtraction (a CUSTOM_BRAIN_CALLS batch, not
// a bare brain.js export) are all on that list, and that an off-list method still
// rejects with MEMDA_BRAIN_CALL_FORBIDDEN.
//
// Dropped appendTaskEvent from both the whitelist and this
// mirror: its accessor and the `task_events` table it wrote are gone (brain
// migration 99), so the op no longer exists to whitelist.
//
// Migration 97 removed seven rows with the tables behind them:
// updateTask / insertTask / insertTaskRun / updateTaskRun /
// insertTaskNotification / insertBriefingItem / updateBriefingItem. They are
// dropped from both lists below rather than stubbed — the ops no longer exist on
// brain.js, so the live-enforcement suite would fail on the call, not the gate.
//
// brain-owner-worker.js has no module.exports (it's a worker-thread
// entrypoint, not a library), so the only way to exercise `_brainCall`'s
// actual enforcement is through a real owner worker + client, same pattern
// as tests-e2e/brain-rpc.test.js's "owner worker brainCall op" suite.

const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const whitelistModule = require('../brain/owner-call-whitelist');
const { BRAIN_CALL_WHITELIST } = whitelistModule;
const { OWNER_METHOD_PRIORITY, ownerPriorityFor } = require('../lib/brain-owner-op-priority');

// ONE source-derived parse of the worker's CUSTOM_BRAIN_CALLS keys, shared by
// the exhaustiveness check below and the OWNER_METHOD_PRIORITY "owner can execute it" check.
// It reads the literal's body and collects every top-level key, so a newly added custom call
// that nobody added to BRAIN_CALL_WHITELIST fails a test instead of throwing
// MEMDA_BRAIN_CALL_FORBIDDEN on live traffic — which is exactly what the content-addressed-store
// commits did with nine embeddingCas* entries.
//
// The older whole-file `/^\s+([A-Za-z]+): \(args\) =>/gm` scan this replaces parsed only 76 of
// the 89 keys: `\s+` let a match start on one line and run into the next (swallowing keys), the
// `\(args\) =>` value shape missed the no-arg `() =>` entries, and the key sharing the opening
// `{` line is not at a line start. It named only 7 of the nine. `[ \t]+` (not `\s+`) keeps the
// anchor on the line's own indent, and the name charset includes `_` so a probe key like
// `__probeUnlisted` is parsed too.
//
// The table itself now lives in workers/brain-owner-custom-calls.js (brain-owner-worker.js sat
// under its file-size ceiling); the callers below pass that module's source. The declaration is still
// spelled `const CUSTOM_BRAIN_CALLS = { ... };` -- only its closing brace is indented inside the
// factory -- so the closing-brace anchor tolerates leading whitespace.
function parseCustomBrainCallKeys(workerSource) {
  const declaration = /const CUSTOM_BRAIN_CALLS = \{([\s\S]*?)\n[ \t]*\};/.exec(workerSource);
  if (!declaration) return new Set();
  return new Set([...declaration[1].matchAll(/^[ \t]+([A-Za-z_][A-Za-z0-9_]*):/gm)].map((m) => m[1]));
}

const BASE_WHITELISTED_METHODS = [
  'insertKnowledge',
  'insertQuestion',
  'updateMemoryClassification',
  'updateMemoryExtraction',
  'upsertCheckpoint',
  'setKv',
  'insertChatMessage',
  'insertDailySummary',
  'updateKnowledgeStatus',
  'commitThinkExtraction',
];

// The remaining scheduler worker-job
// modules' converted write sites — memory/consolidation.js,
// memory/session-ingest-service.js, skills/skill-planner.js
// (+ lib/service-alert-store.js via skill-planner's kvStore shim),
// eval/evaluator.js, eval/aggregator.js, eval/promoter.js,
// evaluation/learner.js, and eval/harvester.js.
const SCHEDULER_WHITELISTED_METHODS = [
  'markMemoryConsolidated',
  'updateMemoryMetadata',
  'updateMemory',
  'insertMemory',
  'commitConversationProjectionV2',
  'setKv',
  'answerQuestion',
  'insertSkillExecution',
  'updateSkill',
  'updateSkillStats',
  'recordSkillLastDecision',
  'recordSkillLastDecisions',
  'updateShadowResultEval',
  'upsertModelTaskScore',
  'setModelDefault',
  'insertShadowResult',
  'updateHarvestState',
  'insertCodingSession',
  'backfillClassifyBatch',
  'backfillEntityLinkBatch',
  'commitEntityLinks',
  'insertAgentRunnerEvaluation',
  'insertBenchmarkResult',
  'upsertModelRegistryEntry',
  'syncSkillReference',
  'deleteMemory',
  'markBenchmarkGenerated',
  'insertModelEvaluation',
];

// The helper-rules record's four writes. The
// HTTP layer, the watcher path and the daily probe tick all reach them
// through brainWrite, and the scheduler-side callers run in the read-only worker, so the
// owner worker must be able to execute every one of them. A later change adds the fifth
// (helperRulesSetGrade): the spot-check grader's verdict, written from the same read-only
// lead-call hook. A later change adds the sixth and seventh: the close path resolves
// an open explore row BY worker id — the lead-call hook is the caller, so it never holds the id
// a restart would lose — and the one-time relabel/recovery pass.
const HELPER_RULES_WHITELISTED_METHODS = [
  'helperRulesRecordOutcome',
  'helperRulesCloseOutcome',
  'helperRulesSetCellState',
  'helperRulesDailyTick',
  'helperRulesSetGrade',
  'helperRulesCloseOutcomeByWorker',
  'helperRulesRelabel',
];

// The nine content-addressed vector-store writes the CAS commits added to
// CUSTOM_BRAIN_CALLS. Runtime
// workers reach them through embeddings/vector-store.js `_writeCustom` and
// embeddings/cas-cutover.js; before they were on the owner whitelist, every such write threw
// MEMDA_BRAIN_CALL_FORBIDDEN — which is why the live gate test below is not a stub.
const EMBEDDING_CAS_WHITELISTED_METHODS = [
  'embeddingCasEnsureVecTable',
  'embeddingCasPut',
  'embeddingCasLink',
  'embeddingCasGc',
  'embeddingCasEnsureWaits',
  'embeddingCasWaitRecord',
  'embeddingCasWaitClear',
  'embeddingCasLegacyInt8Upsert',
  'embeddingCasRetireLegacy',
];

describe('brain-owner-worker BRAIN_CALL_WHITELIST', () => {
  it('exports the base + commitThinkExtraction methods', () => {
    assert.ok(BRAIN_CALL_WHITELIST instanceof Set, 'BRAIN_CALL_WHITELIST must be exported as a Set');
    for (const method of BASE_WHITELISTED_METHODS) {
      assert.ok(BRAIN_CALL_WHITELIST.has(method), `expected "${method}" in BRAIN_CALL_WHITELIST`);
    }
  });

  it('exports every scheduler worker-job method', () => {
    for (const method of SCHEDULER_WHITELISTED_METHODS) {
      assert.ok(BRAIN_CALL_WHITELIST.has(method), `expected "${method}" in BRAIN_CALL_WHITELIST`);
    }
  });

  it('exports every helper-rules method, as a CUSTOM_BRAIN_CALLS key', () => {
    const customWrites = require('../loops/brain-custom-writes');
    for (const method of HELPER_RULES_WHITELISTED_METHODS) {
      assert.ok(BRAIN_CALL_WHITELIST.has(method), `expected "${method}" in BRAIN_CALL_WHITELIST`);
      assert.equal(typeof customWrites[method], 'function', `${method} must be a CUSTOM_BRAIN_CALLS export`);
    }
  });

  describe('live _brainCall enforcement', () => {
    let tempDir;
    let client;

    before(async () => {
      tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-brain-call-whitelist-'));
      const { createBrainOwnerWorkerClient } = require('../lib/brain-owner-worker-client');
      client = createBrainOwnerWorkerClient({
        dbPath: path.join(tempDir, 'brain.db'),
        requestTimeoutMs: 0, // no request timer: a real process must not race a wall-clock deadline under host load
        logger: { log: () => {}, warn: () => {}, error: () => {} },
      });
    });

    after(async () => {
      try { await client.close(); } catch { /* expected: close() on an already-degraded/closed worker must not fail the test teardown */ }
      if (tempDir) fs.rmSync(tempDir, { recursive: true, force: true });
    });

    it('every base method is accepted by the whitelist gate (fails, if at all, on business-logic args, never "not whitelisted")', async () => {
      for (const method of BASE_WHITELISTED_METHODS) {
        try {
          await client.brainCall(method, []);
        } catch (err) {
          assert.doesNotMatch(
            String(err.message || ''),
            /not whitelisted/,
            `"${method}" should be whitelisted (business-logic arg errors are fine here)`,
          );
        }
      }
    });

    it('every scheduler method is accepted by the whitelist gate (fails, if at all, on business-logic args, never "not whitelisted")', async () => {
      for (const method of SCHEDULER_WHITELISTED_METHODS) {
        try {
          await client.brainCall(method, []);
        } catch (err) {
          assert.doesNotMatch(
            String(err.message || ''),
            /not whitelisted/,
            `"${method}" should be whitelisted (business-logic arg errors are fine here)`,
          );
        }
      }
    });

    it('every helper-rules method is accepted by the whitelist gate', async () => {
      for (const method of HELPER_RULES_WHITELISTED_METHODS) {
        try {
          await client.brainCall(method, []);
        } catch (err) {
          assert.doesNotMatch(
            String(err.message || ''),
            /not whitelisted/,
            `"${method}" should be whitelisted (business-logic arg errors are fine here)`,
          );
        }
      }
    });

    // The nine content-addressed-store writes reach the owner over the real
    // IPC gate. A stubbed brainCall is exactly what hid this class of bug before, so
    // this goes through the same worker + client the daemon uses.
    it('every embeddingCas* method is accepted by the whitelist gate', async () => {
      for (const method of EMBEDDING_CAS_WHITELISTED_METHODS) {
        try {
          await client.brainCall(method, []);
        } catch (err) {
          assert.doesNotMatch(
            String(err.message || ''),
            /not whitelisted/,
            `"${method}" should be whitelisted (business-logic arg errors are fine here)`,
          );
        }
      }
    });

    it('a non-whitelisted method rejects with MEMDA_BRAIN_CALL_FORBIDDEN', async () => {
      await assert.rejects(
        () => client.brainCall('closeDb', []),
        (err) => {
          assert.equal(err.code, 'MEMDA_BRAIN_CALL_FORBIDDEN');
          assert.match(err.message, /not whitelisted/);
          return true;
        },
      );
    });

    it('the deprecated physical-maintenance owner operation rejects with MEMDA_OFFLINE_MAINTENANCE_REQUIRED', async () => {
      await assert.rejects(
        () => client.brainCall('runDbOptimizeMigration', []),
        (err) => {
          assert.equal(err.code, 'MEMDA_OFFLINE_MAINTENANCE_REQUIRED');
          assert.match(err.message, /offline maintenance/i);
          return true;
        },
      );
    });

    // The reversible audit rides the SAME owner seam.
    // commitAgentMemoryAudit is a CUSTOM_BRAIN_CALLS entry, so the owner worker executes the one
    // immediate transaction on its own write connection — this is the real IPC path the CLI's
    // --apply/--restore depends on, end to end (no second writer is ever opened).
    describe('agent memory audit', () => {
      const Database = require('better-sqlite3');
      const createAgentMemoryAudit = require('../brain/agent-memory-audit');
      // Lazy: the suite body is evaluated before the enclosing before() creates tempDir.
      const openReadonly = () => new Database(path.join(tempDir, 'brain.db'), { readonly: true, fileMustExist: true });
      const markFrom = (db) => db.prepare('SELECT COALESCE(MAX(rowid), 0) AS m FROM knowledge').get().m;

      // Regression contract: a REFUSED LEGACY CODING TYPE in the source
      // list is UNKNOWN AUTHORITY — a coding transcript's own type cannot prove who composed it — so
      // the row is report-only. Reading that "not owner-attributed" as "clean, non-owner, safe to
      // clean up" is exactly the bug this pins: the retired-heuristic rule must NOT quarantine it.
      // The whole path is the production one: the evidence is written by the real owner worker over
      // the IPC gate, and the classification comes from the real manifest builder.
      it('reports a refused legacy coding type as unknown authority — report-only, never noise', async () => {
        const before = openReadonly();
        let after;
        try { after = markFrom(before); } finally { before.close(); }

        const evidence = await client.brainCall('insertMemory', [{
          source: 'coding_session', memory_type: 'coding_session_assistant_message',
          direction: 'inbound', content: 'refused-legacy-coding-type evidence',
          timestamp: '2026-05-02T00:00:10.000Z',
        }]);
        assert.ok(evidence.result && evidence.result.id, 'the owner inserted the evidence memory');
        const inserted = await client.brainCall('insertKnowledge', [{
          category: 'work', subject: 'refused-legacy-coding-type', predicate: 'p', object: 'o',
          extraction_method: 'heuristic', metadata_json: '{"k":1}',
          source_memory_ids: JSON.stringify([evidence.result.id]),
        }]);
        const refusedKnowledgeId = inserted.result.id;

        const reader = openReadonly();
        let manifest;
        try {
          manifest = createAgentMemoryAudit({ getDb: () => reader }).buildAuditManifest({ afterRowid: after });
        } finally { reader.close(); }

        // The page is scoped to the one row this case wrote, so the counts below are attributable to
        // it alone: classified `unsupported` (the manifest's own name for report-only), never `noise`.
        assert.equal(manifest.page.scanned, 1, 'the page holds exactly the refused-type knowledge row');
        assert.deepEqual(manifest.candidates, [],
          'unknown authority produces NO candidate — a refusal is never a cleanup decision');
        assert.equal(manifest.page.classification_counts.unsupported, 1,
          'the row is reported as unsupported (report-only), so its reason cannot be mistaken for noise');
        assert.equal(manifest.page.classification_counts.noise, 0, 'a refused legacy coding type is never noise');
        assert.equal(manifest.candidates.some((c) => c.id === refusedKnowledgeId), false);

        const verify = openReadonly();
        const row = verify.prepare('SELECT status FROM knowledge WHERE id = ?').get(refusedKnowledgeId);
        verify.close();
        assert.equal(row.status, 'active', 'report-only: the row is untouched');
      });

      it('quarantines and restores a retired-heuristic row through the owner worker', async () => {
        const ro = openReadonly();
        let after;
        let databaseId;
        try {
          after = markFrom(ro);
          databaseId = createAgentMemoryAudit({ getDb: () => ro }).databaseId();
        } finally {
          ro.close();
        }

        // The evidence type is an explicit NON-OWNER type that is still SUPPORTED evidence: it says
        // "a machine composed this" (never a refused legacy coding type, whose author is merely
        // unknown), which is what lets the retired-heuristic row below become a real noise candidate.
        const evidence = await client.brainCall('insertMemory', [{
          source: 'coding_session', memory_type: 'assistant_message',
          direction: 'inbound', content: 'owner-ipc evidence',
          timestamp: '2026-05-02T00:00:00.000Z',
        }]);
        assert.ok(evidence.result && evidence.result.id, 'the owner inserted the evidence memory');
        const inserted = await client.brainCall('insertKnowledge', [{
          category: 'work', subject: 'owner-ipc', predicate: 'p', object: 'o',
          extraction_method: 'heuristic', metadata_json: '{"k":1}',
          source_memory_ids: JSON.stringify([evidence.result.id]),
        }]);
        const knowledgeId = inserted.result.id;

        const reader = openReadonly();
        let manifest;
        try {
          const audit = createAgentMemoryAudit({ getDb: () => reader });
          assert.equal(audit.databaseId(), databaseId, 'the same file is the same database identity');
          manifest = audit.buildAuditManifest({ afterRowid: after });
        } finally {
          reader.close();
        }
        assert.equal(manifest.database_id, databaseId);
        assert.deepEqual(manifest.candidates.map((c) => c.id), [knowledgeId]);
        assert.equal(manifest.candidates[0].classification, 'noise');

        const applied = await client.brainCall('commitAgentMemoryAudit', [{ action: 'quarantine', manifest }]);
        assert.equal(applied.result.ok, true);
        assert.equal(applied.result.action, 'quarantine');
        assert.equal(applied.result.quarantined, 1);

        const check = openReadonly();
        const quarantined = check.prepare('SELECT status, metadata_json FROM knowledge WHERE id = ?').get(knowledgeId);
        check.close();
        assert.equal(quarantined.status, 'disputed');
        assert.equal(JSON.parse(quarantined.metadata_json).agent_memory_audit.manifest_id, manifest.manifest_id);

        // The same manifest replayed through the owner writes nothing.
        const replay = await client.brainCall('commitAgentMemoryAudit', [{ action: 'quarantine', manifest }]);
        assert.equal(replay.result.quarantined, 0);
        assert.equal(replay.result.replayed, 1);

        const restored = await client.brainCall('commitAgentMemoryAudit', [{ action: 'restore', receipt: applied.result }]);
        assert.equal(restored.result.ok, true);
        assert.equal(restored.result.restored, 1);

        const back = openReadonly();
        const row = back.prepare('SELECT status, metadata_json FROM knowledge WHERE id = ?').get(knowledgeId);
        back.close();
        assert.equal(row.status, 'active');
        assert.equal(row.metadata_json, '{"k":1}', 'the original metadata bytes come back exactly');
      });

      it('refuses an unknown action without touching the database', async () => {
        const result = await client.brainCall('commitAgentMemoryAudit', [{ action: 'delete-everything' }]);
        assert.deepEqual(result.result, { ok: false, reason: 'invalid_action' });
      });
    });

    // The NARROW note-maintenance supersede. The
    // same-set guard must run in the process that OWNS the write — the owner worker — on the rows as
    // they are at write time, so a caller cannot bypass it by handing the op two ids from different
    // sets. The bare `supersedeKnowledge` stays OFF the whitelist for exactly this reason (see the
    // stale-comment correction in brain/owner-call-whitelist.js). Every call below rides the real
    // IPC gate, same as the audit suite above.
    describe('note maintenance supersede', () => {
      const Database = require('better-sqlite3');
      const openReadonly = () => new Database(path.join(tempDir, 'brain.db'), { readonly: true, fileMustExist: true });
      const insertNote = async (sourceProject, body) => {
        const inserted = await client.brainCall('insertKnowledge', [{
          category: 'work', subject: `note-${sourceProject}`, predicate: 'p', object: body,
          extraction_method: 'memory-file',
          metadata_json: JSON.stringify({ source: 'claude-memory', source_project: sourceProject, body }),
        }]);
        return inserted.result.id;
      };
      const rowOf = (id) => {
        const db = openReadonly();
        try { return db.prepare('SELECT status, superseded_by FROM knowledge WHERE id = ?').get(id); }
        finally { db.close(); }
      };

      it('supersedes two notes of the SAME set through the owner', async () => {
        const older = await insertNote('same-set', 'same-set older note');
        const newer = await insertNote('same-set', 'same-set newer note');
        const res = await client.brainCall('noteMaintenanceSupersede', [{ oldId: older, newId: newer }]);
        assert.equal(res.result.ok, true);
        assert.equal(res.result.reason, null);
        // The key carries this machine's identity (the fixture brain has a brain_local_identity row), so
        // match the shape rather than the empty-origin literal.
        assert.match(res.result.key, /^file:.+:claude-memory:same-set$/);
        assert.equal(rowOf(older).status, 'superseded', 'the older note is superseded');
        assert.equal(rowOf(older).superseded_by, newer, 'and it points at its survivor');
        assert.equal(rowOf(newer).status, 'active', 'the survivor stays active');
      });

      it('REFUSES a cross-set call inside the owner process, touching nothing', async () => {
        const a = await insertNote('set-a', 'cross-set note A');
        const b = await insertNote('set-b', 'cross-set note B');
        const res = await client.brainCall('noteMaintenanceSupersede', [{ oldId: a, newId: b }]);
        assert.deepEqual(res.result, { ok: false, reason: 'cross_set' });
        assert.equal(rowOf(a).status, 'active', 'the refused call wrote nothing to the older row');
        assert.equal(rowOf(b).status, 'active', 'nor to the survivor');
      });

      it('refuses an absent row (not_maintainable) and the same row (same_row)', async () => {
        const a = await insertNote('guard-row', 'guard note');
        const missing = await client.brainCall('noteMaintenanceSupersede', [{ oldId: a, newId: 'no-such-row' }]);
        assert.deepEqual(missing.result, { ok: false, reason: 'not_maintainable' });
        const same = await client.brainCall('noteMaintenanceSupersede', [{ oldId: a, newId: a }]);
        assert.deepEqual(same.result, { ok: false, reason: 'same_row' });
        assert.equal(rowOf(a).status, 'active', 'neither refusal changed the row');
      });
    });
  });

  it('exports commitAgentMemoryAudit as a whitelisted CUSTOM_BRAIN_CALLS op', () => {
    const customWrites = require('../loops/brain-custom-writes');
    assert.ok(BRAIN_CALL_WHITELIST.has('commitAgentMemoryAudit'), 'commitAgentMemoryAudit must be whitelisted');
    assert.equal(typeof customWrites.commitAgentMemoryAudit, 'function', 'commitAgentMemoryAudit must be a CUSTOM_BRAIN_CALLS export');
    assert.equal(ownerPriorityFor('brainCall', 'commitAgentMemoryAudit'), 'normal');
  });

  // The maintenance supersede is the NARROW op — it
  // carries the same-set guard — so it is whitelisted as a CUSTOM_BRAIN_CALLS entry, while the generic
  // `supersedeKnowledge` (no scope check) is deliberately NOT on the list.
  it('exports noteMaintenanceSupersede as a whitelisted CUSTOM_BRAIN_CALLS op, and keeps the bare supersede off the list', () => {
    const customWrites = require('../loops/brain-custom-writes');
    assert.ok(BRAIN_CALL_WHITELIST.has('noteMaintenanceSupersede'), 'noteMaintenanceSupersede must be whitelisted');
    assert.equal(typeof customWrites.noteMaintenanceSupersede, 'function', 'noteMaintenanceSupersede must be a CUSTOM_BRAIN_CALLS export');
    assert.equal(BRAIN_CALL_WHITELIST.has('supersedeKnowledge'), false,
      'the generic supersedeKnowledge must stay off the whitelist so no caller can skip the same-set guard');
  });

  // The memory
  // judge's verdict batch + its 365-day retention sweep. memory/memory-judge.js writes it through
  // brainWrite, and the judge runs in the read-only scheduler worker (a worker-routed job), so the
  // op must be a reviewed CUSTOM_BRAIN_CALLS entry AND a loops/brain-custom-writes.js export — same
  // three-file registration as commitNativeProof / commitAgentMemoryAudit above.
  it('exports recordMemoryJudgments as a whitelisted CUSTOM_BRAIN_CALLS op', () => {
    const customWrites = require('../loops/brain-custom-writes');
    assert.ok(BRAIN_CALL_WHITELIST.has('recordMemoryJudgments'), 'recordMemoryJudgments must be whitelisted');
    assert.equal(typeof customWrites.recordMemoryJudgments, 'function', 'recordMemoryJudgments must be a CUSTOM_BRAIN_CALLS export');
    assert.equal(ownerPriorityFor('brainCall', 'recordMemoryJudgments'), 'normal');
  });
});

// The conversation subscriber runs in the scheduler worker, so every method it
// hands to brainWrite/_write must be whitelisted AND exist as a CUSTOM_BRAIN_CALLS key or a
// brain export. A missing entry made every live tick fail with "not whitelisted".
describe('conversation subscriber brainCall methods', () => {
  const read = (rel) => fs.readFileSync(path.join(__dirname, '..', rel), 'utf8');
  const subscriberMethods = [...read('memory/conversation-subscriber.js')
    .matchAll(/_write\(\s*brain\s*,\s*'([A-Za-z]+)'/g)].map((m) => m[1]);
  const customKeys = new Set([...read('workers/brain-owner-custom-calls.js')
    .matchAll(/^\s+([A-Za-z]+): \(args\) =>/gm)].map((m) => m[1]));

  it('finds the methods the subscriber writes through', () => {
    for (const name of ['applyConversationFeedPage', 'applyConversationSnapshotPage', 'finishConversationBootstrap', 'setKv']) {
      assert.ok(subscriberMethods.includes(name), `subscriber should call ${name}`);
    }
  });

  it('every such method is whitelisted and is a CUSTOM_BRAIN_CALLS key or a brain export', () => {
    const brainExports = require('../brain');
    for (const method of new Set(subscriberMethods)) {
      assert.ok(BRAIN_CALL_WHITELIST.has(method), `${method} must be in BRAIN_CALL_WHITELIST`);
      assert.ok(customKeys.has(method) || typeof brainExports[method] === 'function',
        `${method} must be a CUSTOM_BRAIN_CALLS key or a brain export`);
    }
  });
});

// The Slack inbound builtin (jobs/job-runner.js → slack/inbound/run.js) runs in
// the scheduler worker's read-only brain, so its three cursor transitions must be
// owner-executable whitelist entries AND real brain.js exports. The read op
// (getSlackCursor) is deliberately NOT here: it goes through the worker-local handle.
describe('slack inbound cursor ops', () => {
  it('the three cursor transitions are whitelisted owner ops and brain exports', () => {
    const brainExports = require('../brain');
    for (const name of ['beginSlackCursorWalk', 'saveSlackCursorPage', 'commitSlackCursorWalk']) {
      assert.ok(BRAIN_CALL_WHITELIST.has(name), `${name} must be in BRAIN_CALL_WHITELIST`);
      assert.equal(typeof brainExports[name], 'function', `${name} must be a brain.js export`);
      assert.equal(ownerPriorityFor('brainCall', name), 'normal');
    }
  });
});

// Every CUSTOM_BRAIN_CALLS key must be on the reviewed grant list
// (BRAIN_CALL_WHITELIST). The names come from the worker SOURCE, not a hand list — a hand list
// is precisely what missed the nine embeddingCas* entries in 0.10.4/0.10.5.
describe('CUSTOM_BRAIN_CALLS exhaustiveness', () => {
  // The table moved out of brain-owner-worker.js into its own module (the worker's file-size
  // ceiling), so the parse reads the module that holds the declaration.
  const customCallsSrc = fs.readFileSync(path.join(__dirname, '..', 'workers', 'brain-owner-custom-calls.js'), 'utf8');

  it('every CUSTOM_BRAIN_CALLS key is whitelisted', () => {
    const customKeys = parseCustomBrainCallKeys(customCallsSrc);
    // Stale-parse guard: if the declaration shape changes so the parse finds nothing, an
    // empty set must not pass silently. 89 keys today.
    assert.ok(customKeys.size >= 80, `parsed only ${customKeys.size} CUSTOM_BRAIN_CALLS keys`);
    assert.deepEqual(
      [...customKeys].filter((k) => !BRAIN_CALL_WHITELIST.has(k)).sort(),
      [],
      'every CUSTOM_BRAIN_CALLS key must be in BRAIN_CALL_WHITELIST',
    );
  });

  it('the exhaustiveness check detects an unlisted key', () => {
    const probedSrc = customCallsSrc.replace(
      'const CUSTOM_BRAIN_CALLS = {',
      'const CUSTOM_BRAIN_CALLS = {\n  __probeUnlisted: (args) => null,',
    );
    assert.notEqual(probedSrc, customCallsSrc, 'the probe line must be inserted into the source string');
    const probedKeys = parseCustomBrainCallKeys(probedSrc);
    assert.ok(probedKeys.has('__probeUnlisted'), 'the probe key is parsed out of the source string');
    assert.deepEqual(
      [...probedKeys].filter((k) => !BRAIN_CALL_WHITELIST.has(k)).sort(),
      ['__probeUnlisted'],
    );
  });
});

// The owner queue class comes from the method, in one table, so a backfill batch
// can never share a FIFO class with a user-turn ledger append.
describe('OWNER_METHOD_PRIORITY', () => {
  const workerSrc = fs.readFileSync(path.join(__dirname, '..', 'workers', 'brain-owner-worker.js'), 'utf8');
  const directCases = new Set([...workerSrc.matchAll(/case '([^']+)':/g)].map((m) => m[1]));
  // The table's keys come from its own module; the `case '...':` op switch above stays here.
  const customKeys = parseCustomBrainCallKeys(
    fs.readFileSync(path.join(__dirname, '..', 'workers', 'brain-owner-custom-calls.js'), 'utf8'),
  );

  it('the whitelist module re-exports the lib table', () => {
    assert.equal(whitelistModule.OWNER_METHOD_PRIORITY, OWNER_METHOD_PRIORITY);
    assert.equal(whitelistModule.ownerPriorityFor, ownerPriorityFor);
  });

  it('resolves the class from the brainCall method, then the op, then normal', () => {
    assert.equal(ownerPriorityFor('brainCall', 'appendTurnLedgerEvent'), 'interactive');
    assert.equal(ownerPriorityFor('brainCall', 'backfillEntityLinkBatch'), 'background');
    assert.equal(ownerPriorityFor('brainCall', 'commitEntityLinks'), 'background');
    assert.equal(ownerPriorityFor('createBackup', ''), 'bulk');
    assert.equal(ownerPriorityFor('upsertSchedulerJobStates', ''), 'background');
    assert.equal(ownerPriorityFor('brainCall', 'someUnknown'), 'normal');
    assert.equal(ownerPriorityFor('setKv', ''), 'normal');
  });

  it('every table key is a name the owner can execute', () => {
    assert.ok(Object.isFrozen(OWNER_METHOD_PRIORITY));
    assert.ok(customKeys.has('commitEntityLinks') && customKeys.has('agentRunShadowOperation'), 'CUSTOM_BRAIN_CALLS keys are parsed');
    assert.ok(directCases.has('createBackup'), '_runOp cases are parsed');
    for (const key of Object.keys(OWNER_METHOD_PRIORITY)) {
      assert.ok(
        BRAIN_CALL_WHITELIST.has(key) || directCases.has(key) || customKeys.has(key),
        `${key} is in OWNER_METHOD_PRIORITY but the owner cannot execute it`,
      );
    }
  });

  it('every backfill* whitelist entry is background and the turn-ledger appends are interactive', () => {
    const backfills = [...BRAIN_CALL_WHITELIST].filter((name) => name.startsWith('backfill'));
    assert.ok(backfills.length >= 4, 'the whitelist has backfill entries to check');
    for (const name of backfills) {
      assert.equal(ownerPriorityFor('brainCall', name), 'background', `${name} must be background`);
    }
    for (const name of ['appendTurnLedgerEvent', 'acknowledgeTurnLedgerOutboxThrough']) {
      assert.equal(ownerPriorityFor('brainCall', name), 'interactive', `${name} must be interactive`);
    }
  });

  it('the per-table retention op and the per-entity orphan-embedding delete are whitelisted background owner ops', () => {
    for (const name of ['runBrainRetentionStep', 'runBrainRetention', 'embeddingsDeleteForEntity']) {
      assert.ok(BRAIN_CALL_WHITELIST.has(name), `${name} must be whitelisted`);
      assert.equal(ownerPriorityFor('brainCall', name), 'background', `${name} must be background`);
    }
    assert.equal(typeof require('../brain').runBrainRetentionStep, 'function', 'the whitelisted step op is a brain.js export');
  });
});
