'use strict';

// Runtime goal ledger invariant-trigger schema text (SQLite lane).

const RUNTIME_GOAL_INVARIANT_TRIGGERS = `
      CREATE TRIGGER IF NOT EXISTS trg_runtime_goal_objective_versions_immutable
        BEFORE UPDATE ON ctm_runtime_goal_objective_versions
        BEGIN SELECT RAISE(ABORT, 'runtime goal objective versions are immutable'); END;
      CREATE TRIGGER IF NOT EXISTS trg_runtime_goal_requirements_immutable
        BEFORE UPDATE ON ctm_runtime_goal_requirements
        BEGIN SELECT RAISE(ABORT, 'runtime goal requirements are immutable'); END;
      CREATE TRIGGER IF NOT EXISTS trg_runtime_goal_events_append_only
        BEFORE UPDATE ON ctm_runtime_goal_events
        BEGIN SELECT RAISE(ABORT, 'runtime goal events are append-only'); END;
    `;

module.exports = {
  RUNTIME_GOAL_INVARIANT_TRIGGERS,
};
