'use strict';

// The setup wizard writes a model_defaults row for each role
// (chat, coding, background, judge) naming the model the wizard just chose — so a fresh install is
// never "unset" and never silently falls back to a provider default nobody chose.
//
// This lives in its own module because `brain/models.js` is line-frozen
// (lint/file-size-freeze.json); the frozen writer calls ensureSetupRoleDefaults() with one
// line. The write is INSERT-only for a role that has NO row — an existing pin/auto row is
// never overwritten (`INSERT ... SELECT ... WHERE NOT EXISTS`). route_mode/identity_id keep
// their column defaults ('pinned' / NULL), which is exactly the legacy pinned shape
// llm/model-roles.js resolves through the registry row named here.

// `judge` is
// the fourth role. The seed below writes it with follows_task=FOLLOWABLE.judge ('background'), so a
// fresh install's judge is a follower of background exactly like the migration-119 back-fill leaves
// an upgraded brain.
const ROLES = Object.freeze(['chat', 'coding', 'background', 'judge']);

// The seeded coding row is a FOLLOWER of chat — the same relation migration 118's
// back-fill gives an upgraded brain. The relation table itself is the one definition
// (brain/model-defaults-follow.js); this module only needs its keys here.
const { FOLLOWABLE } = require('./model-defaults-follow');

// `db` is the open brain handle; `modelRegistryId` is the registry id of the chosen model
// (null means "nothing to name", so no row is written). Caller owns the transaction.
//
// The `follows_task` column is migration 118's (brain/model-defaults-choice-schema.js); a brain that
// has not walked the ladder yet has no such column, so the INSERT is written both ways rather than
// throwing "no such column" at a caller that only wants a role seeded.
function ensureSetupRoleDefaults(db, { modelRegistryId } = {}) {
  if (!db || !modelRegistryId) return;
  let hasFollow = false;
  try { hasFollow = db.prepare('PRAGMA table_info(model_defaults)').all().some((c) => c.name === 'follows_task'); } catch { /* expected: an unreadable pragma means no follow column */ }
  const stmt = hasFollow
    ? db.prepare(`
      INSERT INTO model_defaults (task_type, model_registry_id, strategy, quorum_size, updated_at, follows_task)
      SELECT ?, ?, 'single', 1, datetime('now'), ?
      WHERE NOT EXISTS (SELECT 1 FROM model_defaults WHERE task_type = ?)
    `)
    : db.prepare(`
      INSERT INTO model_defaults (task_type, model_registry_id, strategy, quorum_size, updated_at)
      SELECT ?, ?, 'single', 1, datetime('now')
      WHERE NOT EXISTS (SELECT 1 FROM model_defaults WHERE task_type = ?)
    `);
  for (const role of ROLES) {
    if (hasFollow) stmt.run(role, modelRegistryId, FOLLOWABLE[role] || null, role);
    else stmt.run(role, modelRegistryId, role);
  }
}

module.exports = { ensureSetupRoleDefaults, ROLES };
