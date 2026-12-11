'use strict';

// Regression: every attempt of a durable goal opened its OWN Memda session.
//
// A durable goal ran several attempts against one simple objective. Each attempt
// reached runAgentLoopInternal with no runSessionId, so
//
//     const sid = opts.runSessionId || opts.agentRunId || crypto.randomUUID();
//
// minted a fresh id, which became a new transcript file and a new
// agent_sessions row. The RECENT SESSIONS list filled with rows whose
// title was the raw <memda-goal-continuation version="1"> XML, burying the
// real conversations.
//
// The plain-turn path has always plumbed runSessionId ("Keep transcript/
// activity identity stable across turns"); the durable-goal path passed no
// attemptOptions at all. No goal had ever run multi-attempt before, so the gap
// was never exercised.
//
// This drives the REAL GoalController against a REAL SQLite RuntimeGoalStore so
// the assertion covers the actual drive() -> AttemptExecutor plumbing. Only the
// provider call is stubbed, and it records the identity it was handed.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');

const Database = require(path.join(__dirname, '../../../node_modules/better-sqlite3'));
const { RuntimeGoalStore } = require('@memda/ctm/lib/runtime-goal-store');
const { schema, contract } = require('../tests/helpers/goal-controller-recovery-harness');

const { AttemptStopKind, GoalVerdictAction } = require('../coding/goal/goal-state');
const { GoalController } = require('../coding/goal/goal-controller');
const { AttemptExecutor } = require('../coding/goal/attempt-executor');
const { CodingRunController } = require('../coding/coding-run-controller');

const CTM_SESSION_ID = 'session-1';
// What CTM actually hands the controller for a chat; the plain-turn path reads it
// out of this same field.
const CHAT_SESSION_ID = 'chat-1';

function makeStore(t, nowRef) {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-goal-session-id-'));
  const db = new Database(path.join(tmpDir, 'goal.db'));
  schema(db);
  const store = new RuntimeGoalStore(db, { clock: () => nowRef.value });
  t.after(() => {
    try { db.close(); } catch { /* expected: the test is over and the file is about to be removed; a close failure cannot affect any assertion above */ }
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });
  return store;
}

// The real AttemptExecutor, with only the provider exchange stubbed. That keeps
// the options-forwarding path under test rather than re-implementing it: the
// executor is what merges attemptOptions into the exchange call.
function makeController(store, nowRef, seenSessionIds) {
  let revisionSeq = 0;
  const attemptExecutor = new AttemptExecutor({
    runExchange: async (_prompt, options) => {
      seenSessionIds.push(options.runSessionId);
      return {
        // Two attempts are enough to prove they share one identity: the first
        // continues, the second stops the drive deterministically.
        stopKind: seenSessionIds.length >= 2
          ? AttemptStopKind.USER_INTERRUPT
          : AttemptStopKind.NO_TOOL_ANSWER,
        output: 'answer text',
        log: [],
      };
    },
    runCompatibility: async () => ({ output: '', log: [] }),
    releaseExchange: async () => {},
  });
  return new GoalController({
    store,
    attemptExecutor,
    evidenceRecorder: { normalize() { return []; } },
    workspaceRevision: {
      async capture() { revisionSeq += 1; return { sequence: revisionSeq }; },
      async recheck() { revisionSeq += 1; return { sequence: revisionSeq }; },
    },
    verificationPlanner: {
      async plan({ workspaceRevision }) {
        return { planId: `plan-${workspaceRevision}`, required: false, reason: 'not_required', workspaceRevision, checks: [] };
      },
    },
    verificationRunner: {
      async run(plan) {
        return {
          required: false, status: 'not_run', reason: 'not_required',
          planId: plan.planId, workspaceRevision: plan.workspaceRevision, checks: [],
        };
      },
    },
    completionEvaluator: {
      evaluate(input) {
        return {
          action: GoalVerdictAction.CONTINUE, reason: 'requirements_unsatisfied',
          contractVersion: 1, workspaceRevision: input.attempt.attemptNo,
          requirementVerdicts: [], needsVerification: false, blocker: null,
        };
      },
    },
    finalizationFactsCollector: {
      async collect() { return { pendingApprovalIds: [], pendingUserInputIds: [] }; },
    },
    instanceId: `controller-${crypto.randomUUID()}`,
    // leaseTtlMs is left at the production default (60_000, coding/goal/goal-controller.js:289);
    // the lease clock is injected through now(), so no real timer runs.
    now: () => nowRef.value,
    idFactory: (scope, attemptNo = 0) => `${scope}-${attemptNo}-${crypto.randomUUID()}`,
    setIntervalFn: () => ({ unref() {} }),
    clearIntervalFn: () => {},
  });
}

test('every attempt of one goal runs under the same Memda session id', async (t) => {
  const nowRef = { value: 1_000 };
  const store = makeStore(t, nowRef);
  store.createOrResume({
    goalId: 'goal-1', ctmSessionId: CTM_SESSION_ID, sourceRuntimeTurnId: 'turn-1',
    currentActivationTurnId: 'turn-1', contract: contract(), expectedVersion: 0, idempotencyKey: 'admit',
  });
  const seenSessionIds = [];
  const goalController = makeController(store, nowRef, seenSessionIds);
  const runController = new CodingRunController({
    runAgentLoop: async () => ({ output: 'legacy path must not run', log: [] }),
    durableGoalsEnabled: true,
    goalControllerFactory: () => goalController,
    idFactory: () => `id-${crypto.randomUUID()}`,
  });

  await runController._runDurableGoal(
    'How many .js files are directly in this directory?',
    { ctmSessionId: CTM_SESSION_ID, chatSessionId: CHAT_SESSION_ID, cwd: process.cwd() },
    { codingRunId: 'coding-run-1', startedAt: nowRef.value, onEvent: () => {}, signal: null },
  );

  assert.ok(seenSessionIds.length >= 2, 'the goal must have run more than one attempt');
  // The defect: each entry was undefined, so runAgentLoopInternal minted a fresh
  // uuid per attempt and every attempt became its own session in the sidebar.
  for (const id of seenSessionIds) {
    assert.equal(typeof id, 'string');
    assert.ok(id, 'each attempt must carry a session identity, not fall through to a random uuid');
  }
  assert.equal(new Set(seenSessionIds).size, 1,
    'all attempts of one goal belong to one session transcript');
  assert.equal(seenSessionIds[0], CHAT_SESSION_ID,
    'that session is the chat the goal belongs to, exactly as the plain-turn path resolves it');
});
