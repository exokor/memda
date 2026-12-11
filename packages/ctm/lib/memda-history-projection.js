'use strict';

const crypto = require('node:crypto');
const { createErrorSink } = require('./error-sink');
const { persistProjectionManifest } = require('./storage/memda-history-projection-store');
const { classifyMemdaRowKind } = require('./memda-row-kind');
const {
  readProjectionSourceHwm,
  sourceProgressSuspect,
  hasActiveProjectionSource,
} = require('./projection-source-hwm');

// Default ON per repo flag convention
// (`!== '0'`). Flag '0' restores the previous behavior everywhere this flag is checked
// manifest validity stays a pure self-comparison against session_message_rows, the sweep
// keeps rewriting row_count down, and 'suspect' is never stamped.
function _projectionSourceHwmEnabled() {
  return process.env.CTM_PROJECTION_SOURCE_HWM !== '0';
}

// Shrink-legitimacy marker: written by callers (activateConversationSourceGeneration)
// that KNOW a row_count drop is a legitimate full replace, not data loss. Single-use — the
// next completeProjectionBuild that sees a shrink consumes (deletes) it. Kept deliberately
// tiny; investigated prompt-purge-store.js first and found its
// purgeCtmPromptFamily already DELETES the manifest row outright as part of the purge
// transaction, so a purge-driven shrink never has a "prior" manifest to compare against at
// the next rebuild — no separate marker needed for that path.
function _hasShrinkAuditTable(db) {
  return tableExists(db, 'memda_projection_shrink_audit');
}

function recordProjectionShrinkLegitimacy(db, sessionId, { stagedCount = 0, deletedCount = 0, reason = '' } = {}) {
  const id = String(sessionId || '').trim();
  if (!db || !id || !_hasShrinkAuditTable(db)) return false;
  try {
    db.prepare(`INSERT INTO memda_projection_shrink_audit
        (ctm_session_id, staged_count, deleted_count, reason, recorded_at_ms)
      VALUES (?, ?, ?, ?, ?)
      ON CONFLICT(ctm_session_id) DO UPDATE SET
        staged_count=excluded.staged_count, deleted_count=excluded.deleted_count,
        reason=excluded.reason, recorded_at_ms=excluded.recorded_at_ms`)
      .run(id, Number(stagedCount) || 0, Number(deletedCount) || 0, String(reason || ''), Date.now());
    return true;
  } catch (error) {
    errorSink.report('projection-shrink-audit-record', error, { sessionId: id });
    return false;
  }
}

function _consumeShrinkLegitimacy(db, sessionId) {
  const id = String(sessionId || '').trim();
  if (!db || !id || !_hasShrinkAuditTable(db)) return false;
  try {
    const row = db.prepare('SELECT ctm_session_id FROM memda_projection_shrink_audit WHERE ctm_session_id = ?').get(id);
    if (!row) return false;
    db.prepare('DELETE FROM memda_projection_shrink_audit WHERE ctm_session_id = ?').run(id);
    return true;
  } catch (error) {
    errorSink.report('projection-shrink-audit-consume', error, { sessionId: id });
    return false;
  }
}

function markProjectionSuspect(db, sessionId, reason) {
  const id = String(sessionId || '').trim();
  if (!db || !id) return null;
  const prior = getProjectionManifest(db, id);
  if (!prior) return null;
  const manifest = withProjectionStatus({
    ...prior,
    error: String(reason || 'projection_marked_suspect'),
    priorRowCount: Number(prior.rowCount || 0),
  }, 'suspect');
  return persistProjectionManifest(db, id, manifest);
}

const MEMDA_HISTORY_PROJECTOR_VERSION = 8;
const DEFAULT_CHECKPOINT_INTERVAL = 100;
const errorSink = createErrorSink({ name: 'memda-history-projection' });
const STRUCTURAL_ERRORS = new Set([
  'dangling_display_parent',
  'projection_cycle',
  'duplicate_identity',
  'duplicate_durable_identity',
  'materialized_topology_invalid',
]);
const TRANSIENT_ERRORS = new Set([
  'materialized_order_mismatch',
  'append_row_count_mismatch',
  'append_generation_not_advanced',
  'delta_not_applied',
  'row_generation_missing',
  'row_count_mismatch',
  'materialized_prompt_count_mismatch',
]);

function textOf(message) {
  if (!message || typeof message !== 'object') return '';
  const value = message.text != null ? message.text : message.content;
  return value == null ? '' : String(value);
}

function timestampOf(message) {
  return String(message?.timestamp || message?.created_at || message?.createdAt || '');
}

function explicitIdentity(message) {
  const metadata = message?.metadata && typeof message.metadata === 'object' ? message.metadata : {};
  return String(
    message?.historyRowUuid
    || message?.message_uuid
    || message?.uuid
    || message?.messageId
    || metadata.uuid
    || metadata.messageUuid
    || metadata.message_uuid
    || metadata.sourceKey
    || metadata.source_key
    || metadata.providerEventId
    || metadata.provider_event_id
    || ''
  ).trim();
}

// Kept byte-identical to db.js _stableMessageUuid for uuid-less rows. The
// memdaSourceOrdinal tier gives append-only parser records a unique source identity;
// old rows without it retain the legacy content identity until lazy repair.
function projectionIdentity(message) {
  const durableUuid = String(message?.durableUuid || '').trim();
  if (durableUuid) return durableUuid;
  const durable = explicitIdentity(message);
  if (durable) return durable;
  const ordinal = message?.metadata?.memdaSourceOrdinal;
  if (Number.isInteger(Number(ordinal)) && Number(ordinal) >= 0) {
    return `memda-source:${Number(ordinal)}`;
  }
  const textHash = crypto.createHash('sha1').update(textOf(message)).digest('hex');
  return crypto.createHash('sha1').update([
    String(message?.role || ''),
    String(message?.timestamp || ''),
    textHash,
  ].join('\0')).digest('hex');
}

