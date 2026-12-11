'use strict';

// Status/enum tables and the enum guard used by the Postgres lane.

const {
  TERMINAL_STATUSES,
} = require('../runtime-goal-store-sql/store-values');

const OPEN_STATUSES = new Set(['active', 'paused', 'blocked']);
const GOAL_STATUSES = new Set([...OPEN_STATUSES, ...TERMINAL_STATUSES]);
const ATTEMPT_STATUSES = new Set(['running', 'finished', 'failed', 'interrupted']);
const VERIFICATION_STATUSES = new Set(['not_run', 'passed', 'failed']);

function ensureEnum(value, allowed, name) {
  if (!allowed.has(value)) throw new TypeError(`unknown ${name}: ${String(value)}`);
  return value;
}

module.exports = {
  ATTEMPT_STATUSES,
  GOAL_STATUSES,
  OPEN_STATUSES,
  VERIFICATION_STATUSES,
  ensureEnum,
};
