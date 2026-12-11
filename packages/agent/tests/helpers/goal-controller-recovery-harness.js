'use strict';

const path = require('node:path');
const fs = require('node:fs');
const os = require('node:os');
// memda declares better-sqlite3 itself; a bare require resolves in the tools
// repo and in the OSS export layout, where a ctm node_modules path does not.
const Database = require('better-sqlite3');

const { RuntimeGoalStore } = require('@memda/ctm/lib/runtime-goal-store');
const { parseObjectiveContract } = require('../../coding/goal/objective-contract');
const { GoalController, GoalControllerCheckpointError, DURABLE_CHECKPOINTS } = require('../../coding/goal/goal-controller');

// The generic recovery flow has no resolved external interaction to claim or
// acknowledge. Those conditional checkpoints are covered by the interaction
// store/controller restart contract instead of pretending this fixture reaches
// branches it cannot execute.
const durableCheckpointNames = DURABLE_CHECKPOINTS.filter((name) => ![
  'after_interaction_delivery_claimed',
  'after_interaction_continuation_receipted',
  'after_interaction_continuation_resolved',
  'after_interaction_delivery_acked',
].includes(name));

function contract(version = 1, withSteering = false) {
  const objectiveText = withSteering
    ? 'Update app.js, run npm test, and wait for my release name.'
    : 'Update app.js and run npm test.';
  const requirements = [
    {
      requirementId: 'req-artifact', text: 'Update app.js', source: 'user', sourceSpan: null,
      kind: 'deliverable', proofPolicy: 'artifact', status: 'current', supersededBy: null,
    },
    {
      requirementId: 'req-test', text: 'run npm test', source: 'user', sourceSpan: null,
      kind: 'verification', proofPolicy: 'runtime_check', status: 'current', supersededBy: null,
    },
  ];
  if (withSteering) requirements.push({
    requirementId: 'req-release-name', text: 'wait for my release name', source: 'user_steering', sourceSpan: null,
    kind: 'constraint', proofPolicy: 'explicit_user_ack', status: 'current', supersededBy: null,
  });
  return parseObjectiveContract({
    contractVersion: version,
    objectiveText,
    mode: 'mutation',
    requirements,
    residualText: [],
    explicitVerificationCommands: [{ command: 'npm test', cwdHint: null, requirementId: 'req-test' }],
    createdFrom: { sessionId: 'session-recovery', runtimeTurnId: `turn-${version}`, inputId: `input-${version}` },
  });
}

// A simulated restart reopens the same file in the same process, so every committed write is visible
// without an fsync. synchronous=OFF keeps the durable-checkpoint semantics under test and drops the
// per-commit fsync that made each case cost ~1-3 s (the file hit the 60 s unit budget on a loaded host).
function fastDurability(db) {
  db.pragma('synchronous = OFF');
}