function displayParent(message) {
  if (!message || typeof message !== 'object') return { explicit: false, value: '' };
  if (Object.prototype.hasOwnProperty.call(message, 'displayParentUuid')) {
    return { explicit: true, value: String(message.displayParentUuid || '').trim() };
  }
  return {
    explicit: false,
    value: String(message.parentUuid || message.parent_uuid || '').trim(),
  };
}

function timeMs(message) {
  const raw = timestampOf(message);
  if (!raw) return 0;
  const value = Date.parse(raw);
  return Number.isFinite(value) ? value : 0;
}

function cycleCount(parentById) {
  const color = Object.create(null);
  let count = 0;
  for (const start of Object.keys(parentById)) {
    if (color[start] === 2) continue;
    const path = [];
    const at = Object.create(null);
    let cursor = start;
    while (cursor && Object.prototype.hasOwnProperty.call(parentById, cursor) && color[cursor] !== 2) {
      if (Object.prototype.hasOwnProperty.call(at, cursor)) {
        count += 1;
        break;
      }
      at[cursor] = path.length;
      path.push(cursor);
      color[cursor] = 1;
      cursor = parentById[cursor];
    }
    for (const id of path) color[id] = 2;
  }
  return count;
}

function manifestError(manifest) {
  if (manifest.duplicateIdentityCount > 0) return 'duplicate_identity';
  if (manifest.danglingParentCount > 0) return 'dangling_display_parent';
  if (manifest.cycleCount > 0) return 'projection_cycle';
  return '';
}

function projectionKind(message) {
  return classifyMemdaRowKind(message);
}

function advanceIdentityDigest(digest, identity) {
  return crypto.createHash('sha256').update(`${digest}\0${identity}`).digest('hex');
}

function statusForError(error) {
  const code = String(error || '');
  if (TRANSIENT_ERRORS.has(code)) return 'invalid_transient';
  if (STRUCTURAL_ERRORS.has(code)) return 'invalid_structural';
  return 'invalid_structural';
}

function firstDivergentIdentity(expectedRows, actualRows) {
  const expected = expectedRows.filter((row) => projectionKind(row) === 'conversation').map(projectionIdentity);
  const actual = actualRows.filter((row) => projectionKind(row) === 'conversation').map(projectionIdentity);
  const count = Math.max(expected.length, actual.length);
  for (let index = 0; index < count; index += 1) {
    if (expected[index] !== actual[index]) return actual[index] || expected[index] || '';
  }
  return '';
}

function buildProjectionManifest(messages, options = {}) {
  const rows = Array.isArray(messages) ? messages : [];
  const graphRows = rows.filter((message) => projectionKind(message) === 'conversation');
  const identitySet = new Set();
  const uuidSet = new Set();
  const parentById = Object.create(null);
  const checkpoints = [];
  const externalParentUuids = new Set(
    (Array.isArray(options.externalParentUuids) ? options.externalParentUuids : [])
      .map((value) => String(value || '')).filter(Boolean),
  );
  let duplicateIdentityCount = 0;
  let promptCount = 0;
  let rootCount = 0;
  let danglingParentCount = 0;
  let adoptedParentCount = 0;
  let headUuid = '';
  let headTime = -1;
  let headIndex = -1;

  let identityDigest = '';
  const checkpointInterval = Math.max(1, Number(options.checkpointInterval) || DEFAULT_CHECKPOINT_INTERVAL);
  // Identities of rows the store holds but does not display (runtime diagnostics,
  // activity sidecars). A display parent pointing at one of these is a KNOWN row,
  // not a missing one — see the graph walk below.
  const storedNonDisplayUuids = new Set();
  rows.forEach((message, sourceRowIndex) => {
    if (projectionKind(message) !== 'conversation') {
      const storedUuid = explicitIdentity(message);
      if (storedUuid) storedNonDisplayUuids.add(storedUuid);
    }
    if (projectionKind(message) === 'conversation') {
      const identity = projectionIdentity(message);
      identityDigest = advanceIdentityDigest(identityDigest, identity);
      if (identitySet.has(identity)) duplicateIdentityCount += 1;
      else identitySet.add(identity);
      const uuid = explicitIdentity(message);
      if (uuid) uuidSet.add(uuid);
      if (String(message?.role || '') === 'user') promptCount += 1;
      const ts = timeMs(message);
      if (uuid && (ts > headTime || (ts === headTime && sourceRowIndex > headIndex))) {
        headTime = ts;
        headIndex = sourceRowIndex;
        headUuid = uuid;
      }
    }
    if ((sourceRowIndex + 1) % checkpointInterval === 0) {
      checkpoints.push({
        rowIndex: sourceRowIndex,
        identityDigest,
        headUuid,
        builtAt: new Date().toISOString(),
      });
    }
  });

  graphRows.forEach((message, graphIndex) => {
    const uuid = explicitIdentity(message);
    if (!uuid) return;
    const parent = displayParent(message);
    if (!parent.value) {
      rootCount += 1;
      parentById[uuid] = '';
      return;
    }
    if (uuidSet.has(parent.value)) {
      parentById[uuid] = parent.value;
    } else if (externalParentUuids.has(parent.value)) {
      parentById[uuid] = '';
    } else if (storedNonDisplayUuids.has(parent.value)) {
      // A first prompt can point at a stored
      // runtime-diagnostic row; with no earlier display row to adopt it counted as
      // dangling and the whole session stayed invalid_structural (every forced
      // rebuild recomputed the same verdict). The parent exists in this store, so
      // attach to the nearest earlier display row, else this row is a root.
      let adopted = '';
      for (let priorIndex = graphIndex - 1; priorIndex >= 0; priorIndex -= 1) {
        adopted = explicitIdentity(graphRows[priorIndex]);
        if (adopted) break;
      }
      if (adopted) {
        adoptedParentCount += 1;
        parentById[uuid] = adopted;
      } else {
        rootCount += 1;
        parentById[uuid] = '';
      }
    } else if (parent.explicit) {
      let adopted = '';
      if (process.env.CTM_MEMDA_PARENT_ADOPTION !== '0') {
        for (let priorIndex = graphIndex - 1; priorIndex >= 0; priorIndex -= 1) {
          adopted = explicitIdentity(graphRows[priorIndex]);
          if (adopted) break;
        }
      }
      if (adopted) {
        adoptedParentCount += 1;
        parentById[uuid] = adopted;
      } else {
        danglingParentCount += 1;
        parentById[uuid] = '';
      }
    } else {
      // A missing raw parent is a legacy/tool-part edge. The parser repairs it
      // into displayParentUuid when it has enough source information; until then
      // it is not an explicit false claim about the display graph.
      parentById[uuid] = '';
      rootCount += 1;
    }
  });

  const cycles = cycleCount(parentById);
  const manifest = {
    projectorVersion: Number(options.projectorVersion || MEMDA_HISTORY_PROJECTOR_VERSION),
    valid: duplicateIdentityCount === 0 && danglingParentCount === 0 && cycles === 0,
    status: 'candidate',
    projectionEpoch: Math.max(1, Number(options.projectionEpoch || 1)),
    rowGeneration: 0,
    rowCount: rows.length,
    conversationRowCount: graphRows.length,
    promptCount,
    identityDigest,
    rootCount,
    danglingParentCount,
    adoptedParentCount,
    cycleCount: cycles,
    duplicateIdentityCount,
    headUuid,
    builtAt: new Date().toISOString(),
    error: '',
    diagnostics: adoptedParentCount > 0 ? { adoptedParentCount } : null,
    checkpoints,
  };
  manifest.error = manifestError(manifest);
  return manifest;
}

