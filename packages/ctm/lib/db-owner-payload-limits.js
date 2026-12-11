'use strict';

const DB_OWNER_PAYLOAD_LIMITS = Object.freeze({
  restoreIdentities: 64,
  recentSessions: 100,
  reconMetadata: 25,
  reconUpserts: 3,
  reconChildren: 25,
  reconOrphans: 100,
  integrityRecovery: 100,
  relinkAuditTabs: 100,
  restoreProjectDirs: 128,
  memdaTranscripts: 512,
});

function boundedPayloadArray(payload, key, max) {
  const rows = Array.isArray(payload?.[key]) ? payload[key] : [];
  if (rows.length <= max) return rows;
  const error = new Error(`DB owner payload '${key}' exceeds receiver cap ${max}`);
  error.code = 'CTM_DB_OWNER_PAYLOAD_TOO_LARGE';
  error.key = key;
  error.max = max;
  throw error;
}

module.exports = { DB_OWNER_PAYLOAD_LIMITS, boundedPayloadArray };