function schema(db) {
  fastDurability(db);
  db.pragma('foreign_keys = ON');
  db.exec(`
    CREATE TABLE ctm_runtime_goals (
      goal_id TEXT PRIMARY KEY, ctm_session_id TEXT NOT NULL, source_runtime_turn_id TEXT NOT NULL,
      current_activation_turn_id TEXT NOT NULL DEFAULT '', status TEXT NOT NULL DEFAULT 'active',
      phase TEXT NOT NULL DEFAULT 'idle', status_reason TEXT NOT NULL DEFAULT '', objective_text TEXT NOT NULL,
      objective_hash TEXT NOT NULL, contract_version INTEGER NOT NULL DEFAULT 1, contract_json TEXT NOT NULL,
      version INTEGER NOT NULL DEFAULT 1, attempt_count INTEGER NOT NULL DEFAULT 0,
      no_progress_streak INTEGER NOT NULL DEFAULT 0, progress_fingerprint TEXT NOT NULL DEFAULT '',
      tokens_used INTEGER NOT NULL DEFAULT 0, cost_usd REAL NOT NULL DEFAULT 0, token_budget INTEGER,
      cost_budget_usd REAL, attempt_budget INTEGER, deadline_at_ms INTEGER,
      lease_owner TEXT NOT NULL DEFAULT '', lease_token TEXT NOT NULL DEFAULT '',
      lease_expires_at_ms INTEGER NOT NULL DEFAULT 0, created_at_ms INTEGER NOT NULL,
      updated_at_ms INTEGER NOT NULL, terminal_at_ms INTEGER NOT NULL DEFAULT 0,
      redrive_attempts INTEGER NOT NULL DEFAULT 0, next_redrive_at_ms INTEGER
    );
    CREATE UNIQUE INDEX idx_runtime_goals_one_open_per_session ON ctm_runtime_goals(ctm_session_id)
      WHERE status IN ('active','paused','blocked');
    CREATE TABLE ctm_runtime_goal_objective_versions (
      goal_id TEXT NOT NULL REFERENCES ctm_runtime_goals(goal_id) ON DELETE CASCADE,
      contract_version INTEGER NOT NULL, objective_text TEXT NOT NULL, objective_hash TEXT NOT NULL,
      contract_json TEXT NOT NULL, created_at_ms INTEGER NOT NULL, PRIMARY KEY(goal_id,contract_version)
    );
    CREATE TABLE ctm_runtime_goal_requirements (
      goal_id TEXT NOT NULL, contract_version INTEGER NOT NULL, requirement_id TEXT NOT NULL,
      requirement_json TEXT NOT NULL, requirement_order INTEGER NOT NULL, created_at_ms INTEGER NOT NULL,
      PRIMARY KEY(goal_id,contract_version,requirement_id),
      FOREIGN KEY(goal_id,contract_version) REFERENCES ctm_runtime_goal_objective_versions(goal_id,contract_version) ON DELETE CASCADE
    );
    CREATE TABLE ctm_runtime_goal_attempts (
      goal_id TEXT NOT NULL REFERENCES ctm_runtime_goals(goal_id) ON DELETE CASCADE, attempt_no INTEGER NOT NULL,
      contract_version INTEGER NOT NULL DEFAULT 1,
      activation_turn_id TEXT NOT NULL, provider_run_id TEXT NOT NULL DEFAULT '', status TEXT NOT NULL,
      start_revision INTEGER NOT NULL, start_revision_identity_json TEXT NOT NULL DEFAULT '{}',
      end_revision INTEGER NOT NULL DEFAULT 0, end_revision_identity_json TEXT NOT NULL DEFAULT '{}',
      candidate_answer_ref TEXT NOT NULL DEFAULT '',
      stop_kind TEXT NOT NULL DEFAULT '', result_json TEXT NOT NULL DEFAULT '{}', evaluation_json TEXT NOT NULL DEFAULT '{}',
      verification_plan_json TEXT NOT NULL DEFAULT '{}', verification_result_json TEXT NOT NULL DEFAULT '{}',
      progress_fingerprint TEXT NOT NULL DEFAULT '', started_at_ms INTEGER NOT NULL, finished_at_ms INTEGER NOT NULL DEFAULT 0,
      PRIMARY KEY(goal_id,attempt_no)
    );
    CREATE UNIQUE INDEX idx_runtime_goal_attempts_one_running ON ctm_runtime_goal_attempts(goal_id) WHERE status='running';
    CREATE TABLE ctm_runtime_goal_evidence (
      evidence_id TEXT PRIMARY KEY, goal_id TEXT NOT NULL, attempt_no INTEGER NOT NULL, source_event_id TEXT NOT NULL,
      kind TEXT NOT NULL, authority TEXT NOT NULL, requirement_ids_json TEXT NOT NULL DEFAULT '[]',
      workspace_revision INTEGER NOT NULL, subject_json TEXT NOT NULL DEFAULT '{}', result TEXT NOT NULL,
      digest TEXT NOT NULL, transcript_ref TEXT NOT NULL, source_fingerprint TEXT NOT NULL, created_at_ms INTEGER NOT NULL,
      FOREIGN KEY(goal_id,attempt_no) REFERENCES ctm_runtime_goal_attempts(goal_id,attempt_no) ON DELETE CASCADE
    );
    CREATE UNIQUE INDEX idx_runtime_goal_evidence_source_event ON ctm_runtime_goal_evidence(goal_id,source_event_id);
    CREATE TABLE ctm_runtime_goal_verifications (
      verification_id TEXT PRIMARY KEY, goal_id TEXT NOT NULL, attempt_no INTEGER NOT NULL,
      workspace_revision INTEGER NOT NULL, status TEXT NOT NULL, plan_json TEXT NOT NULL DEFAULT '{}',
      result_json TEXT NOT NULL DEFAULT '{}', reason TEXT NOT NULL DEFAULT '', created_at_ms INTEGER NOT NULL,
      FOREIGN KEY(goal_id,attempt_no) REFERENCES ctm_runtime_goal_attempts(goal_id,attempt_no) ON DELETE CASCADE
    );
    CREATE TABLE ctm_runtime_goal_events (
      goal_id TEXT NOT NULL REFERENCES ctm_runtime_goals(goal_id) ON DELETE CASCADE, seq INTEGER NOT NULL,
      event_id TEXT NOT NULL UNIQUE, event_type TEXT NOT NULL, attempt_no INTEGER, payload_json TEXT NOT NULL DEFAULT '{}',
      idempotency_scope TEXT NOT NULL DEFAULT '', idempotency_key TEXT NOT NULL DEFAULT '',
      idempotency_hash TEXT NOT NULL DEFAULT '', idempotency_auth_hash TEXT NOT NULL DEFAULT '',
      created_at_ms INTEGER NOT NULL, PRIMARY KEY(goal_id,seq),
      UNIQUE(goal_id,idempotency_scope,idempotency_key)
    );
    CREATE TABLE ctm_runtime_external_interactions (
      interaction_id TEXT PRIMARY KEY,
      goal_id TEXT NOT NULL REFERENCES ctm_runtime_goals(goal_id) ON DELETE CASCADE,
      ctm_session_id TEXT NOT NULL,
      attempt_no INTEGER NOT NULL,
      contract_version INTEGER NOT NULL,
      provider_turn_id TEXT NOT NULL,
      tool_call_id TEXT NOT NULL,
      request_id TEXT NOT NULL,
      operation_key TEXT NOT NULL UNIQUE,
      semantic_hash TEXT NOT NULL,
      kind TEXT NOT NULL,
      source TEXT NOT NULL,
      origin TEXT NOT NULL DEFAULT '',
      display_url TEXT NOT NULL DEFAULT '',
      message TEXT NOT NULL,
      browser_json TEXT NOT NULL DEFAULT '{}',
      completion_json TEXT NOT NULL DEFAULT '{}',
      question_json TEXT NOT NULL DEFAULT '{}',
      protected_continuation_json TEXT NOT NULL DEFAULT '',
      allowed_actions_json TEXT NOT NULL DEFAULT '[]',
      status TEXT NOT NULL,
      version INTEGER NOT NULL DEFAULT 1,
      creation_auth_hash TEXT NOT NULL DEFAULT '',
      creation_expected_version INTEGER NOT NULL DEFAULT 0,
      protected_resolution_json TEXT NOT NULL DEFAULT '',
      protected_fallback_payload_json TEXT NOT NULL DEFAULT '',
      lifecycle_json TEXT NOT NULL DEFAULT '{}',
      resolution_digest TEXT NOT NULL DEFAULT '',
      delivery_status TEXT NOT NULL DEFAULT 'none',
      delivery_attempt_no INTEGER NOT NULL DEFAULT 0,
      delivery_claimed_at_ms INTEGER NOT NULL DEFAULT 0,
      delivery_acked_at_ms INTEGER NOT NULL DEFAULT 0,
      deadline_at_ms INTEGER,
      created_at_ms INTEGER NOT NULL,
      updated_at_ms INTEGER NOT NULL,
      resolved_at_ms INTEGER NOT NULL DEFAULT 0
    );
    CREATE UNIQUE INDEX idx_runtime_external_interactions_goal_pending
      ON ctm_runtime_external_interactions(goal_id) WHERE status NOT IN ('resolved','cancelled','expired');
    CREATE INDEX idx_runtime_external_interactions_recovery
      ON ctm_runtime_external_interactions(status,updated_at_ms,interaction_id);
    CREATE INDEX idx_runtime_external_interactions_session
      ON ctm_runtime_external_interactions(ctm_session_id,status,updated_at_ms,interaction_id);
  `);
}