function storedProjectionMessages(db, sessionId, options = {}) {
  const startIndex = Math.max(0, Number(options.startIndex) || 0);
  const where = startIndex > 0
    ? 'WHERE ctm_session_id = ? AND message_index >= ?'
    : 'WHERE ctm_session_id = ?';
  const args = startIndex > 0 ? [String(sessionId), startIndex] : [String(sessionId)];
  let statement;
  try {
    statement = db.prepare(`SELECT message_index, role, text, timestamp, meta, message_uuid, kind
      FROM session_message_rows ${where} ORDER BY message_index ASC`);
  } catch {
    statement = db.prepare(`SELECT message_index, role, text, timestamp, meta, message_uuid
      FROM session_message_rows ${where} ORDER BY message_index ASC`);
  }
  return statement
    .all(...args).map((row) => {
      let rendered = {};
      try {
        const parsed = JSON.parse(String(row.meta || '{}'));
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) rendered = parsed;
      } catch (error) {
        errorSink.report('stored-message-meta', error, { sessionId });
      }
      const durableUuid = String(row.message_uuid || '').trim();
      const displayUuid = explicitIdentity(rendered) || durableUuid;
      const materialized = {
        ...rendered,
        role: String(row.role || rendered.role || ''),
        text: String(row.text || ''),
        content: String(row.text || ''),
        timestamp: String(row.timestamp || rendered.timestamp || ''),
        historyIndex: Number(row.message_index),
        durableUuid: durableUuid || undefined,
        uuid: displayUuid || undefined,
        parentUuid: rendered.displayParentUuid ?? rendered.parentUuid ?? rendered.parent_uuid,
      };
      materialized.kind = classifyMemdaRowKind({
        ...materialized,
        kind: row.kind,
        renderObject: materialized,
      });
      return materialized;
    });
}

function sessionProjectionState(db, sessionId) {
  const rowCount = Number(db.prepare(
    'SELECT COUNT(*) AS n FROM session_message_rows WHERE ctm_session_id = ?'
  ).get(String(sessionId))?.n || 0);
  const rowGeneration = Number(db.prepare(
    'SELECT generation FROM session_message_rows_generations WHERE ctm_session_id = ?'
  ).get(String(sessionId))?.generation || 0);
  return { rowCount, rowGeneration };
}

function existingPrefixValues(db, sessionId, column, values, beforeIndex) {
  const unique = [...new Set(values.map((value) => String(value || '').trim()).filter(Boolean))];
  const found = new Set();
  for (let start = 0; start < unique.length; start += 400) {
    const slice = unique.slice(start, start + 400);
    const placeholders = slice.map(() => '?').join(',');
    const rows = db.prepare(`SELECT ${column} AS value FROM session_message_rows
      WHERE ctm_session_id = ? AND message_index < ? AND ${column} IN (${placeholders})`
    ).all(String(sessionId), beforeIndex, ...slice);
    for (const row of rows) found.add(String(row.value || ''));
  }
  return found;
}

function externalParentsForTail(db, sessionId, rows, beforeIndex) {
  const tailIds = new Set(rows.map(explicitIdentity).filter(Boolean));
  const parents = rows.map((message) => displayParent(message).value)
    .filter((value) => value && !tailIds.has(value));
  return [...existingPrefixValues(db, sessionId, 'message_uuid', parents, beforeIndex)];
}

function priorConversationRowCount(db, sessionId, beforeIndex) {
  try {
    return Number(db.prepare(`SELECT COUNT(*) AS n FROM session_message_rows
      WHERE ctm_session_id = ? AND message_index < ? AND kind = 'conversation'`
    ).get(String(sessionId), beforeIndex)?.n || 0);
  } catch {
    return beforeIndex;
  }
}

function priorHeadState(db, sessionId, prior) {
  if (!prior.headUuid) return { uuid: '', time: -1, index: -1 };
  const row = db.prepare(`SELECT timestamp, message_index FROM session_message_rows
    WHERE ctm_session_id = ? AND message_uuid = ? LIMIT 1`
  ).get(String(sessionId), prior.headUuid);
  return {
    uuid: prior.headUuid,
    time: row ? timeMs({ timestamp: row.timestamp }) : -1,
    index: Number(row?.message_index ?? -1),
  };
}

