'use strict';
const S = require('../state');
const previsionIdentity = require('../parts/01-revision-identity');
const REDRIVE_MAX_ATTEMPTS = 5;



S.__module.exports = {
  GoalController: S.GoalController,
  GoalControllerAdapterError: S.GoalControllerAdapterError,
  GoalControllerCheckpointError: S.GoalControllerCheckpointError,
  GoalControllerWaitConflictError: S.GoalControllerWaitConflictError,
  REQUIRED_STORE_METHODS: S.REQUIRED_STORE_METHODS,
  DURABLE_CHECKPOINTS: S.DURABLE_CHECKPOINTS,
  redriveEligible: previsionIdentity.redriveEligible,
  fullJitterRedriveDelayMs: previsionIdentity.fullJitterRedriveDelayMs,
  REDRIVE_BASE_MS: S.REDRIVE_BASE_MS,
  REDRIVE_MAX_MS: S.REDRIVE_MAX_MS,
  REDRIVE_MAX_ATTEMPTS,
};