function attempt(goalId, attemptNo, waiting = false) {
  return {
    goalId, attemptNo, providerRunId: `provider-${attemptNo}`,
    stopKind: waiting ? 'waiting_input' : 'no_tool_answer',
    candidateAnswer: { text: 'Candidate prose is not authority.', transcriptRef: `transcript:${attemptNo}` },
    emittedEvents: [], providerStopReason: 'end_turn',
    waitState: waiting ? { kind: 'input', requestId: 'release-name', detail: {} } : null,
    error: null,
    toolEvents: [], changedFiles: ['app.js'],
    usage: { inputTokens: 2, outputTokens: 1, costUsd: 0.01 },
    modelTodos: [], modelTransitionProposal: 'complete', modelBlockerText: null,
  };
}

class RecoveryHarness {
  constructor({ crashAfter = null, holdProvider = false, holdVerification = false,
    steerBeforeDecision = false, steerAt = null, steerBeforeMutation = null,
    delayAfterVerificationMs = 0, manualHeartbeat = false, starveBeforeMutation = null } = {}) {
    this.tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-goal-recovery-'));
    this.dbPath = path.join(this.tmpDir, 'goal.db');
    this.db = new Database(this.dbPath);
    schema(this.db);
    this.now = 1_000;
    this.holdVerification = holdVerification;
    this.manualHeartbeat = manualHeartbeat;
    this.heartbeatTimers = new Set();
    this.delayAfterVerificationMs = delayAfterVerificationMs;
    // One injected clock for every drive: a scheduling stall is
    // modelled by advancing `this.now`, never by spinning on the real one.
    this.store = new RuntimeGoalStore(this.db, { clock: () => this.now });
    this.store.createOrResume({
      goalId: 'goal-recovery', ctmSessionId: 'session-recovery', sourceRuntimeTurnId: 'turn-1',
      currentActivationTurnId: 'turn-1', contract: contract(), expectedVersion: 0, idempotencyKey: 'admit',
    });
    this.rawStore = this.store;
    this.crashAfter = crashAfter;
    this.crashed = false;
    this.holdProvider = holdProvider;
    this.steerBeforeDecision = steerBeforeDecision;
    this.steerAt = steerAt;
    this.steerBeforeMutation = steerBeforeMutation;
    this.steered = false;
    this.starveBeforeMutation = starveBeforeMutation;
    this.starvedBeforeMutation = false;
    this.calls = [];
    this.pendingProvider = null;
    this.pendingVerification = null;
    this.revisionDigest = 'a'.repeat(64);
    this.verifierCalls = 0;
    if (steerBeforeMutation || starveBeforeMutation) {
      this.store = new Proxy(this.rawStore, {
        get: (target, property) => {
          const value = target[property];
          if (typeof value !== 'function') return value;
          return (...args) => {
            if (property === steerBeforeMutation && !this.steered) {
              const goal = target.getGoal('goal-recovery');
              target.addObjectiveVersion('goal-recovery', {
                expectedVersion: goal.version,
                idempotencyKey: `steer-before-${steerBeforeMutation}`,
                contract: contract(2, true),
              });
              this.steered = true;
            }
            if (property === starveBeforeMutation && !this.starvedBeforeMutation) {
              this.starvedBeforeMutation = true;
              // Post-fence scheduling starvation: the clock moves beyond the lease
              // TTL between the fence and the write, as an event-loop stall would.
              this.now += 60;
            }
            return value.apply(target, args);
          };
        },
      });
    }
    this.first = this.makeController('instance-1');
  }