function extendDigestCheckpointsAndHead(db, sessionId, prior, tailRows) {
  let identityDigest = String(prior.identityDigest || '');
  const checkpoints = (Array.isArray(prior.checkpoints) ? prior.checkpoints : [])
    .filter((checkpoint) => Number(checkpoint?.rowIndex) < Number(prior.rowCount || 0));
  const interval = DEFAULT_CHECKPOINT_INTERVAL;
  const head = priorHeadState(db, sessionId, prior);
  for (let offset = 0; offset < tailRows.length; offset += 1) {
    const message = tailRows[offset];
    const rowIndex = Number(prior.rowCount || 0) + offset;
    if (projectionKind(message) === 'conversation') {
      identityDigest = advanceIdentityDigest(identityDigest, projectionIdentity(message));
      const uuid = explicitIdentity(message);
      const at = timeMs(message);
      if (uuid && (at > head.time || (at === head.time && rowIndex > head.index))) {
        head.uuid = uuid;
        head.time = at;
        head.index = rowIndex;
      }
    }
    if ((rowIndex + 1) % interval === 0) {
      checkpoints.push({
        rowIndex,
        identityDigest,
        headUuid: head.uuid,
        builtAt: new Date().toISOString(),
      });
    }
  }
  return { identityDigest, checkpoints, headUuid: head.uuid };
}

function manifestBoundaryCheckpoint(manifest) {
  const rowCount = Math.max(0, Number(manifest?.rowCount || 0));
  if (!rowCount || !manifest?.identityDigest) return null;
  const recoveredToRowIndex = Number(manifest?.diagnostics?.recovery?.recoveredToRowIndex);
  if (Number.isInteger(recoveredToRowIndex) && recoveredToRowIndex >= 0) {
    const stored = (Array.isArray(manifest?.checkpoints) ? manifest.checkpoints : [])
      .find((checkpoint) => Number(checkpoint?.rowIndex) === recoveredToRowIndex);
    return stored || {
      rowIndex: recoveredToRowIndex,
      identityDigest: String(manifest.identityDigest),
      headUuid: String(manifest.headUuid || ''),
      builtAt: String(manifest.builtAt || new Date().toISOString()),
    };
  }
  return {
    rowIndex: rowCount - 1,
    identityDigest: String(manifest.identityDigest),
    headUuid: String(manifest.headUuid || ''),
    builtAt: String(manifest.builtAt || new Date().toISOString()),
  };
}

function checkpointsThroughBoundary(manifest) {
  const checkpoints = (Array.isArray(manifest?.checkpoints) ? manifest.checkpoints : [])
    .filter((checkpoint) => Number.isInteger(Number(checkpoint?.rowIndex)))
    .map((checkpoint) => ({ ...checkpoint, rowIndex: Number(checkpoint.rowIndex) }));
  const boundary = manifestBoundaryCheckpoint(manifest);
  if (boundary && !checkpoints.some((checkpoint) => checkpoint.rowIndex === boundary.rowIndex)) {
    checkpoints.push(boundary);
  }
  return checkpoints.sort((left, right) => left.rowIndex - right.rowIndex);
}

function recoverProjectionPrefix(messages, prior, options = {}) {
  const rows = Array.isArray(messages) ? messages : [];
  const candidates = checkpointsThroughBoundary(prior)
    .filter((checkpoint) => checkpoint.rowIndex >= 0 && checkpoint.rowIndex < rows.length)
    .sort((left, right) => right.rowIndex - left.rowIndex);
  for (const checkpoint of candidates) {
    const prefix = rows.slice(0, checkpoint.rowIndex + 1);
    const manifest = buildProjectionManifest(prefix, {
      projectionEpoch: options.projectionEpoch,
    });
    if (manifest.valid && manifest.identityDigest === String(checkpoint.identityDigest || '')) {
      return {
        checkpoint,
        manifest,
        checkpoints: candidates
          .filter((candidate) => candidate.rowIndex <= checkpoint.rowIndex)
          .sort((left, right) => left.rowIndex - right.rowIndex),
      };
    }
  }
  return null;
}

