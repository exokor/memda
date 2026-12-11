// @a4-section runtime-goal-store/methods-a mode=class (40 members of class RuntimeGoalStore) -- moved verbatim from ../runtime-goal-store.js (V lines 33-865) by tools/split-section.js. Edit the body
// normally; after any edit run `node tools/split-section.js rebuild <entry>` (see docs/contributing/split-files.md).
module.exports = function a4Section(srv) { // @a4-prelude-begin
'use strict';
let GoalStoreConflictError, GoalStoreError, GoalStoreIdempotencyError, GoalStoreLeaseError,
  GoalStoreOpenGoalError, GoalStoreTerminalError, LEASE_SCOPED_OPERATIONS, TERMINAL_STATUSES, crypto,
  goalEventId, goalFromRow, hashesEqual, interactionFromRow, leaseAuthorizationHash,
  normalizeExternalInteraction, objectiveVersionFromRow, optionalString, parsePersistedJson,
  protectAttemptContinuation, requiredString, requirementFromRow, revealAttemptContinuation, safeInteger, sql,
  stableJson;
srv.$mirrors({
  GoalStoreConflictError: (v) => { GoalStoreConflictError = v; },
  GoalStoreError: (v) => { GoalStoreError = v; },
  GoalStoreIdempotencyError: (v) => { GoalStoreIdempotencyError = v; },
  GoalStoreLeaseError: (v) => { GoalStoreLeaseError = v; },
  GoalStoreOpenGoalError: (v) => { GoalStoreOpenGoalError = v; },
  GoalStoreTerminalError: (v) => { GoalStoreTerminalError = v; },
  LEASE_SCOPED_OPERATIONS: (v) => { LEASE_SCOPED_OPERATIONS = v; },
  TERMINAL_STATUSES: (v) => { TERMINAL_STATUSES = v; }, crypto: (v) => { crypto = v; },
  goalEventId: (v) => { goalEventId = v; }, goalFromRow: (v) => { goalFromRow = v; },
  hashesEqual: (v) => { hashesEqual = v; }, interactionFromRow: (v) => { interactionFromRow = v; },
  leaseAuthorizationHash: (v) => { leaseAuthorizationHash = v; },
  normalizeExternalInteraction: (v) => { normalizeExternalInteraction = v; },
  objectiveVersionFromRow: (v) => { objectiveVersionFromRow = v; },
  optionalString: (v) => { optionalString = v; }, parsePersistedJson: (v) => { parsePersistedJson = v; },
  protectAttemptContinuation: (v) => { protectAttemptContinuation = v; },
  requiredString: (v) => { requiredString = v; }, requirementFromRow: (v) => { requirementFromRow = v; },
  revealAttemptContinuation: (v) => { revealAttemptContinuation = v; },
  safeInteger: (v) => { safeInteger = v; }, sql: (v) => { sql = v; }, stableJson: (v) => { stableJson = v; },
});
srv.$members(() => class a4$Members {
// @a4-prelude-end

  _now() {
    return safeInteger(this.clock(), 'clock result');
  }

  _checkpoint(stage, context = {}) {
    if (this.faultInjector) this.faultInjector(stage, context);
  }

  _transaction(fn) {
    const transaction = this.db.transaction(fn);
    return transaction.immediate ? transaction.immediate() : transaction();
  }

  _requiredGoal(goalId) {
    const cleanGoalId = requiredString(goalId, 'goalId');
    const goal = this.getGoal(cleanGoalId);
    if (!goal) throw new GoalStoreError(`goal ${cleanGoalId} was not found`, 'GOAL_NOT_FOUND', { goalId: cleanGoalId });
    return goal;
  }

  _assertMutable(goal) {
    if (TERMINAL_STATUSES.has(goal.status)) throw new GoalStoreTerminalError(goal.goalId, goal.status);
  }

  _assertVersion(goal, expectedVersion) {
    const expected = safeInteger(expectedVersion, 'expectedVersion');
    if (goal.version !== expected) throw new GoalStoreConflictError(goal.goalId, expected, goal.version);
  }

  _assertLeaseIdentity(goal, owner, leaseToken) {
    const cleanOwner = requiredString(owner, 'leaseOwner');
    const cleanToken = requiredString(leaseToken, 'leaseToken');
    if (goal.leaseOwner !== cleanOwner || goal.leaseToken !== cleanToken) {
      throw new GoalStoreLeaseError(goal.goalId, 'caller does not own the current lease generation', {
        requestedOwner: cleanOwner,
        leaseOwner: goal.leaseOwner,
        requestedLeaseToken: cleanToken,
        leaseExpiresAtMs: goal.leaseExpiresAtMs,
      });
    }
  }

  _assertLease(goal, owner, leaseToken, now) {
    this._assertLeaseIdentity(goal, owner, leaseToken);
    if (goal.leaseExpiresAtMs <= now) {
      throw new GoalStoreLeaseError(goal.goalId, 'caller lease generation has expired', {
        requestedOwner: owner,
        leaseOwner: goal.leaseOwner,
        leaseExpiresAtMs: goal.leaseExpiresAtMs,
      });
    }
  }

  _assertNoPendingExternalInteraction(goalId) {
    const row = this.db.prepare(sql.PENDING_INTERACTION_FOR_GOAL).get(goalId);
    if (row) throw new GoalStoreError('pending external interaction owns the goal transition',
      'GOAL_INTERACTION_PENDING', { goalId, interactionId: row.interaction_id });
  }

  _existingCommand(goalId, operation, idempotencyKey, idempotencyHash, authorization = null) {
    const cleanGoalId = requiredString(goalId, 'goalId');
    const scope = requiredString(operation, 'operation');
    const key = requiredString(idempotencyKey, 'idempotencyKey');
    const row = this.db.prepare(
      sql.EVENT_IDEMPOTENCY_LOOKUP,
    ).get(cleanGoalId, scope, key);
    if (!row) return null;
    const goal = this._requiredGoal(row.goal_id);
    if (row.idempotency_auth_hash) {
      if (!authorization || authorization.allowUnleased) {
        throw new GoalStoreLeaseError(cleanGoalId, 'idempotent replay requires lease authorization');
      }
      const owner = requiredString(authorization.owner, 'leaseOwner');
      const leaseToken = requiredString(authorization.leaseToken, 'leaseToken');
      const presented = leaseAuthorizationHash(cleanGoalId, owner, leaseToken);
      if (!hashesEqual(row.idempotency_auth_hash, presented)) {
        throw new GoalStoreLeaseError(cleanGoalId, 'idempotent replay was not authorized by this lease generation');
      }
      if (goal.leaseOwner) this._assertLease(goal, owner, leaseToken, this._now());
      else if (!authorization.allowReleased) {
        throw new GoalStoreLeaseError(cleanGoalId, 'idempotent replay requires the current live lease generation');
      }
    } else if ((authorization && !authorization.allowUnleased)
      || (LEASE_SCOPED_OPERATIONS.has(scope) && !authorization?.allowUnleased)) {
      throw new GoalStoreLeaseError(cleanGoalId, 'lease-scoped idempotent claim has no verifiable authorization');
    }
    if (row.idempotency_hash !== idempotencyHash) throw new GoalStoreIdempotencyError(key);
    return goal;
  }

  _existingAdmissionCommand(ctmSessionId, idempotencyKey, idempotencyHash) {
    const sessionId = requiredString(ctmSessionId, 'ctmSessionId');
    const key = requiredString(idempotencyKey, 'idempotencyKey');
    const row = this.db.prepare(sql.ADMISSION_EVENT_LOOKUP).get(sessionId, key);
    if (!row) return null;
    if (row.idempotency_hash !== idempotencyHash) throw new GoalStoreIdempotencyError(key);
    return this._requiredGoal(row.goal_id);
  }

  _appendEvent(goalId, {
    operation, idempotencyKey, eventType, attemptNo = null, payload = {}, idempotencyHash,
    idempotencyAuthHash = '', now,
  }) {
    const scope = requiredString(operation, 'operation');
    const key = requiredString(idempotencyKey, 'idempotencyKey');
    const seq = Number(this.db.prepare(
      'SELECT COALESCE(MAX(seq), 0) + 1 AS seq FROM ctm_runtime_goal_events WHERE goal_id = ?',
    ).get(goalId).seq);
    this.db.prepare(sql.INSERT_GOAL_EVENT).run(
      goalId,
      seq,
      goalEventId(goalId, scope, key),
      requiredString(eventType, 'eventType'),
      attemptNo == null ? null : safeInteger(attemptNo, 'attemptNo', { min: 1 }),
      stableJson(payload),
      scope,
      key,
      idempotencyHash,
      idempotencyAuthHash,
      now,
    );
  }

  _cas(goal, sql, params) {
    const result = this.db.prepare(sql).run(...params, goal.goalId, goal.version);
    if (Number(result.changes) !== 1) {
      const current = this.getGoal(goal.goalId);
      throw new GoalStoreConflictError(goal.goalId, goal.version, current?.version ?? 0);
    }
  }

  getGoal(goalId) {
    const cleanGoalId = requiredString(goalId, 'goalId');
    return goalFromRow(this.db.prepare('SELECT * FROM ctm_runtime_goals WHERE goal_id = ?').get(cleanGoalId));
  }

  getOpenGoalForSession(sessionId) {
    const cleanSessionId = requiredString(sessionId, 'sessionId');
    return goalFromRow(this.db.prepare(sql.OPEN_GOAL_FOR_SESSION).get(cleanSessionId));
  }

  getLatestGoalForSession(sessionId) {
    const cleanSessionId = requiredString(sessionId, 'sessionId');
    return goalFromRow(this.db.prepare(sql.LATEST_GOAL_FOR_SESSION).get(cleanSessionId));
  }

  listRecoverableGoals(atMs = this._now()) {
    const now = safeInteger(atMs, 'atMs'); // attempt_count > 0: an admission with no attempt is reconciled by the next user prompt, never auto-driven.
    return this.db.prepare(sql.RECOVERABLE_GOALS).all(now).map(goalFromRow);
  }

  createOrResume(input = {}) {
    const {
      goalId,
      ctmSessionId,
      sourceRuntimeTurnId,
      currentActivationTurnId,
      expectedVersion,
      idempotencyKey,
      normalized,
      tokenBudget,
      costBudgetUsd,
      attemptBudget,
      deadlineAtMs,
      payload,
      idempotencyHash,
    } = sql.normalizeCreateOrResumeInput(input);
    return this._transaction(() => {
      const replay = this._existingAdmissionCommand(ctmSessionId, idempotencyKey, idempotencyHash);
      if (replay) return replay;
      const byId = this.getGoal(goalId);
      if (byId) {
        this._assertMutable(byId);
        if (byId.ctmSessionId === ctmSessionId && stableJson(byId.contract) === normalized.contractJson) {
          const now = this._now();
          this._appendEvent(byId.goalId, sql.goalResumeNoopEvent({ idempotencyKey, goalId, normalized, idempotencyHash, now }));
          return this._requiredGoal(byId.goalId);
        }
        throw new GoalStoreOpenGoalError(ctmSessionId, byId.goalId);
      }
      const open = this.getOpenGoalForSession(ctmSessionId);
      if (open) {
        if (stableJson(open.contract) === normalized.contractJson) {
          const now = this._now();
          this._appendEvent(open.goalId, sql.goalResumeNoopEvent2({ idempotencyKey, goalId, normalized, idempotencyHash, now }));
          return this._requiredGoal(open.goalId);
        }
        throw new GoalStoreOpenGoalError(ctmSessionId, open.goalId);
      }
      const now = this._now();
      this.db.prepare(sql.INSERT_GOAL).run(
        goalId, ctmSessionId, sourceRuntimeTurnId, currentActivationTurnId,
        normalized.objectiveText, normalized.objectiveHash, normalized.contractJson,
        tokenBudget, costBudgetUsd, attemptBudget, deadlineAtMs, now, now,
      );
      this._insertObjectiveVersion(goalId, normalized, now);
      this._checkpoint('admission.after_write', { goalId });
      this._appendEvent(goalId, sql.goalCreatedEvent({ idempotencyKey, sourceRuntimeTurnId, idempotencyHash, now }));
      return this._requiredGoal(goalId);
    });
  }

  _insertObjectiveVersion(goalId, normalized, now) {
    this.db.prepare(sql.INSERT_OBJECTIVE_VERSION).run(
      goalId, normalized.contractVersion, normalized.objectiveText,
      normalized.objectiveHash, normalized.contractJson, now,
    );
    const insertRequirement = this.db.prepare(sql.INSERT_REQUIREMENT);
    for (const requirement of normalized.requirements) {
      insertRequirement.run(
        goalId,
        normalized.contractVersion,
        requirement.requirementId,
        stableJson(requirement.requirement),
        requirement.order,
        now,
      );
    }
  }

  getObjectiveVersion(goalId, contractVersion) {
    const cleanGoalId = requiredString(goalId, 'goalId');
    const version = safeInteger(contractVersion, 'contractVersion', { min: 1 });
    const row = this.db.prepare(sql.OBJECTIVE_VERSION_BY_ID).get(cleanGoalId, version);
    if (!row) return null;
    return objectiveVersionFromRow(row);
  }

  listObjectiveVersions(goalId) {
    const cleanGoalId = requiredString(goalId, 'goalId');
    return this.db.prepare(sql.OBJECTIVE_VERSION_NUMBERS).all(cleanGoalId).map((row) => this.getObjectiveVersion(cleanGoalId, Number(row.contract_version)));
  }

  listRequirements(goalId, contractVersion) {
    const cleanGoalId = requiredString(goalId, 'goalId');
    const version = safeInteger(contractVersion, 'contractVersion', { min: 1 });
    return this.db.prepare(sql.REQUIREMENTS_FOR_VERSION).all(cleanGoalId, version).map((row) => requirementFromRow(row));
  }

  addObjectiveVersion(goalId, input = {}) {
    const {
      cleanGoalId,
      idempotencyKey,
      normalized,
      payload,
      idempotencyHash,
    } = sql.normalizeAddObjectiveVersionInput(goalId, input);
    return this._transaction(() => {
      const replay = this._existingCommand(cleanGoalId, 'addObjectiveVersion', idempotencyKey, idempotencyHash);
      if (replay) return replay;
      const goal = this._requiredGoal(cleanGoalId);
      this._assertMutable(goal);
      this._assertVersion(goal, input.expectedVersion);
      if (normalized.contractVersion !== goal.contractVersion + 1) {
        throw new GoalStoreError(
          `contract version must append ${goal.contractVersion + 1}; existing versions are immutable`,
          'GOAL_CONTRACT_VERSION_CONFLICT',
          { goalId: cleanGoalId, contractVersion: normalized.contractVersion },
        );
      }
      const now = this._now();
      this._insertObjectiveVersion(cleanGoalId, normalized, now);
      const cancelledInteractions = this.db.prepare(sql.CANCEL_INTERACTIONS_BELOW_VERSION).run(now, now, cleanGoalId, normalized.contractVersion);
      this._cas(goal, sql.OBJECTIVE_VERSION_GOAL_UPDATE, [normalized.objectiveText, normalized.objectiveHash, normalized.contractVersion, normalized.contractJson,
        Number(cancelledInteractions.changes), Number(cancelledInteractions.changes), now]);
      this._checkpoint('objective.after_write', { goalId: cleanGoalId });
      this._appendEvent(cleanGoalId, sql.goalObjectiveVersionAddedEvent({ idempotencyKey, normalized, idempotencyHash, now }));
      return this._requiredGoal(cleanGoalId);
    });
  }

  resumeGoal(goalId, input = {}) {
    const {
      cleanGoalId,
      activationTurnId,
      idempotencyKey,
      idempotencyHash,
    } = sql.normalizeResumeGoalInput(goalId, input);
    return this._transaction(() => {
      const replay = this._existingCommand(cleanGoalId, 'resumeGoal', idempotencyKey, idempotencyHash);
      if (replay) return replay;
      const goal = this._requiredGoal(cleanGoalId);
      this._assertVersion(goal, input.expectedVersion);
      if (goal.status !== 'blocked' && goal.status !== 'paused') {
        throw new GoalStoreTerminalError(cleanGoalId, goal.status);
      }
      const now = this._now();
      this._cas(goal, sql.RESUME_GOAL_UPDATE, [activationTurnId, now]);
      this._checkpoint('resume.after_write', { goalId: cleanGoalId });
      this._appendEvent(cleanGoalId, sql.goalResumedEvent({ idempotencyKey, activationTurnId, idempotencyHash, now }));
      return this._requiredGoal(cleanGoalId);
    });
  }

  // Bounded auto-redrive. Persists only the next eligibility timestamp for a
  // BLOCKED goal — no status/phase/lease change. This is the "arm" step: the first
  // time drive() observes a recoverable-blocked goal with no armed timer, it stamps
  // one here (full-jitter backoff) so the *next* drive of this goal can tell whether
  // enough time has elapsed, without any poller checking on its own.
  armGoalRedrive(goalId, input = {}) {
    const {
      cleanGoalId,
      nextRedriveAtMs,
      idempotencyKey,
      idempotencyHash,
    } = sql.normalizeArmRedriveInput(goalId, input);
    return this._transaction(() => {
      const replay = this._existingCommand(cleanGoalId, 'armGoalRedrive', idempotencyKey, idempotencyHash);
      if (replay) return replay;
      const goal = this._requiredGoal(cleanGoalId);
      this._assertVersion(goal, input.expectedVersion);
      if (goal.status !== 'blocked') throw new GoalStoreTerminalError(cleanGoalId, goal.status);
      const now = this._now();
      this._cas(goal, sql.ARM_REDRIVE_UPDATE, [nextRedriveAtMs, now]);
      this._checkpoint('arm_redrive.after_write', { goalId: cleanGoalId });
      this._appendEvent(cleanGoalId, sql.goalRedriveArmedEvent({ idempotencyKey, nextRedriveAtMs, idempotencyHash, now }));
      return this._requiredGoal(cleanGoalId);
    });
  }

  // Bounded auto-redrive. The legal BLOCKED -> ACTIVE edge (same transition a
  // user Resume uses), but distinct from resumeGoal: this is not a user action, so it
  // increments redriveAttempts (bounding how many times it can happen) instead of
  // resetting it, and it does not take an activationTurnId (there is no new user
  // activation turn behind an automatic redrive).
  redriveGoal(goalId, input = {}) {
    const { cleanGoalId, idempotencyKey, idempotencyHash } = sql.normalizeRedriveGoalInput(goalId, input);
    return this._transaction(() => {
      const replay = this._existingCommand(cleanGoalId, 'redriveGoal', idempotencyKey, idempotencyHash);
      if (replay) return replay;
      const goal = this._requiredGoal(cleanGoalId);
      this._assertVersion(goal, input.expectedVersion);
      if (goal.status !== 'blocked') throw new GoalStoreTerminalError(cleanGoalId, goal.status);
      const now = this._now();
      this._cas(goal, sql.REDRIVE_GOAL_UPDATE, [now]);
      this._checkpoint('redrive.after_write', { goalId: cleanGoalId });
      this._appendEvent(cleanGoalId, sql.goalRedrivenEvent({ idempotencyKey, idempotencyHash, now }));
      return this._requiredGoal(cleanGoalId);
    });
  }

  cancelGoal(goalId, input = {}) {
    const { cleanGoalId, reason, idempotencyKey, idempotencyHash } = sql.normalizeCancelGoalInput(goalId, input);
    return this._transaction(() => {
      const replay = this._existingCommand(cleanGoalId, 'cancelGoal', idempotencyKey, idempotencyHash);
      if (replay) return replay;
      const goal = this._requiredGoal(cleanGoalId);
      this._assertMutable(goal);
      this._assertVersion(goal, input.expectedVersion);
      const now = this._now();
      this.db.prepare(sql.INTERRUPT_RUNNING_ATTEMPT).run(now, cleanGoalId);
      this.db.prepare(sql.CANCEL_PENDING_INTERACTIONS_FOR_GOAL).run(now, now, cleanGoalId);
      this._cas(goal, sql.CANCEL_GOAL_UPDATE,
      [reason, now, now]);
      this._checkpoint('cancel.after_write', { goalId: cleanGoalId });
      this._appendEvent(cleanGoalId, sql.goalCancelledEvent({ idempotencyKey, reason, idempotencyHash, now }));
      return this._requiredGoal(cleanGoalId);
    });
  }

  acquireLease(goalId, input = {}) {
    const {
      cleanGoalId,
      owner,
      ttlMs,
      idempotencyKey,
      payload,
      idempotencyHash,
    } = sql.normalizeAcquireLeaseInput(goalId, input);
    return this._transaction(() => {
      const replay = this._existingCommand(cleanGoalId, 'acquireLease', idempotencyKey, idempotencyHash);
      if (replay) return replay;
      const goal = this._requiredGoal(cleanGoalId);
      this._assertMutable(goal);
      this._assertVersion(goal, input.expectedVersion);
      const now = this._now();
      if (goal.leaseOwner && goal.leaseExpiresAtMs > now) {
        throw new GoalStoreLeaseError(cleanGoalId, 'a live lease generation already exists', {
          requestedOwner: owner,
          leaseOwner: goal.leaseOwner,
          leaseExpiresAtMs: goal.leaseExpiresAtMs,
        });
      }
      const expiresAt = now + ttlMs;
      const leaseToken = crypto.randomBytes(32).toString('hex');
      this._cas(goal, sql.ACQUIRE_LEASE_UPDATE, [owner, leaseToken, expiresAt, now]);
      this._checkpoint('lease.after_write', { goalId: cleanGoalId });
      this._appendEvent(cleanGoalId, sql.goalLeaseAcquiredEvent({ idempotencyKey, owner, expiresAt, idempotencyHash, now }));
      return this._requiredGoal(cleanGoalId);
    });
  }

  renewLease(goalId, input = {}) {
    const {
      cleanGoalId,
      owner,
      leaseToken,
      ttlMs,
      idempotencyKey,
      idempotencyHash,
      idempotencyAuthHash,
    } = sql.normalizeRenewLeaseInput(goalId, input);
    return this._transaction(() => {
      const replay = this._existingCommand(cleanGoalId, 'renewLease', idempotencyKey, idempotencyHash, {
        owner, leaseToken, allowReleased: false,
      });
      if (replay) return replay;
      const goal = this._requiredGoal(cleanGoalId);
      this._assertMutable(goal);
      this._assertVersion(goal, input.expectedVersion);
      const now = this._now();
      // Renewal is the serialized pre-mutation fence. A matching generation
      // may revive after its wall-clock expiry only if no takeover rotated it.
      this._assertLeaseIdentity(goal, owner, leaseToken);
      const expiresAt = now + ttlMs;
      this._cas(goal, sql.RENEW_LEASE_UPDATE, [expiresAt, now]);
      this._checkpoint('lease_renewal.after_write', { goalId: cleanGoalId });
      this._appendEvent(cleanGoalId, sql.goalLeaseRenewedEvent({ idempotencyKey, owner, expiresAt, idempotencyHash, idempotencyAuthHash, now }));
      return this._requiredGoal(cleanGoalId);
    });
  }

  startAttempt(goalId, input = {}) {
    const {
      cleanGoalId,
      leaseOwner,
      leaseToken,
      activationTurnId,
      providerRunId,
      startRevision,
      idempotencyKey,
      startRevisionIdentity,
      payload,
      idempotencyHash,
      idempotencyAuthHash,
    } = sql.normalizeStartAttemptInput(goalId, input);
    return this._transaction(() => {
      const replay = this._existingCommand(cleanGoalId, 'startAttempt', idempotencyKey, idempotencyHash, {
        owner: leaseOwner, leaseToken, allowReleased: false,
      });
      if (replay) return replay;
      const goal = this._requiredGoal(cleanGoalId);
      this._assertMutable(goal);
      this._assertVersion(goal, input.expectedVersion);
      const now = this._now();
      this._assertLease(goal, leaseOwner, leaseToken, now);
      const attemptNo = goal.attemptCount + 1;
      this.db.prepare(sql.INSERT_ATTEMPT).run(
        cleanGoalId, attemptNo, goal.contractVersion, activationTurnId, providerRunId,
        startRevision, stableJson(startRevisionIdentity), now,
      );
      this._cas(goal, sql.START_ATTEMPT_GOAL_UPDATE, [attemptNo, activationTurnId, now]);
      this._checkpoint('attempt.after_write', { goalId: cleanGoalId, attemptNo });
      this._appendEvent(cleanGoalId, sql.goalAttemptStartedEvent({ idempotencyKey, attemptNo, activationTurnId, providerRunId, startRevision, startRevisionIdentity, idempotencyHash, idempotencyAuthHash, now }));
      return this._requiredGoal(cleanGoalId);
    });
  }

  finishAttempt(goalId, input = {}) {
    const {
      cleanGoalId,
      leaseOwner,
      leaseToken,
      attemptNo,
      status,
      endRevision,
      endRevisionIdentity,
      candidateAnswerRef,
      stopKind,
      progressFingerprint,
      resultValue,
      usage,
      inputTokens,
      outputTokens,
      costUsd,
      tokenDelta,
      idempotencyKey,
      payload,
      idempotencyHash,
      idempotencyAuthHash,
    } = sql.normalizeFinishAttemptInput(goalId, input);
    return this._transaction(() => {
      const replay = this._existingCommand(cleanGoalId, 'finishAttempt', idempotencyKey, idempotencyHash, {
        owner: leaseOwner, leaseToken, allowReleased: false,
      });
      if (replay) return replay;
      const goal = this._requiredGoal(cleanGoalId);
      this._assertMutable(goal);
      this._assertVersion(goal, input.expectedVersion);
      const now = this._now();
      this._assertLease(goal, leaseOwner, leaseToken, now);
      const changed = this.db.prepare(sql.FINISH_ATTEMPT_UPDATE).run(
        status, endRevision, stableJson(endRevisionIdentity), candidateAnswerRef,
        stopKind, progressFingerprint,
        stableJson(protectAttemptContinuation(this.inputKeyring, resultValue, cleanGoalId)), now, cleanGoalId, attemptNo,
      );
      if (Number(changed.changes) !== 1) {
        throw new GoalStoreError(`attempt ${attemptNo} is not running`, 'GOAL_ATTEMPT_CONFLICT', {
          goalId: cleanGoalId, attemptNo,
        });
      }
      this._cas(goal, sql.FINISH_ATTEMPT_GOAL_UPDATE, [tokenDelta, costUsd, now]);
      this._checkpoint('attempt_finish.after_write', { goalId: cleanGoalId, attemptNo });
      this._appendEvent(cleanGoalId, sql.goalAttemptFinishedEvent({ idempotencyKey, attemptNo, status, endRevision, endRevisionIdentity, candidateAnswerRef, stopKind, progressFingerprint, idempotencyHash, idempotencyAuthHash, now }));
      return this._requiredGoal(cleanGoalId);
    });
  }

  appendEvidence(goalId, input = {}) {
    const {
      cleanGoalId,
      leaseOwner,
      leaseToken,
      evidence,
      evidenceId,
      attemptNo,
      sourceEventId,
      kind,
      authority,
      workspaceRevision,
      result,
      digest,
      transcriptRef,
      subject,
      sourceFingerprint,
      idempotencyKey,
      payload,
      idempotencyHash,
      idempotencyAuthHash,
    } = sql.normalizeAppendEvidenceInput(goalId, input);
    return this._transaction(() => {
      const replay = this._existingCommand(cleanGoalId, 'appendEvidence', idempotencyKey, idempotencyHash, {
        owner: leaseOwner, leaseToken, allowReleased: false,
      });
      if (replay) return replay;
      const goal = this._requiredGoal(cleanGoalId);
      this._assertMutable(goal);
      this._assertVersion(goal, input.expectedVersion);
      const now = this._now();
      this._assertLease(goal, leaseOwner, leaseToken, now);
      const duplicate = this.db.prepare(
        sql.EVIDENCE_SOURCE_FINGERPRINT,
      ).get(cleanGoalId, sourceEventId);
      if (duplicate) {
        if (duplicate.source_fingerprint !== sourceFingerprint) {
          throw new GoalStoreIdempotencyError(sourceEventId);
        }
        this._appendEvent(cleanGoalId, sql.goalEvidenceDuplicateIgnoredEvent({ idempotencyKey, attemptNo, evidenceId, sourceEventId, idempotencyHash, idempotencyAuthHash, now }));
        return this._requiredGoal(cleanGoalId);
      }
      this.db.prepare(sql.INSERT_EVIDENCE).run(
        evidenceId, cleanGoalId, attemptNo, sourceEventId, kind, authority,
        stableJson(evidence.requirementIds), workspaceRevision, stableJson(subject), result,
        digest, transcriptRef, sourceFingerprint, now,
      );
      this._cas(goal, sql.EVIDENCE_GOAL_UPDATE, [now]);
      this._checkpoint('evidence.after_write', { goalId: cleanGoalId, evidenceId });
      this._appendEvent(cleanGoalId, sql.goalEvidenceRecordedEvent({ idempotencyKey, attemptNo, evidenceId, sourceEventId, kind, workspaceRevision, result, idempotencyHash, idempotencyAuthHash, now }));
      return this._requiredGoal(cleanGoalId);
    });
  }

  recordVerification(goalId, input = {}) {
    const {
      cleanGoalId,
      leaseOwner,
      leaseToken,
      verification,
      verificationId,
      attemptNo,
      workspaceRevision,
      status,
      plan,
      result,
      reason,
      idempotencyKey,
      payload,
      idempotencyHash,
      idempotencyAuthHash,
    } = sql.normalizeRecordVerificationInput(goalId, input);
    return this._transaction(() => {
      const replay = this._existingCommand(cleanGoalId, 'recordVerification', idempotencyKey, idempotencyHash, {
        owner: leaseOwner, leaseToken, allowReleased: false,
      });
      if (replay) return replay;
      const goal = this._requiredGoal(cleanGoalId);
      this._assertMutable(goal);
      this._assertVersion(goal, input.expectedVersion);
      const now = this._now();
      this._assertLease(goal, leaseOwner, leaseToken, now);
      this.db.prepare(sql.INSERT_VERIFICATION).run(
        verificationId, cleanGoalId, attemptNo, workspaceRevision, status,
        stableJson(plan), stableJson(result), reason, now,
      );
      const attemptChange = this.db.prepare(sql.ATTEMPT_VERIFICATION_UPDATE).run(stableJson(plan), stableJson({ ...result, status, reason, workspaceRevision }), cleanGoalId, attemptNo);
      if (Number(attemptChange.changes) !== 1) {
        throw new GoalStoreError(`attempt ${attemptNo} was not found`, 'GOAL_ATTEMPT_NOT_FOUND');
      }
      this._cas(goal, sql.VERIFICATION_GOAL_UPDATE, [now]);
      this._checkpoint('verification.after_write', { goalId: cleanGoalId, verificationId });
      this._appendEvent(cleanGoalId, sql.goalVerificationRecordedEvent({ idempotencyKey, attemptNo, verificationId, workspaceRevision, status, reason, idempotencyHash, idempotencyAuthHash, now }));
      return this._requiredGoal(cleanGoalId);
    });
  }

  recordEvaluation(goalId, input = {}) {
    const {
      cleanGoalId,
      leaseOwner,
      leaseToken,
      attemptNo,
      evaluation,
      idempotencyKey,
      payload,
      idempotencyHash,
      idempotencyAuthHash,
    } = sql.normalizeRecordEvaluationInput(goalId, input);
    return this._transaction(() => {
      const replay = this._existingCommand(cleanGoalId, 'recordEvaluation', idempotencyKey, idempotencyHash, {
        owner: leaseOwner, leaseToken, allowReleased: false,
      });
      if (replay) return replay;
      const goal = this._requiredGoal(cleanGoalId);
      this._assertMutable(goal);
      this._assertVersion(goal, input.expectedVersion);
      const now = this._now();
      this._assertLease(goal, leaseOwner, leaseToken, now);
      const changed = this.db.prepare(sql.ATTEMPT_EVALUATION_UPDATE).run(stableJson(evaluation), cleanGoalId, attemptNo);
      if (Number(changed.changes) !== 1) {
        throw new GoalStoreError(`attempt ${attemptNo} was not found`, 'GOAL_ATTEMPT_NOT_FOUND');
      }
      this._cas(goal, sql.EVALUATION_GOAL_UPDATE, [now]);
      this._checkpoint('evaluation.after_write', { goalId: cleanGoalId, attemptNo });
      this._appendEvent(cleanGoalId, sql.goalEvaluatedEvent({ idempotencyKey, attemptNo, evaluation, idempotencyHash, idempotencyAuthHash, now }));
      return this._requiredGoal(cleanGoalId);
    });
  }

  applyControllerDecision(goalId, input = {}) {
    const {
      cleanGoalId,
      status,
      phase,
      statusReason,
      attemptNo,
      noProgressStreak,
      progressFingerprint,
      eventType,
      payloadValue,
      leaseAuthorization,
      leaseOwner,
      leaseToken,
      releaseLease,
      idempotencyKey,
      payload,
      idempotencyHash,
      idempotencyAuthHash,
    } = sql.normalizeControllerDecisionInput(goalId, input);
    return this._transaction(() => {
      const replay = this._existingCommand(
        cleanGoalId, 'applyControllerDecision', idempotencyKey, idempotencyHash,
        leaseAuthorization
          ? { ...leaseAuthorization, allowReleased: releaseLease }
          : { allowUnleased: true },
      );
      if (replay) return replay;
      const goal = this._requiredGoal(cleanGoalId);
      this._assertMutable(goal);
      this._assertVersion(goal, input.expectedVersion);
      this._assertNoPendingExternalInteraction(cleanGoalId);
      const now = this._now();
      if (goal.leaseOwner && !leaseAuthorization) {
        throw new GoalStoreLeaseError(cleanGoalId, 'current lease requires paired authorization');
      }
      if (goal.leaseOwner) this._assertLease(goal, leaseOwner, leaseToken, now);
      if (status === 'paused') {
        this.db.prepare(sql.INTERRUPT_ATTEMPT_ON_PAUSE).run(now, cleanGoalId);
      }
      if (attemptNo > 0) {
        const changed = this.db.prepare(sql.ATTEMPT_PROGRESS_FINGERPRINT_UPDATE).run(progressFingerprint, cleanGoalId, attemptNo);
        if (Number(changed.changes) !== 1) {
          throw new GoalStoreError(`attempt ${attemptNo} was not found`, 'GOAL_ATTEMPT_NOT_FOUND');
        }
      }
      const terminalAtMs = TERMINAL_STATUSES.has(status) ? now : 0;
      this._cas(goal, sql.CONTROLLER_DECISION_GOAL_UPDATE, [
        status, phase, statusReason, noProgressStreak, progressFingerprint,
        releaseLease ? '' : goal.leaseOwner,
        releaseLease ? '' : goal.leaseToken,
        releaseLease ? 0 : goal.leaseExpiresAtMs,
        terminalAtMs, now,
      ]);
      this._checkpoint('controller_decision.after_write', { goalId: cleanGoalId, attemptNo, status, phase });
      this._appendEvent(cleanGoalId, sql.applyControllerDecisionEvent({ idempotencyKey, eventType, attemptNo, payloadValue, idempotencyHash, now, idempotencyAuthHash }));
      return this._requiredGoal(cleanGoalId);
    });
  }

  recoverExpiredAttempt(goalId, input = {}) {
    const {
      cleanGoalId,
      leaseOwner,
      leaseToken,
      attemptNo,
      idempotencyKey,
      idempotencyHash,
      idempotencyAuthHash,
    } = sql.normalizeRecoverExpiredAttemptInput(goalId, input);
    return this._transaction(() => {
      const replay = this._existingCommand(cleanGoalId, 'recoverExpiredAttempt', idempotencyKey, idempotencyHash, {
        owner: leaseOwner, leaseToken, allowReleased: true,
      });
      if (replay) return replay;
      const goal = this._requiredGoal(cleanGoalId);
      this._assertMutable(goal);
      this._assertVersion(goal, input.expectedVersion);
      const now = this._now();
      this._assertLeaseIdentity(goal, leaseOwner, leaseToken);
      if (!goal.leaseOwner || goal.leaseExpiresAtMs > now) {
        throw new GoalStoreLeaseError(cleanGoalId, 'running attempt lease has not expired', {
          leaseOwner: goal.leaseOwner, leaseExpiresAtMs: goal.leaseExpiresAtMs,
        });
      }
      const changed = this.db.prepare(sql.RECOVER_EXPIRED_ATTEMPT_UPDATE).run(now, cleanGoalId, attemptNo);
      if (Number(changed.changes) !== 1) {
        throw new GoalStoreError(`attempt ${attemptNo} is not running`, 'GOAL_ATTEMPT_CONFLICT');
      }
      this._cas(goal, sql.RECOVER_ATTEMPT_GOAL_UPDATE, [now]);
      this._checkpoint('attempt_recovery.after_write', { goalId: cleanGoalId, attemptNo });
      this._appendEvent(cleanGoalId, sql.goalAttemptRecoveredEvent({ idempotencyKey, attemptNo, idempotencyHash, now, idempotencyAuthHash }));
      return this._requiredGoal(cleanGoalId);
    });
  }

  createExternalInteraction(goalId, input = {}) {
    const { cleanGoalId, idempotencyKey } = sql.normalizeCreateInteractionInput(goalId, input);
    return this._transaction(() => {
      let goal = this._requiredGoal(cleanGoalId);
      const normalized = normalizeExternalInteraction(cleanGoalId, goal, input);
      const existing = this.db.prepare(
        'SELECT * FROM ctm_runtime_external_interactions WHERE operation_key = ?',
      ).get(normalized.operationKey);
      if (existing) {
        if (!hashesEqual(existing.semantic_hash, normalized.semanticHash)) {
          throw new GoalStoreIdempotencyError(idempotencyKey);
        }
        const replayAuth = leaseAuthorizationHash(cleanGoalId,
          requiredString(input.leaseOwner, 'leaseOwner'), requiredString(input.leaseToken, 'leaseToken'));
        if (!hashesEqual(existing.creation_auth_hash, replayAuth)) {
          throw new GoalStoreLeaseError(cleanGoalId, 'interaction replay was not authorized by its original lease generation');
        }
        if (Number(existing.creation_expected_version) !== safeInteger(input.expectedVersion, 'expectedVersion')) {
          throw new GoalStoreConflictError(cleanGoalId, Number(existing.creation_expected_version), input.expectedVersion);
        }
        return interactionFromRow(existing, this.inputKeyring);
      }
      this._assertMutable(goal);
      this._assertVersion(goal, input.expectedVersion);
      const now = this._now();
      this._assertLease(goal, input.leaseOwner, input.leaseToken, now);
      const creationAuthHash = leaseAuthorizationHash(cleanGoalId, input.leaseOwner, input.leaseToken);
      const attempt = this.db.prepare(sql.ATTEMPT_BY_NUMBER).get(cleanGoalId, normalized.attemptNo);
      const result = attempt ? revealAttemptContinuation(this.inputKeyring, parsePersistedJson(attempt.result_json,
        'ctm_runtime_goal_attempts', `${cleanGoalId}:${normalized.attemptNo}`, 'result_json'), cleanGoalId) : null;
      const detail = result?.waitState?.detail || {};
      if (!attempt || attempt.status !== 'finished' || result?.waitState?.requestId !== normalized.requestId
        || detail.providerTurnId !== normalized.providerTurnId || detail.toolCallId !== normalized.toolCallId
        || detail.interactionKind !== normalized.kind
        || (normalized.continuation
          && stableJson(detail.continuation) !== stableJson(normalized.continuation))) {
        throw new GoalStoreError('interaction does not match the finished provider operation', 'GOAL_INTERACTION_CONFLICT');
      }
      const status = normalized.kind === 'external_auth' ? 'waiting_user_auth'
        : (normalized.kind === 'pending_origin_consent' ? 'pending_origin_consent' : 'pending');
      const protectedContinuation = normalized.continuation
        ? stableJson(this.inputKeyring.protect(normalized.continuation, cleanGoalId)) : '';
      this.db.prepare(sql.INSERT_INTERACTION).run(
        normalized.interactionId, cleanGoalId, normalized.ctmSessionId, normalized.attemptNo,
        normalized.contractVersion, normalized.providerTurnId, normalized.toolCallId, normalized.requestId,
        normalized.operationKey, normalized.semanticHash, normalized.kind, normalized.source,
        normalized.origin, normalized.displayUrl, normalized.message, stableJson(normalized.browser),
        stableJson(normalized.completion), stableJson(normalized.question), protectedContinuation,
        stableJson(normalized.allowedActions), status, 1,
        creationAuthHash, input.expectedVersion,
        normalized.deadlineAtMs, now, now,
      );
      const phase = normalized.kind === 'approval' ? 'waiting_approval' : 'waiting_input';
      const reason = normalized.kind === 'external_auth' ? 'external_auth_required'
        : (normalized.kind === 'pending_origin_consent' ? 'origin_consent_required'
          : (normalized.kind === 'approval' ? 'approval_required' : 'user_input_required'));
      this._cas(goal, sql.INTERACTION_GOAL_PHASE_UPDATE,
      [phase, reason, now]);
      this._appendEvent(cleanGoalId, sql.interactionRequestedEvent({ idempotencyKey, normalized, now }));
      return interactionFromRow(this.db.prepare(
        'SELECT * FROM ctm_runtime_external_interactions WHERE interaction_id=?',
      ).get(normalized.interactionId), this.inputKeyring);
    });
  }

  getExternalInteraction(interactionId, { ctmSessionId } = {}) {
    const cleanId = requiredString(interactionId, 'interactionId');
    const sessionId = requiredString(ctmSessionId, 'ctmSessionId');
    const row = this.db.prepare(sql.INTERACTION_BY_ID_FOR_SESSION).get(cleanId, sessionId);
    if (!row) throw new GoalStoreError('interaction was not found', 'GOAL_INTERACTION_NOT_FOUND');
    return interactionFromRow(row, this.inputKeyring);
  }

  listExternalInteractions({ ctmSessionId, status = '', afterInteractionId = '', limit = 100 } = {}) {
    const sessionId = requiredString(ctmSessionId, 'ctmSessionId');
    const cap = Math.min(1_000, safeInteger(limit, 'limit', { min: 1 }));
    const cleanStatus = optionalString(status, 'status');
    const rows = this.db.prepare(sql.INTERACTIONS_PAGE_FOR_SESSION).all(sessionId, String(afterInteractionId || ''), cleanStatus, cleanStatus, cap + 1);
    return {
      items: rows.slice(0, cap).map((row) => interactionFromRow(row, this.inputKeyring)),
      nextCursor: rows.length > cap ? rows[cap - 1].interaction_id : null,
    };
  }

  listRecoverableExternalInteractions({ afterUpdatedAtMs = 0, afterInteractionId = '', limit = 100 } = {}) {
    const updated = safeInteger(afterUpdatedAtMs, 'afterUpdatedAtMs');
    const cap = Math.min(1_000, safeInteger(limit, 'limit', { min: 1 }));
    const rows = this.db.prepare(sql.RECOVERABLE_INTERACTIONS_PAGE).all(
      updated, updated, String(afterInteractionId || ''), cap + 1,
    );
    return {
      items: rows.slice(0, cap).map((row) => interactionFromRow(row)),
      nextCursor: rows.length > cap ? {
        afterUpdatedAtMs: Number(rows[cap - 1].updated_at_ms),
        afterInteractionId: rows[cap - 1].interaction_id,
      } : null,
    };
  }
// @a4-epilogue-begin
}, {
  proto: [
    '_now', '_checkpoint', '_transaction', '_requiredGoal', '_assertMutable', '_assertVersion',
    '_assertLeaseIdentity', '_assertLease', '_assertNoPendingExternalInteraction', '_existingCommand',
    '_existingAdmissionCommand', '_appendEvent', '_cas', 'getGoal', 'getOpenGoalForSession',
    'getLatestGoalForSession', 'listRecoverableGoals', 'createOrResume', '_insertObjectiveVersion',
    'getObjectiveVersion', 'listObjectiveVersions', 'listRequirements', 'addObjectiveVersion', 'resumeGoal',
    'armGoalRedrive', 'redriveGoal', 'cancelGoal', 'acquireLease', 'renewLease', 'startAttempt',
    'finishAttempt', 'appendEvidence', 'recordVerification', 'recordEvaluation', 'applyControllerDecision',
    'recoverExpiredAttempt', 'createExternalInteraction', 'getExternalInteraction', 'listExternalInteractions',
    'listRecoverableExternalInteractions',
  ],
  static: [],
  after: { proto: [
    'recordExternalInteractionAction', 'getExternalInteractionActionReplay', 'resolveExternalInteraction',
    'cancelExternalInteraction', 'claimExternalInteractionDelivery', 'completeExternalInteractionContinuation',
    'ackExternalInteractionDelivery', '_terminateExternalInteraction', 'expireExternalInteractions',
    'resolveWait', 'transitionGoal', 'listAttempts', 'listEvidence', 'listVerificationFacts', 'listEvents',
    'getSnapshot',
  ], static: [] },
});
}; // @a4-epilogue-end
