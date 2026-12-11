'use strict';

// Durable runtime goal ledger error taxonomy.


class GoalStoreError extends Error {
  constructor(message, code, details = {}) {
    super(message);
    this.name = new.target.name;
    this.code = code;
    Object.assign(this, details);
  }
}

class GoalStoreConflictError extends GoalStoreError {
  constructor(goalId, expectedVersion, actualVersion) {
    super(
      `goal ${goalId} version conflict: expected ${expectedVersion}, actual ${actualVersion}`,
      'GOAL_VERSION_CONFLICT',
      { goalId, expectedVersion, actualVersion },
    );
  }
}

class GoalStoreLeaseError extends GoalStoreError {
  constructor(goalId, message, details = {}) {
    super(`goal ${goalId} lease conflict: ${message}`, 'GOAL_LEASE_CONFLICT', { goalId, ...details });
  }
}

class GoalStoreTerminalError extends GoalStoreError {
  constructor(goalId, status) {
    super(`goal ${goalId} is terminal (${status})`, 'GOAL_TERMINAL', { goalId, status });
  }
}

class GoalStoreOpenGoalError extends GoalStoreError {
  constructor(sessionId, goalId) {
    super(
      `session ${sessionId} already has open goal ${goalId}`,
      'GOAL_OPEN_CONFLICT',
      { sessionId, goalId },
    );
  }
}

class GoalStoreIdempotencyError extends GoalStoreError {
  constructor(idempotencyKey) {
    super(
      `idempotency key ${idempotencyKey} was already used for a different mutation`,
      'GOAL_IDEMPOTENCY_CONFLICT',
      { idempotencyKey },
    );
  }
}

class GoalStoreCorruptionError extends GoalStoreError {
  constructor(table, rowKey, field, cause) {
    super(
      `durable goal ledger corruption in ${table}.${field} at ${rowKey}`,
      'GOAL_STORE_CORRUPTION',
      { table, rowKey, field, cause },
    );
  }
}

module.exports = {
  GoalStoreConflictError,
  GoalStoreCorruptionError,
  GoalStoreError,
  GoalStoreIdempotencyError,
  GoalStoreLeaseError,
  GoalStoreOpenGoalError,
  GoalStoreTerminalError,
};