function extendProjectionManifest(db, sessionId, messages, commitResult = {}) {
  const prior = getProjectionManifest(db, sessionId);
  if (!prior?.valid) {
    return {
      ...(prior || {}),
      valid: false,
      status: prior?.status || 'invalid_structural',
      error: prior?.error || 'prior_manifest_invalid',
    };
  }
  const { rowCount, rowGeneration } = sessionProjectionState(db, sessionId);
  const committedRows = storedProjectionMessages(db, sessionId, { startIndex: prior.rowCount });
  const externalParentUuids = externalParentsForTail(
    db,
    sessionId,
    [...(Array.isArray(messages) ? messages : []), ...committedRows],
    prior.rowCount,
  );
  const invalid = (base, error, diagnostics = {}) => withProjectionStatus({
    ...base,
    error,
    rowCount,
    rowGeneration,
    projectionEpoch: prior.projectionEpoch,
    diagnostics: {
      expectedDigest: String(diagnostics.expectedDigest || ''),
      actualDigest: String(diagnostics.actualDigest || ''),
      priorRowCount: Number(prior.rowCount || 0),
      deltaRowCount: Array.isArray(messages) ? messages.length : 0,
      firstDivergentIdentity: String(diagnostics.firstDivergentIdentity || ''),
      detectedAt: new Date().toISOString(),
      lastValidCheckpoint: manifestBoundaryCheckpoint(prior),
    },
    checkpoints: checkpointsThroughBoundary(prior),
  }, statusForError(error));
  const recovery = prior.diagnostics?.recovery;
  if (recovery && typeof recovery === 'object') {
    const inserted = Math.max(0, Number(commitResult.rowsInserted || 0));
    const updated = Math.max(0, Number(commitResult.rowsUpdated || 0));
    if (
      rowCount < prior.rowCount
      || rowGeneration < prior.rowGeneration
      || (messages.length > 0 && (
        inserted !== messages.length
        || updated !== 0
        || rowCount !== prior.rowCount + messages.length
        || rowGeneration <= prior.rowGeneration
      ))
    ) {
      return invalid(prior, 'append_row_count_mismatch');
    }
    const recoveredToRowIndex = Math.max(-1, Number(recovery.recoveredToRowIndex) || 0);
    return withProjectionStatus({
      ...prior,
      rowCount,
      rowGeneration,
      diagnostics: {
        ...prior.diagnostics,
        recovery: {
          ...recovery,
          excludedTailCount: Math.max(0, rowCount - recoveredToRowIndex - 1),
          lastExtendedAt: new Date().toISOString(),
        },
      },
      checkpoints: checkpointsThroughBoundary(prior),
    }, 'valid');
  }
  const delta = buildProjectionManifest(messages, {
    projectionEpoch: prior.projectionEpoch,
    externalParentUuids,
  });
  if (!delta.valid) return invalid(delta, delta.error || 'materialized_topology_invalid');
  const inserted = Math.max(0, Number(commitResult.rowsInserted || 0));
  const updated = Math.max(0, Number(commitResult.rowsUpdated || 0));
  if (inserted + updated === 0 && messages.length > 0) {
    return invalid(delta, 'delta_not_applied');
  }
  if (inserted !== messages.length || updated !== 0 || rowCount !== prior.rowCount + messages.length) {
    return invalid(delta, 'append_row_count_mismatch');
  }
  if (rowGeneration <= prior.rowGeneration) {
    return invalid(delta, 'append_generation_not_advanced');
  }
  const committedTail = buildProjectionManifest(committedRows, {
    projectionEpoch: prior.projectionEpoch,
    externalParentUuids,
  });
  if (!committedTail.valid || committedTail.identityDigest !== delta.identityDigest) {
    return invalid(delta, 'materialized_order_mismatch', {
      expectedDigest: delta.identityDigest,
      actualDigest: committedTail.identityDigest,
      firstDivergentIdentity: firstDivergentIdentity(messages, committedRows),
    });
  }
  const tailIdentities = committedRows
    .filter((message) => projectionKind(message) === 'conversation')
    .map(projectionIdentity);
  if (existingPrefixValues(
    db,
    sessionId,
    'message_uuid',
    tailIdentities,
    prior.rowCount,
  ).size > 0) {
    return invalid(committedTail, 'duplicate_identity');
  }
  const rolled = extendDigestCheckpointsAndHead(db, sessionId, prior, committedRows);
  const extended = {
    ...prior,
    status: 'valid',
    valid: true,
    admitted: true,
    rowGeneration,
    rowCount,
    conversationRowCount: priorConversationRowCount(db, sessionId, prior.rowCount)
      + committedTail.conversationRowCount,
    promptCount: Number(prior.promptCount || 0) + committedTail.promptCount,
    identityDigest: rolled.identityDigest,
    rootCount: Number(prior.rootCount || 0) + committedTail.rootCount,
    danglingParentCount: 0,
    cycleCount: 0,
    duplicateIdentityCount: 0,
    headUuid: rolled.headUuid,
    checkpoints: rolled.checkpoints,
    projectionEpoch: prior.projectionEpoch,
    builtAt: new Date().toISOString(),
    error: '',
    diagnostics: null,
  };
  return extended;
}

function tableExists(db, name) {
  try {
    return !!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(name);
  } catch {
    return false;
  }
}

function projectionRepairSchemaError(missingTables) {
  const error = new Error(`Memda projection repair schema is unavailable: ${missingTables.join(', ')}`);
  error.code = 'PROJECTION_REPAIR_SCHEMA_UNAVAILABLE';
  error.missingTables = missingTables;
  return error;
}

function getProjectionManifest(db, sessionId) {
  if (!db || !sessionId || !tableExists(db, 'memda_history_projection_manifests')) return null;
  const row = db.prepare('SELECT * FROM memda_history_projection_manifests WHERE ctm_session_id = ?')
    .get(String(sessionId));
  if (!row) return null;
  let diagnostics = null;
  let checkpoints = [];
  try {
    diagnostics = row.diagnostics ? JSON.parse(row.diagnostics) : null;
  } catch (error) {
    errorSink.report('manifest-diagnostics', error, { sessionId });
  }
  try {
    checkpoints = row.checkpoints ? JSON.parse(row.checkpoints) : [];
  } catch (error) {
    errorSink.report('manifest-checkpoints', error, { sessionId });
  }
  const rawStatus = String(row.status || '');
  const status = rawStatus === 'invalid' ? statusForError(row.error) : rawStatus;
  const admittedStatus = status === 'valid';
  return {
    projectorVersion: Number(row.projector_version || 0),
    status,
    legacyStatus: admittedStatus ? 'valid' : 'invalid',
    valid: admittedStatus
      && Number(row.projector_version || 0) === MEMDA_HISTORY_PROJECTOR_VERSION,
    projectionEpoch: Number(row.projection_epoch || 0),
    rowGeneration: Number(row.row_generation || 0),
    rowCount: Number(row.row_count || 0),
    promptCount: Number(row.prompt_count || 0),
    identityDigest: String(row.identity_digest || ''),
    rootCount: Number(row.root_count || 0),
    danglingParentCount: Number(row.dangling_parent_count || 0),
    adoptedParentCount: Number(row.adopted_parent_count || diagnostics?.adoptedParentCount || 0),
    cycleCount: Number(row.cycle_count || 0),
    duplicateIdentityCount: Number(row.duplicate_identity_count || 0),
    headUuid: String(row.head_uuid || ''),
    builtAt: String(row.built_at || ''),
    error: String(row.error || ''),
    diagnostics,
    checkpoints: Array.isArray(checkpoints) ? checkpoints : [],
    sourceHwmBytes: Number(row.source_hwm_bytes || 0),
    sourceRef: String(row.source_ref || ''),
    priorRowCount: Number(row.prior_row_count || 0),
  };
}