  makeController(instanceId) {
    let finalEvaluation = false;
    const controller = new GoalController({
      store: this.store,
      attemptExecutor: {
        run: async ({ goalId, attemptNo, signal }) => {
          this.calls.push({ instanceId, attemptNo });
          if (this.holdProvider && this.pendingProvider == null) {
            await new Promise((resolve) => {
              this.pendingProvider = resolve;
              signal?.addEventListener?.('abort', resolve, { once: true });
            });
          }
          const waiting = this.steered && attemptNo >= 2;
          return attempt(goalId, attemptNo, waiting);
        },
      },
      evidenceRecorder: {
        normalize: ({ attempt: value, workspaceRevision }) => [{
          evidenceId: `evidence-${value.attemptNo}`, goalId: value.goalId, attemptNo: value.attemptNo,
          sourceEventId: `provider-${value.attemptNo}:app.js`, kind: 'artifact', authority: 'authoritative',
          requirementIds: ['req-artifact'], workspaceRevision, subject: { path: 'app.js' }, result: 'observed',
          digest: `digest-${value.attemptNo}`, transcriptRef: `transcript:${value.attemptNo}`,
        }],
      },
      workspaceRevision: {
        capture: async () => ({
          sequence: 1, revisionId: `revision_${this.revisionDigest.slice(0, 24)}`,
          snapshotDigest: this.revisionDigest,
        }),
        recheck: async () => ({
          sequence: 1, revisionId: `revision_${this.revisionDigest.slice(0, 24)}`,
          snapshotDigest: this.revisionDigest,
        }),
      },
      verificationPlanner: {
        plan: async ({ workspaceRevision }) => ({
          planId: 'plan-1', required: true, reason: 'explicit_user_command', repositoryRoot: process.cwd(),
          workspaceRevision, checks: [{ checkId: 'check-1', requirementIds: ['req-test'], projectRoot: process.cwd(), command: 'npm test', source: 'user' }],
        }),
      },
      verificationRunner: {
        run: async (plan) => {
          this.verifierCalls += 1;
          if (this.holdVerification && this.pendingVerification == null) {
            await new Promise((resolve) => { this.pendingVerification = resolve; });
          }
          if (this.delayAfterVerificationMs > 0) {
            // Event-loop scheduling starvation, modelled on the injected clock.
            this.now += this.delayAfterVerificationMs;
          }
          return {
            required: true, status: 'passed', reason: 'passed', planId: plan.planId,
            workspaceRevision: plan.workspaceRevision,
            checks: plan.checks.map((check) => ({
              ...check,
              exitCode: 0,
              resultRef: `verification:${check.checkId}`,
              status: 'passed',
              outputDigest: 'c'.repeat(64),
              timestamp: '2026-08-14T00:00:00.000Z',
              signal: null,
              timedOut: false,
              truncated: false,
            })),
          };
        },
      },
      completionEvaluator: {
        evaluate: (input) => {
          if (input.verification == null) return {
            action: 'continue', reason: 'verification_required', contractVersion: input.contract.contractVersion,
            workspaceRevision: input.revision, requirementVerdicts: [], needsVerification: true, blocker: null,
          };
          finalEvaluation = true;
          if (this.steered) return {
            action: input.attempt.stopKind === 'waiting_input' ? 'wait_for_input' : 'continue',
            reason: 'user_input_required', contractVersion: input.contract.contractVersion,
            workspaceRevision: input.revision,
            requirementVerdicts: [{ requirementId: 'req-release-name', verdict: 'unsatisfied', reason: 'missing_user_input', evidenceIds: [] }],
            needsVerification: false, blocker: null,
          };
          return {
            action: 'complete', reason: 'objective_proven_complete', contractVersion: input.contract.contractVersion,
            workspaceRevision: input.revision,
            requirementVerdicts: [{ requirementId: 'req-artifact', verdict: 'satisfied', reason: 'evidence', evidenceIds: [`evidence-${input.attempt.attemptNo}`] }],
            needsVerification: false, blocker: null,
          };
        },
      },
      finalizationFactsCollector: { collect: async () => ({ pendingApprovalIds: [], pendingUserInputIds: [] }) },
      instanceId,
      leaseTtlMs: this.holdVerification ? 30 : 100,
      now: () => this.now,
      idFactory: (scope, attemptNo) => `${scope}-${attemptNo}`,
      ...(this.manualHeartbeat ? {
        setIntervalFn: (callback) => {
          const timer = { callback, unref() {} };
          this.heartbeatTimers.add(timer);
          return timer;
        },
        clearIntervalFn: (timer) => { this.heartbeatTimers.delete(timer); },
      } : this.holdVerification ? {} : {
        setIntervalFn: () => ({ unref() {} }),
        clearIntervalFn: () => {},
      }),
      onCheckpoint: async (name) => {
          const requestedSteering = this.steerAt === name
          || (this.steerBeforeDecision && name === 'after_evaluation' && finalEvaluation);
        if (requestedSteering && !this.steered) {
          const goal = this.rawStore.getGoal('goal-recovery');
          this.rawStore.addObjectiveVersion('goal-recovery', {
            expectedVersion: goal.version, idempotencyKey: 'steer-v2', contract: contract(2, true),
          });
          this.steered = true;
        }
        if (name === this.crashAfter && !this.crashed) {
          this.crashed = true;
          throw new GoalControllerCheckpointError(name);
        }
      },
    });
    return controller;
  }

