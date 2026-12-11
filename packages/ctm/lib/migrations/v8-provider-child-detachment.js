'use strict';

// Schema v8: Remove provider-native child threads from CTM top-level sessions.
//
// Codex subagent rollout files are real provider transcripts, but they are
// child threads of an owning Codex session. CTM should index those identities
// for lineage/search without promoting them into Recent Sessions or restart
// lifecycle rows. Preserve the child agent_sessions record, detach it from its
// accidental ctm_sessions owner, then remove only the orphaned CTM tab/cache
// rows.
//
// Extracted verbatim from db.js's inline migrateToV8 (per-version extraction).
// `detachPromotedProviderChildSessions` is db.js's own function, passed in via deps
// because it is also called outside the migration ladder (repair/maintenance paths).

function migrateToV8(deps) {
  const { setSchemaVersion, detachPromotedProviderChildSessions } = deps;
  const result = detachPromotedProviderChildSessions();
  setSchemaVersion(8);
  console.log(
    `[db] Schema migrated to v8 (provider child detachment, detached=${result.detached}, deleted=${result.deletedCtmSessions}, skipped=${result.skipped})`
  );
}

module.exports = { migrateToV8 };