function projectionManifestHealth(db, options = {}) {
  if (!db
    || !tableExists(db, 'session_message_rows')
    || !tableExists(db, 'session_message_rows_generations')
    || !tableExists(db, 'memda_history_projection_manifests')) {
    return { invalidManifests: [], oldestInvalidAgeSeconds: 0, alert: false };
  }
  const rows = db.prepare(`WITH memda_session_ids AS (
      SELECT ctm_session_id FROM memda_history_projection_manifests
      UNION
      SELECT ctm_session_id FROM session_message_rows WHERE source_id LIKE 'memda:%'
    ), memda_sessions AS (
      SELECT ids.ctm_session_id,
             (SELECT COUNT(*) FROM session_message_rows r
               WHERE r.ctm_session_id = ids.ctm_session_id) AS actual_row_count,
             COALESCE(g.generation, 0) AS actual_generation
        FROM memda_session_ids ids
        LEFT JOIN session_message_rows_generations g
          ON g.ctm_session_id = ids.ctm_session_id
    ), unhealthy AS (
      SELECT CASE
               WHEN p.ctm_session_id IS NULL THEN 'missing'
               WHEN p.status = 'invalid' OR p.status LIKE 'invalid_%' THEN p.status
               -- The 'suspect'
               -- status is a non-admissible verdict (see withProjectionStatus) that this
               -- health query previously never counted at all — it matched none of the
               -- WHEN clauses below, so a session stuck 'suspect' was invisible to both
               -- the 15-min service alert and /api/memda/history-repair/metrics.
               WHEN p.status = 'suspect' THEN 'suspect'
               WHEN p.status = 'building' THEN 'stale'
               WHEN p.projector_version != ? THEN 'stale'
               WHEN p.row_generation != w.actual_generation THEN 'stale'
               WHEN p.row_count != w.actual_row_count THEN 'stale'
               ELSE ''
             END AS status,
             CASE
               WHEN p.ctm_session_id IS NULL THEN 'projection_manifest_missing'
               WHEN p.status = 'invalid' OR p.status LIKE 'invalid_%'
                 THEN COALESCE(NULLIF(p.error, ''), 'projection_manifest_invalid')
               WHEN p.status = 'suspect'
                 THEN COALESCE(NULLIF(p.error, ''), 'projection_manifest_suspect')
               WHEN p.status = 'building' THEN 'projection_manifest_building'
               WHEN p.projector_version != ? THEN 'projector_version_mismatch'
               WHEN p.row_generation != w.actual_generation THEN 'row_generation_mismatch'
               WHEN p.row_count != w.actual_row_count THEN 'row_count_mismatch'
               ELSE ''
             END AS error,
             p.built_at
        FROM memda_sessions w
        LEFT JOIN memda_history_projection_manifests p
          ON p.ctm_session_id = w.ctm_session_id
    )
    SELECT status, error, COUNT(*) AS count, MIN(built_at) AS oldest_built_at
      FROM unhealthy
     WHERE status != ''
     GROUP BY status, error
     ORDER BY count DESC, status ASC, error ASC`).all(
    MEMDA_HISTORY_PROJECTOR_VERSION,
    MEMDA_HISTORY_PROJECTOR_VERSION,
  );
  const nowMs = Number.isFinite(Number(options.nowMs)) ? Number(options.nowMs) : Date.now();
  let oldestInvalidAgeSeconds = 0;
  const invalidManifests = rows.map((row) => {
    const builtAtMs = Date.parse(String(row.oldest_built_at || ''));
    if (Number.isFinite(builtAtMs)) {
      oldestInvalidAgeSeconds = Math.max(
        oldestInvalidAgeSeconds,
        Math.max(0, Math.floor((nowMs - builtAtMs) / 1000)),
      );
    }
    return {
      status: String(row.status || ''),
      error: String(row.error || ''),
      count: Math.max(0, Number(row.count) || 0),
    };
  });
  const suspectManifests = invalidManifests
    .filter((row) => row.status === 'suspect')
    .reduce((sum, row) => sum + row.count, 0);
  return {
    invalidManifests,
    oldestInvalidAgeSeconds,
    alert: oldestInvalidAgeSeconds > 15 * 60,
    // A separate count so /api/memda/history-repair/metrics can distinguish
    // "needs re-import" (suspect) from "needs a repair sweep pass" (invalid_*/stale).
    suspectManifests,
  };
}

function withProjectionStatus(manifest, status) {
  const admitted = status === 'valid';
  // 'suspect' is a new non-admissible status — a manifest that is internally
  // self-consistent but disagrees with an external source-progress or shrink signal. It
  // must never read as valid (it flows wherever invalid_transient flows for
  // rendering/repair purposes), so it is fenced here alongside the invalid_* family.
  const notAdmissible = String(status).startsWith('invalid') || status === 'suspect';
  return {
    ...manifest,
    status,
    valid: !notAdmissible && manifest.valid !== false,
    builtAt: new Date().toISOString(),
    admitted,
  };
}

function projectionEpochForBuild(db, sessionId, messages) {
  const prior = getProjectionManifest(db, sessionId);
  if (!prior) return 1;
  let existing = [];
  try {
    existing = db.prepare(`SELECT message_uuid FROM session_message_rows
      WHERE ctm_session_id = ? ORDER BY message_index ASC`).all(String(sessionId));
  } catch (error) {
    errorSink.report('projection-epoch', error, { sessionId });
  }
  const prefixUnchanged = prior.status === 'valid'
    && existing.length <= messages.length
    && existing.every((row, index) => String(row.message_uuid || '') === projectionIdentity(messages[index]));
  return Math.max(1, prior.projectionEpoch + (prefixUnchanged ? 0 : 1));
}

function beginProjectionBuild(db, sessionId, messages, options = {}) {
  if (!db || !sessionId || !tableExists(db, 'memda_history_projection_manifests')) {
    throw new Error('Memda projection manifest table is unavailable');
  }
  const projectionEpoch = projectionEpochForBuild(db, sessionId, Array.isArray(messages) ? messages : []);
  const manifest = buildProjectionManifest(messages, { ...options, projectionEpoch });
  return withProjectionStatus(manifest, manifest.valid ? 'building' : statusForError(manifest.error));
}

