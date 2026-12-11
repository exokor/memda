// @a4-section runtime-goal-store-postgres/methods-a mode=class (34 members of class PostgresRuntimeGoalStore) -- moved verbatim from ../runtime-goal-store-postgres.js (V lines 39-701) by tools/split-section.js. Edit the body
// normally; after any edit run `node tools/split-section.js rebuild <entry>` (see docs/contributing/split-files.md).
module.exports = function a4Section(srv) { // @a4-prelude-begin
'use strict';
let GoalStoreConflictError, GoalStoreError, GoalStoreIdempotencyError, GoalStoreLeaseError,
  GoalStoreOpenGoalError, GoalStoreTerminalError, LEASE_SCOPED_OPERATIONS, TERMINAL_STATUSES, crypto,
  goalEventId, goalFromRow, hashesEqual, leaseAuthorizationHash, protectAttemptContinuation, requiredString,
  safeInteger, sql, stableJson;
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
  hashesEqual: (v) => { hashesEqual = v; }, leaseAuthorizationHash: (v) => { leaseAuthorizationHash = v; },
  protectAttemptContinuation: (v) => { protectAttemptContinuation = v; },
  requiredString: (v) => { requiredString = v; }, safeInteger: (v) => { safeInteger = v; },
  sql: (v) => { sql = v; }, stableJson: (v) => { stableJson = v; },
});
srv.$members(() => class a4$Members {
// @a4-prelude-end

  async close() {
    if (this._closed) return;
    this._closed = true;
    if (this.ownsPool && typeof this.pool.end === 'function') await this.pool.end();
  }

  _now() {
    return safeInteger(this.clock(), 'clock result');
  }

  _checkpoint(stage, context = {}) {
    if (this.faultInjector) this.faultInjector(stage, context);
  }

  async _transaction(fn) {
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      const result = await fn(client);
      await client.query('COMMIT');
      return result;
    } catch (error) {
      try { await client.query('ROLLBACK'); } catch (rollbackError) { void rollbackError; }
      throw error;
    } finally {
      client.release();
    }
  }

  async _goal(queryable, goalId, { forUpdate = false } = {}) {
    const cleanGoalId = requiredString(goalId, 'goalId');
    const { rows } = await queryable.query(sql.goalByIdSql(forUpdate), [cleanGoalId]);
    return goalFromRow(rows[0]);
  }

  async _requiredGoal(queryable, goalId, { forUpdate = false } = {}) {
    const cleanGoalId = requiredString(goalId, 'goalId');
    const goal = await this._goal(queryable, cleanGoalId, { forUpdate });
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

  async _existingCommand(queryable, goalId, operation, idempotencyKey, idempotencyHash, authorization = null) {
    const cleanGoalId = requiredString(goalId, 'goalId');
    const scope = requiredString(operation, 'operation');
    const key = requiredString(idempotencyKey, 'idempotencyKey');
    const { rows } = await queryable.query(sql.EVENT_IDEMPOTENCY_LOOKUP, [cleanGoalId, scope, key]);
    const row = rows[0];
    if (!row) return null;
    const goal = await this._requiredGoal(queryable, row.goal_id);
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

  async _existingAdmissionCommand(queryable, ctmSessionId, idempotencyKey, idempotencyHash) {
    const sessionId = requiredString(ctmSessionId, 'ctmSessionId');
    const key = requiredString(idempotencyKey, 'idempotencyKey');
    const { rows } = await queryable.query(sql.ADMISSION_EVENT_LOOKUP, [sessionId, key]);
    const row = rows[0];
    if (!row) return null;
    if (row.idempotency_hash !== idempotencyHash) throw new GoalStoreIdempotencyError(key);
    return this._requiredGoal(queryable, row.goal_id);
  }

  async _assertNoPendingExternalInteraction(queryable, goalId) {
    const { rows } = await queryable.query(sql.PENDING_INTERACTION_FOR_GOAL, [goalId]);
    if (rows[0]) throw new GoalStoreError('pending external interaction owns the goal transition',
      'GOAL_INTERACTION_PENDING', { goalId, interactionId: rows[0].interaction_id });
  }

  async _lockedCommandGoal(
    queryable, goalId, operation, idempotencyKey, idempotencyHash, authorization = null,
  ) {
    const goal = await this._requiredGoal(queryable, goalId, { forUpdate: true });
    const replay = await this._existingCommand(
      queryable, goalId, operation, idempotencyKey, idempotencyHash, authorization,
    );
    return { goal, replay };
  }

  async _appendEvent(queryable, goalId, {
    operation, idempotencyKey, eventType, attemptNo = null, payload = {}, idempotencyHash,
    idempotencyAuthHash = '', now,
  }) {
    const scope = requiredString(operation, 'operation');
    const key = requiredString(idempotencyKey, 'idempotencyKey');
    const { rows } = await queryable.query(sql.NEXT_EVENT_SEQUENCE, [goalId]);
    const seq = Number(rows[0].seq);
    await queryable.query(sql.INSERT_GOAL_EVENT, [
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
    ]);
  }

  async _cas(queryable, goal, setSql, params) {
    const result = await queryable.query(sql.casSql(setSql, params), [...params, goal.goalId, goal.version]);
    if (Number(result.rowCount) !== 1) {
      const current = await this._goal(queryable, goal.goalId);
      throw new GoalStoreConflictError(goal.goalId, goal.version, current?.version ?? 0);
    }
  }

  async _insertObjectiveVersion(queryable, goalId, normalized, now) {
    await queryable.query(sql.INSERT_OBJECTIVE_VERSION, [
      goalId,
      normalized.contractVersion,
      normalized.objectiveText,
      normalized.objectiveHash,
      normalized.contractJson,
      now,
    ]);
    for (const requirement of normalized.requirements) {
      await queryable.query(sql.INSERT_REQUIREMENT, [
        goalId,
        normalized.contractVersion,
        requirement.requirementId,
        stableJson(requirement.requirement),
        requirement.order,
        now,
      ]);
    }
  }

  async getGoal(goalId) {
    return this._goal(this.pool, goalId);
  }

  async getOpenGoalForSession(sessionId) {
    const cleanSessionId = requiredString(sessionId, 'sessionId');
    const { rows } = await this.pool.query(sql.OPEN_GOAL_FOR_SESSION, [cleanSessionId]);
    return goalFromRow(rows[0]);
  }

  async getLatestGoalForSession(sessionId) {
    const cleanSessionId = requiredString(sessionId, 'sessionId');
    const { rows } = await this.pool.query(sql.LATEST_GOAL_FOR_SESSION, [cleanSessionId]);
    return goalFromRow(rows[0]);
  }

  async listRecoverableGoals(atMs = this._now()) {
    const now = safeInteger(atMs, 'atMs');
    const { rows } = await this.pool.query(sql.RECOVERABLE_GOALS, [now]);
    return rows.map(goalFromRow);
  }

  async createOrResume(input = {}) {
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
    return this._transaction(async (client) => {
      // An absent row cannot be protected by SELECT ... FOR UPDATE. Serialize
      // admission per CTM session so concurrent proposed goal ids reconcile
      // against the committed winner instead of leaking a raw partial-UNIQUE
      // violation from idx_runtime_goals_one_open_per_session.
      await client.query(
        'SELECT pg_advisory_xact_lock(hashtextextended($1, 0))',
        [`runtime-goal-admission:${ctmSessionId}`],
      );
      const replay = await this._existingAdmissionCommand(
        client, ctmSessionId, idempotencyKey, idempotencyHash,
      );
      if (replay) return replay;
      const byId = await this._goal(client, goalId, { forUpdate: true });
      if (byId) {
        this._assertMutable(byId);
        if (byId.ctmSessionId === ctmSessionId && stableJson(byId.contract) === normalized.contractJson) {
          const now = this._now();
          await this._appendEvent(client, byId.goalId, sql.goalResumeNoopEvent({ idempotencyKey, goalId, normalized, idempotencyHash, now }));
          return this._requiredGoal(client, byId.goalId);
        }
        throw new GoalStoreOpenGoalError(ctmSessionId, byId.goalId);
      }
      const { rows: openRows } = await client.query(sql.GOAL_BY_ID_FOR_SESSION, [ctmSessionId]);
      const open = goalFromRow(openRows[0]);
      if (open) {
        if (stableJson(open.contract) === normalized.contractJson) {
          const now = this._now();
          await this._appendEvent(client, open.goalId, sql.goalResumeNoopEvent2({ idempotencyKey, goalId, normalized, idempotencyHash, now }));
          return this._requiredGoal(client, open.goalId);
        }
        throw new GoalStoreOpenGoalError(ctmSessionId, open.goalId);
      }
      const now = this._now();
      await client.query(sql.INSERT_GOAL, [
        goalId,
        ctmSessionId,
        sourceRuntimeTurnId,
        currentActivationTurnId,
        normalized.objectiveText,
        normalized.objectiveHash,
        normalized.contractJson,
        tokenBudget,
        costBudgetUsd,
        attemptBudget,
        deadlineAtMs,
        now,
        now,
      ]);
      await this._insertObjectiveVersion(client, goalId, normalized, now);
      this._checkpoint('admission.after_write', { goalId });
      await this._appendEvent(client, goalId, sql.goalCreatedEvent({ idempotencyKey, sourceRuntimeTurnId, idempotencyHash, now }));
      return this._requiredGoal(client, goalId);
    });
  }

  async getObjectiveVersion(goalId, contractVersion) {
    const cleanGoalId = requiredString(goalId, 'goalId');
    const version = safeInteger(contractVersion, 'contractVersion', { min: 1 });
    const { rows } = await this.pool.query(sql.OBJECTIVE_VERSION_BY_ID, [cleanGoalId, version]);
    const row = rows[0];
    if (!row) return null;
    return sql.objectiveVersionFromRow(row);
  }

  async listObjectiveVersions(goalId) {
    const cleanGoalId = requiredString(goalId, 'goalId');
    const { rows } = await this.pool.query(sql.OBJECTIVE_VERSION_NUMBERS, [cleanGoalId]);
    return Promise.all(rows.map((row) => this.getObjectiveVersion(cleanGoalId, Number(row.contract_version))));
  }

  async listRequirements(goalId, contractVersion) {
    const cleanGoalId = requiredString(goalId, 'goalId');
    const version = safeInteger(contractVersion, 'contractVersion', { min: 1 });
    const { rows } = await this.pool.query(sql.REQUIREMENTS_FOR_VERSION, [cleanGoalId, version]);
    return rows.map((row) => sql.requirementFromRow(row));
  }

  async addObjectiveVersion(goalId, input = {}) {
    const {
      cleanGoalId,
      idempotencyKey,
      normalized,
      idempotencyHash,
    } = sql.normalizeAddObjectiveVersionInput(goalId, input);
    return this._transaction(async (client) => {
      const { goal, replay } = await this._lockedCommandGoal(
        client, cleanGoalId, 'addObjectiveVersion', idempotencyKey, idempotencyHash,
      );
      if (replay) return replay;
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
      await this._insertObjectiveVersion(client, cleanGoalId, normalized, now);
      const cancelledInteractions = await client.query(sql.CANCEL_INTERACTIONS_BELOW_VERSION, [now, cleanGoalId, normalized.contractVersion]);
      await this._cas(client, goal, sql.OBJECTIVE_VERSION_GOAL_SET, [
        normalized.objectiveText,
        normalized.objectiveHash,
        normalized.contractVersion,
        normalized.contractJson,
        Number(cancelledInteractions.rowCount),
        now,
      ]);
      this._checkpoint('objective.after_write', { goalId: cleanGoalId });
      await this._appendEvent(client, cleanGoalId, sql.goalObjectiveVersionAddedEvent({ idempotencyKey, normalized, idempotencyHash, now }));
      return this._requiredGoal(client, cleanGoalId);
    });
  }

  async resumeGoal(goalId, input = {}) {
    const {
      cleanGoalId,
      activationTurnId,
      idempotencyKey,
      idempotencyHash,
    } = sql.normalizeResumeGoalInput(goalId, input);
    return this._transaction(async (client) => {
      const replay = await this._existingCommand(
        client, cleanGoalId, 'resumeGoal', idempotencyKey, idempotencyHash,
      );
      if (replay) return replay;
      const goal = await this._requiredGoal(client, cleanGoalId);
      this._assertVersion(goal, input.expectedVersion);
      if (goal.status !== 'blocked' && goal.status !== 'paused') {
        throw new GoalStoreTerminalError(cleanGoalId, goal.status);
      }
      const now = this._now();
      await this._cas(client, goal, sql.RESUME_GOAL_SET, [activationTurnId, now]);
      this._checkpoint('resume.after_write', { goalId: cleanGoalId });
      await this._appendEvent(client, cleanGoalId, sql.goalResumedEvent({ idempotencyKey, activationTurnId, idempotencyHash, now }));
      return this._requiredGoal(client, cleanGoalId);
    });
  }

  async cancelGoal(goalId, input = {}) {
    const { cleanGoalId, reason, idempotencyKey, idempotencyHash } = sql.normalizeCancelGoalInput(goalId, input);
    return this._transaction(async (client) => {
      const replay = await this._existingCommand(
        client, cleanGoalId, 'cancelGoal', idempotencyKey, idempotencyHash,
      );
      if (replay) return replay;
      const goal = await this._requiredGoal(client, cleanGoalId);
      this._assertMutable(goal);
      this._assertVersion(goal, input.expectedVersion);
      const now = this._now();
      await client.query(sql.INTERRUPT_RUNNING_ATTEMPT, [now, cleanGoalId]);
      await client.query(sql.CANCEL_PENDING_INTERACTIONS_FOR_GOAL, [now, cleanGoalId]);
      await this._cas(client, goal, sql.CANCEL_GOAL_SET, [reason, now, now]);
      this._checkpoint('cancel.after_write', { goalId: cleanGoalId });
      await this._appendEvent(client, cleanGoalId, sql.goalCancelledEvent({ idempotencyKey, reason, idempotencyHash, now }));
      return this._requiredGoal(client, cleanGoalId);
    });
  }

  async acquireLease(goalId, input = {}) {
    const {
      cleanGoalId,
      owner,
      ttlMs,
      idempotencyKey,
      idempotencyHash,
    } = sql.normalizeAcquireLeaseInput(goalId, input);
    return this._transaction(async (client) => {
      const { goal, replay } = await this._lockedCommandGoal(
        client, cleanGoalId, 'acquireLease', idempotencyKey, idempotencyHash,
      );
      if (replay) return replay;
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
      await this._cas(client, goal,
        'lease_owner = $1, lease_token = $2, lease_expires_at_ms = $3, version = version + 1, updated_at_ms = $4',
        [owner, leaseToken, expiresAt, now]);
      this._checkpoint('lease.after_write', { goalId: cleanGoalId });
      await this._appendEvent(client, cleanGoalId, sql.goalLeaseAcquiredEvent({ idempotencyKey, owner, expiresAt, idempotencyHash, now }));
      return this._requiredGoal(client, cleanGoalId);
    });
  }

  async renewLease(goalId, input = {}) {
    const {
      cleanGoalId,
      owner,
      leaseToken,
      ttlMs,
      idempotencyKey,
      idempotencyHash,
      idempotencyAuthHash,
    } = sql.normalizeRenewLeaseInput(goalId, input);
    return this._transaction(async (client) => {
      const { goal, replay } = await this._lockedCommandGoal(
        client, cleanGoalId, 'renewLease', idempotencyKey, idempotencyHash,
        { owner, leaseToken, allowReleased: false },
      );
      if (replay) return replay;
      this._assertMutable(goal);
      this._assertVersion(goal, input.expectedVersion);
      const now = this._now();
      this._assertLeaseIdentity(goal, owner, leaseToken);
      const expiresAt = now + ttlMs;
      await this._cas(client, goal,
        'lease_expires_at_ms = $1, version = version + 1, updated_at_ms = $2',
        [expiresAt, now]);
      this._checkpoint('lease_renewal.after_write', { goalId: cleanGoalId });
      await this._appendEvent(client, cleanGoalId, sql.goalLeaseRenewedEvent({ idempotencyKey, owner, expiresAt, idempotencyHash, idempotencyAuthHash, now }));
      return this._requiredGoal(client, cleanGoalId);
    });
  }

  async startAttempt(goalId, input = {}) {
    const {
      cleanGoalId,
      leaseOwner,
      leaseToken,
      activationTurnId,
      providerRunId,
      startRevision,
      startRevisionIdentity,
      idempotencyKey,
      payload,
      idempotencyHash,
      idempotencyAuthHash,
    } = sql.normalizeStartAttemptInput(goalId, input);
    return this._transaction(async (client) => {
      const { goal, replay } = await this._lockedCommandGoal(
        client, cleanGoalId, 'startAttempt', idempotencyKey, idempotencyHash,
        { owner: leaseOwner, leaseToken, allowReleased: false },
      );
      if (replay) return replay;
      this._assertMutable(goal);
      this._assertVersion(goal, input.expectedVersion);
      const now = this._now();
      this._assertLease(goal, leaseOwner, leaseToken, now);
      const attemptNo = goal.attemptCount + 1;
      await client.query(sql.INSERT_ATTEMPT, [
        cleanGoalId, attemptNo, goal.contractVersion, activationTurnId, providerRunId,
        startRevision, stableJson(startRevisionIdentity), now,
      ]);
      await this._cas(client, goal,
        "attempt_count = $1, current_activation_turn_id = $2, phase = 'running', version = version + 1, updated_at_ms = $3",
        [attemptNo, activationTurnId, now]);
      this._checkpoint('attempt.after_write', { goalId: cleanGoalId, attemptNo });
      await this._appendEvent(client, cleanGoalId, sql.goalAttemptStartedEvent({ idempotencyKey, attemptNo, activationTurnId, providerRunId, startRevision, startRevisionIdentity, idempotencyHash, idempotencyAuthHash, now }));
      return this._requiredGoal(client, cleanGoalId);
    });
  }

  async finishAttempt(goalId, input = {}) {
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
    return this._transaction(async (client) => {
      const { goal, replay } = await this._lockedCommandGoal(
        client, cleanGoalId, 'finishAttempt', idempotencyKey, idempotencyHash,
        { owner: leaseOwner, leaseToken, allowReleased: false },
      );
      if (replay) return replay;
      this._assertMutable(goal);
      this._assertVersion(goal, input.expectedVersion);
      const now = this._now();
      this._assertLease(goal, leaseOwner, leaseToken, now);
      const changed = await client.query(sql.FINISH_ATTEMPT_UPDATE, [
        status,
        endRevision,
        stableJson(endRevisionIdentity),
        candidateAnswerRef,
        stopKind,
        progressFingerprint,
        stableJson(protectAttemptContinuation(this.inputKeyring, resultValue, cleanGoalId)),
        now,
        cleanGoalId,
        attemptNo,
      ]);
      if (Number(changed.rowCount) !== 1) {
        throw new GoalStoreError(`attempt ${attemptNo} is not running`, 'GOAL_ATTEMPT_CONFLICT', {
          goalId: cleanGoalId, attemptNo,
        });
      }
      await this._cas(client, goal,
        "phase = 'evaluating', tokens_used = tokens_used + $1, cost_usd = cost_usd + $2, version = version + 1, updated_at_ms = $3",
        [tokenDelta, costUsd, now]);
      this._checkpoint('attempt_finish.after_write', { goalId: cleanGoalId, attemptNo });
      await this._appendEvent(client, cleanGoalId, sql.goalAttemptFinishedEvent({ idempotencyKey, attemptNo, status, endRevision, endRevisionIdentity, candidateAnswerRef, stopKind, progressFingerprint, idempotencyHash, idempotencyAuthHash, now }));
      return this._requiredGoal(client, cleanGoalId);
    });
  }

  async appendEvidence(goalId, input = {}) {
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
      idempotencyHash,
      idempotencyAuthHash,
    } = sql.normalizeAppendEvidenceInput(goalId, input);
    return this._transaction(async (client) => {
      const { goal, replay } = await this._lockedCommandGoal(
        client, cleanGoalId, 'appendEvidence', idempotencyKey, idempotencyHash,
        { owner: leaseOwner, leaseToken, allowReleased: false },
      );
      if (replay) return replay;
      this._assertMutable(goal);
      this._assertVersion(goal, input.expectedVersion);
      const now = this._now();
      this._assertLease(goal, leaseOwner, leaseToken, now);
      const { rows } = await client.query(sql.EVIDENCE_SOURCE_FINGERPRINT, [cleanGoalId, sourceEventId]);
      const duplicate = rows[0];
      if (duplicate) {
        if (duplicate.source_fingerprint !== sourceFingerprint) {
          throw new GoalStoreIdempotencyError(sourceEventId);
        }
        await this._appendEvent(client, cleanGoalId, sql.goalEvidenceDuplicateIgnoredEvent({ idempotencyKey, attemptNo, evidenceId, sourceEventId, idempotencyHash, idempotencyAuthHash, now }));
        return this._requiredGoal(client, cleanGoalId);
      }
      await client.query(sql.INSERT_EVIDENCE, [
        evidenceId,
        cleanGoalId,
        attemptNo,
        sourceEventId,
        kind,
        authority,
        stableJson(evidence.requirementIds),
        workspaceRevision,
        stableJson(subject),
        result,
        digest,
        transcriptRef,
        sourceFingerprint,
        now,
      ]);
      await this._cas(client, goal,
        'version = version + 1, updated_at_ms = $1',
        [now]);
      this._checkpoint('evidence.after_write', { goalId: cleanGoalId, evidenceId });
      await this._appendEvent(client, cleanGoalId, sql.goalEvidenceRecordedEvent({ idempotencyKey, attemptNo, evidenceId, sourceEventId, kind, workspaceRevision, result, idempotencyHash, idempotencyAuthHash, now }));
      return this._requiredGoal(client, cleanGoalId);
    });
  }

  async recordVerification(goalId, input = {}) {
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
      idempotencyHash,
      idempotencyAuthHash,
    } = sql.normalizeRecordVerificationInput(goalId, input);
    return this._transaction(async (client) => {
      const { goal, replay } = await this._lockedCommandGoal(
        client, cleanGoalId, 'recordVerification', idempotencyKey, idempotencyHash,
        { owner: leaseOwner, leaseToken, allowReleased: false },
      );
      if (replay) return replay;
      this._assertMutable(goal);
      this._assertVersion(goal, input.expectedVersion);
      const now = this._now();
      this._assertLease(goal, leaseOwner, leaseToken, now);
      await client.query(sql.INSERT_VERIFICATION, [
        verificationId,
        cleanGoalId,
        attemptNo,
        workspaceRevision,
        status,
        stableJson(plan),
        stableJson(result),
        reason,
        now,
      ]);
      const attemptChange = await client.query(sql.ATTEMPT_VERIFICATION_UPDATE, [
        stableJson(plan),
        stableJson({ ...result, status, reason, workspaceRevision }),
        cleanGoalId,
        attemptNo,
      ]);
      if (Number(attemptChange.rowCount) !== 1) {
        throw new GoalStoreError(`attempt ${attemptNo} was not found`, 'GOAL_ATTEMPT_NOT_FOUND');
      }
      await this._cas(client, goal,
        "phase = 'verifying', version = version + 1, updated_at_ms = $1", [now]);
      this._checkpoint('verification.after_write', { goalId: cleanGoalId, verificationId });
      await this._appendEvent(client, cleanGoalId, sql.goalVerificationRecordedEvent({ idempotencyKey, attemptNo, verificationId, workspaceRevision, status, reason, idempotencyHash, idempotencyAuthHash, now }));
      return this._requiredGoal(client, cleanGoalId);
    });
  }
// @a4-epilogue-begin
}, {
  proto: [
    'close', '_now', '_checkpoint', '_transaction', '_goal', '_requiredGoal', '_assertMutable',
    '_assertVersion', '_assertLeaseIdentity', '_assertLease', '_existingCommand', '_existingAdmissionCommand',
    '_assertNoPendingExternalInteraction', '_lockedCommandGoal', '_appendEvent', '_cas',
    '_insertObjectiveVersion', 'getGoal', 'getOpenGoalForSession', 'getLatestGoalForSession',
    'listRecoverableGoals', 'createOrResume', 'getObjectiveVersion', 'listObjectiveVersions',
    'listRequirements', 'addObjectiveVersion', 'resumeGoal', 'cancelGoal', 'acquireLease', 'renewLease',
    'startAttempt', 'finishAttempt', 'appendEvidence', 'recordVerification',
  ],
  static: [],
  after: { proto: [
    'recordEvaluation', 'applyControllerDecision', 'recoverExpiredAttempt', 'createExternalInteraction',
    'getExternalInteraction', 'listExternalInteractions', 'listRecoverableExternalInteractions',
    'recordExternalInteractionAction', 'getExternalInteractionActionReplay', 'resolveExternalInteraction',
    'cancelExternalInteraction', 'claimExternalInteractionDelivery', 'ackExternalInteractionDelivery',
    'completeExternalInteractionContinuation', '_terminateExternalInteraction', 'expireExternalInteractions',
    'resolveWait', 'transitionGoal', 'listEvidence', 'listAttempts', 'listVerificationFacts', 'listEvents',
    'getSnapshot',
  ], static: [] },
});
}; // @a4-epilogue-end