  restart() {
    if (!this.holdProvider && !this.holdVerification) {
      this.db.close();
      this.db = new Database(this.dbPath);
      fastDurability(this.db);
      this.db.pragma('foreign_keys = ON');
      this.store = new RuntimeGoalStore(this.db, { clock: () => this.now });
    }
    return this.makeController(`instance-${this.calls.length + 2}`);
  }
  advancePastLease() { this.now += 101; }
  advanceClock(ms) { this.now += Number(ms) || 0; }
  async pulseHeartbeat() {
    const beforeVersion = this.snapshot().goal.version;
    for (const timer of this.heartbeatTimers) timer.callback();
    for (let turn = 0; turn < 100; turn += 1) {
      if (this.snapshot().goal.version > beforeVersion) return;
      await new Promise((resolve) => setImmediate(resolve));
    }
    throw new Error('manual heartbeat did not renew the goal lease');
  }
  providerCalls() { return this.calls.length; }
  providerCallsForAnyLeaseAtMostOne() {
    const seen = new Set();
    return this.calls.every((item) => {
      const key = `goal-recovery:${item.attemptNo}:provider-${item.attemptNo}`;
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    });
  }
  durableFactsAreUnique() {
    const snapshot = this.store.getSnapshot('goal-recovery');
    const unique = (values) => new Set(values).size === values.length;
    return unique(snapshot.attempts.map((item) => `${item.attemptNo}:${item.providerRunId}`))
      && unique(snapshot.evidence.map((item) => item.sourceEventId))
      && unique(snapshot.verificationFacts.map((item) => item.verificationId))
      && unique(snapshot.attempts
        .filter((item) => item.evaluation && Object.keys(item.evaluation).length > 0)
        .map((item) => item.attemptNo))
      && this.eventIdsAreUnique();
  }
  eventCount(type) { return this.store.listEvents('goal-recovery').filter((event) => event.eventType === type).length; }
  eventIdsAreUnique() {
    const ids = this.store.listEvents('goal-recovery').map((event) => event.eventId);
    return new Set(ids).size === ids.length;
  }
  snapshot() { return this.store.getSnapshot('goal-recovery'); }
  async waitUntilProviderStarted() {
    while (!this.pendingProvider) await new Promise((resolve) => setImmediate(resolve));
  }
  releaseProvider() { this.pendingProvider?.(); }
  async waitUntilVerificationStarted() {
    while (!this.pendingVerification) await new Promise((resolve) => setImmediate(resolve));
  }
  releaseVerification() { this.pendingVerification?.(); }
  editWorkspace() { this.revisionDigest = 'b'.repeat(64); }
  verificationCalls() { return this.verifierCalls; }
}

module.exports = { RecoveryHarness, durableCheckpointNames, schema, contract };