function completeProjectionBuild(db, sessionId, build) {
  if (!build || build.valid === false || String(build.status).startsWith('invalid')) {
    return build ? withProjectionStatus(build, statusForError(build.error)) : null;
  }
  const id = String(sessionId);
  // Read BEFORE this build's own persist (which happens later, in the caller) — this is
  // the manifest row this build is about to supersede, i.e. the true "prior".
  const priorManifest = getProjectionManifest(db, id);
  const priorRowCount = Number(priorManifest?.rowCount || 0);
  const storedMessages = storedProjectionMessages(db, sessionId);
  const materialized = buildProjectionManifest(storedMessages, {
    projectionEpoch: build.projectionEpoch,
  });
  const count = storedMessages.length;
  let generation = 0;
  try {
    generation = Number(db.prepare(
      'SELECT generation FROM session_message_rows_generations WHERE ctm_session_id = ?'
    ).get(String(sessionId))?.generation || 0);
  } catch (error) {
    errorSink.report('projection-generation', error, { sessionId });
  }
  const finalManifest = {
    ...build, rowGeneration: generation, rowCount: count, priorRowCount,
  };
  if (count !== Number(build.rowCount || 0) || generation <= 0) {
    finalManifest.error = count !== Number(build.rowCount || 0)
      ? 'row_count_mismatch'
      : 'row_generation_missing';
    return withProjectionStatus(finalManifest, statusForError(finalManifest.error));
  }
  if (!materialized.valid) {
    finalManifest.error = materialized.error || 'materialized_topology_invalid';
    return withProjectionStatus(finalManifest, statusForError(finalManifest.error));
  }
  if (materialized.promptCount !== Number(build.promptCount || 0)) {
    finalManifest.error = 'materialized_prompt_count_mismatch';
    return withProjectionStatus(finalManifest, statusForError(finalManifest.error));
  }
  if (materialized.identityDigest !== String(build.identityDigest || '')) {
    finalManifest.error = 'materialized_order_mismatch';
    return withProjectionStatus(finalManifest, statusForError(finalManifest.error));
  }
  // Every gate above is a self-comparison against session_message_rows.
  // Before admitting 'valid', consult the EXTERNAL source referent.
  if (_projectionSourceHwmEnabled()) {
    const sourceHwm = readProjectionSourceHwm(db, id);
    finalManifest.sourceHwmBytes = Number(sourceHwm?.bytes || 0);
    finalManifest.sourceRef = String(sourceHwm?.ref || '');
    // (a) source-progress gate: the source lane reports meaningfully more unconsumed
    // bytes than this row count could plausibly represent.
    if (sourceProgressSuspect(sourceHwm, count)) {
      finalManifest.error = 'source_progress_unconsumed';
      return withProjectionStatus(finalManifest, 'suspect');
    }
    // (b) shrink gate: row_count fell versus the manifest this build supersedes, with no
    // legitimacy marker covering it. Conservative fallback rule (no clean marker
    // available for every path): a shrink >50% of prior_row_count with an active source
    // behind it is suspect; smaller shrinks, or shrinks with no active source at all
    // (nothing left to have been lost against), are allowed through as 'valid'.
    if (count < priorRowCount) {
      const legitimized = _consumeShrinkLegitimacy(db, id);
      if (!legitimized) {
        const shrinkRatio = priorRowCount > 0 ? (priorRowCount - count) / priorRowCount : 0;
        if (shrinkRatio > 0.5 && hasActiveProjectionSource(sourceHwm)) {
          finalManifest.error = 'row_count_shrink';
          return withProjectionStatus(finalManifest, 'suspect');
        }
      }
    }
  }
  finalManifest.error = '';
  return withProjectionStatus(finalManifest, 'valid');
}

function rebuildProjectionManifest(db, sessionId, options = {}) {
  const id = String(sessionId || '').trim();
  if (!db || !id) return null;
  const prior = getProjectionManifest(db, id);
  const messages = storedProjectionMessages(db, id);
  if (!messages.length) return null;
  const build = beginProjectionBuild(db, id, messages);
  let manifest;
  if (build.valid) {
    manifest = completeProjectionBuild(db, id, build);
  } else {
    let rowGeneration = 0;
    try {
      rowGeneration = Number(db.prepare(
        'SELECT generation FROM session_message_rows_generations WHERE ctm_session_id = ?'
      ).get(id)?.generation || 0);
    } catch (error) {
      errorSink.report('projection-rebuild-generation', error, { sessionId: id });
    }
    const recovered = recoverProjectionPrefix(messages, prior, {
      projectionEpoch: build.projectionEpoch,
    });
    if (recovered) {
      manifest = withProjectionStatus({
        ...recovered.manifest,
        projectionEpoch: build.projectionEpoch,
        rowGeneration,
        rowCount: messages.length,
        checkpoints: recovered.checkpoints,
        error: '',
        diagnostics: {
          recovery: {
            recoveredToRowIndex: recovered.checkpoint.rowIndex,
            excludedTailCount: messages.length - recovered.checkpoint.rowIndex - 1,
            tailError: build.error || 'materialized_topology_invalid',
            detectedAt: new Date().toISOString(),
          },
        },
      }, 'valid');
    } else {
      // Only structural damage is fenced to an exact generation. Transient
      // publication races remain standing repair candidates at the same fence.
      manifest = {
        ...build,
        rowGeneration,
        rowCount: messages.length,
      };
    }
  }
  if (manifest?.valid !== true
      && prior
      && String(prior.status || '').startsWith('invalid')
      && prior.builtAt) {
    manifest = {
      ...manifest,
      builtAt: prior.builtAt,
      diagnostics: {
        ...(manifest.diagnostics || {}),
        detectedAt: String(prior.diagnostics?.detectedAt || prior.builtAt),
      },
    };
  }
  if (options.forceEvidence === true) {
    manifest = {
      ...manifest,
      diagnostics: {
        ...(manifest.diagnostics || {}),
        forcedRebuild: {
          rowGeneration: Number(manifest.rowGeneration || 0),
          at: new Date().toISOString(),
        },
      },
    };
  }
  const persisted = persistProjectionManifest(db, id, manifest);
  return {
    sessionId: id,
    valid: persisted?.valid === true,
    status: String(persisted?.status || ''),
    error: String(persisted?.error || ''),
    projectorVersion: Number(persisted?.projectorVersion || 0),
    projectionEpoch: Number(persisted?.projectionEpoch || 0),
    rowGeneration: Number(persisted?.rowGeneration || 0),
    rowCount: Number(persisted?.rowCount || 0),
    priorRowCount: Number(persisted?.priorRowCount || 0),
    adoptedParentCount: Number(persisted?.adoptedParentCount || persisted?.diagnostics?.adoptedParentCount || 0),
    diagnostics: persisted?.diagnostics || null,
    // A 'suspect' verdict means the row store did NOT catch up to its source —
    // repair here means re-import, not another local rebuild (a local rebuild can only ever
    // reproduce the same under-count). The sweep/server repair loop dispatches this against
    // the memda history migration runtime's raisePriority(sessionId, 0) seam.
    needsReimport: String(persisted?.status || '') === 'suspect',
  };
}

function repairProjectionManifestsBatch(db, options = {}) {
  const requiredTables = [
    'session_message_rows',
    'session_message_rows_generations',
    'memda_history_projection_manifests',
  ];
  const missingTables = !db
    ? requiredTables
    : requiredTables.filter((name) => !tableExists(db, name));
  if (missingTables.length) throw projectionRepairSchemaError(missingTables);
  const targetSessionId = String(options.sessionId || '').trim();
  const forceTarget = targetSessionId && options.force === true;
  const limit = Math.max(1, Math.min(10, Number(options.limit) || 1));
  let candidates;
  if (targetSessionId) {
    // The visible-session repair path must remain O(rows in this session), never GROUP BY the
    // global row store. The covering session index makes both EXISTS and COUNT targeted probes.
    candidates = db.prepare(`SELECT r.ctm_session_id
      FROM session_message_rows r
      LEFT JOIN session_message_rows_generations g ON g.ctm_session_id = r.ctm_session_id
      LEFT JOIN memda_history_projection_manifests p ON p.ctm_session_id = r.ctm_session_id
     WHERE r.ctm_session_id = ? AND r.source_id LIKE 'memda:%'
       AND (? = 1 OR (
         p.ctm_session_id IS NULL
         OR p.projector_version != ?
         OR p.status = 'invalid_transient'
         OR (p.status = 'invalid' AND p.error IN (
           'materialized_order_mismatch', 'append_row_count_mismatch',
           'append_generation_not_advanced', 'delta_not_applied',
           'row_generation_missing', 'row_count_mismatch',
           'materialized_prompt_count_mismatch'
         ))
         OR p.status NOT IN ('valid', 'invalid', 'invalid_structural', 'invalid_transient')
         OR p.row_generation != COALESCE(g.generation, 0)
         OR p.row_count != (SELECT COUNT(*) FROM session_message_rows counted
                              WHERE counted.ctm_session_id = r.ctm_session_id)
       ))
     GROUP BY r.ctm_session_id
     LIMIT 1`).all(targetSessionId, forceTarget ? 1 : 0, MEMDA_HISTORY_PROJECTOR_VERSION);
  } else {
    candidates = db.prepare(`SELECT r.ctm_session_id
      FROM session_message_rows r
      LEFT JOIN session_message_rows_generations g ON g.ctm_session_id = r.ctm_session_id
      LEFT JOIN memda_history_projection_manifests p ON p.ctm_session_id = r.ctm_session_id
     WHERE r.source_id LIKE 'memda:%'
       AND (
         p.ctm_session_id IS NULL
         OR p.projector_version != ?
         OR p.status = 'invalid_transient'
         OR (p.status = 'invalid' AND p.error IN (
           'materialized_order_mismatch', 'append_row_count_mismatch',
           'append_generation_not_advanced', 'delta_not_applied',
           'row_generation_missing', 'row_count_mismatch',
           'materialized_prompt_count_mismatch'
         ))
         OR p.status NOT IN ('valid', 'invalid', 'invalid_structural', 'invalid_transient')
         OR p.row_generation != COALESCE(g.generation, 0)
         OR p.row_count != (SELECT COUNT(*) FROM session_message_rows counted
                              WHERE counted.ctm_session_id = r.ctm_session_id)
       )
     GROUP BY r.ctm_session_id
     ORDER BY COALESCE(p.built_at, '') ASC, r.ctm_session_id ASC
     LIMIT ?`).all(MEMDA_HISTORY_PROJECTOR_VERSION, limit + 1);
  }
  const coreDb = options.coreDb;
  if (coreDb && tableExists(coreDb, 'ctm_sessions')) {
    const exists = coreDb.prepare('SELECT 1 FROM ctm_sessions WHERE id = ? LIMIT 1');
    candidates = candidates.filter((row) => !!exists.get(String(row.ctm_session_id || '')));
  }
  const selected = candidates.slice(0, limit);
  const results = selected.map((row) => rebuildProjectionManifest(db, row.ctm_session_id, {
    forceEvidence: options.forceEvidence === true,
  }));
  return {
    repaired: results.filter(Boolean).length,
    complete: targetSessionId ? true : candidates.length <= limit,
    results: results.filter(Boolean),
    health: projectionManifestHealth(db),
  };
}

module.exports = {
  MEMDA_HISTORY_PROJECTOR_VERSION,
  beginProjectionBuild,
  buildProjectionManifest,
  completeProjectionBuild,
  extendProjectionManifest,
  getProjectionManifest,
  persistProjectionManifest,
  projectionIdentity,
  projectionManifestHealth,
  storedProjectionMessages,
  rebuildProjectionManifest,
  repairProjectionManifestsBatch,
  markProjectionSuspect,
  recordProjectionShrinkLegitimacy,
  readProjectionSourceHwm,
};
