'use strict';

const { performance } = require('node:perf_hooks');
const { createErrorSink } = require('./error-sink');
let errorSink = createErrorSink({ name: 'row-cursor-registry' });
function setErrorSink(sink) {
  if (sink && typeof sink.report === 'function') errorSink = sink;
}

// Transport for the conversation-freshness oracle. The DB owner publishes
// cursor snapshots here and every read-side freshness decision consumes them; do
// not add a second derivation of row or transcript freshness outside this registry.

const REQUIRED_FIELDS = Object.freeze([
  'ctmSessionId',
  'rowCount',
  'semanticRowCount',
  'maxRowId',
  'maxMessageIndex',
  'maxByteEnd',
  'rowMaxTimestamp',
  'projectionEpoch',
  'sourceAuthority',
  'projectionState',
  'dense',
  'userPromptCount',
  'maxUserMessageIndex',
  'userPromptVersion',
  'jsonlSize',
  'jsonlMtimeMs',
  'cursorOffset',
  'backfillLagBytes',
  'parserVersion',
  'prefixGuard',
  'lastMessageUuid',
  'publicationKind',
  'publishedAt',
]);
const SNAPSHOT_CLOCK_FIELDS = Object.freeze(REQUIRED_FIELDS.filter((field) => field !== 'publishedAt'));
const DEFAULT_MAX_ENTRIES = 10000;

const entries = new Map();
const versions = new Map();
const oracleStates = new Map();
const fieldPublishedAt = new Map();
const fieldPublicationRevisions = new Map();
const oraclePublishedAt = new Map();
const oraclePublicationRevisions = new Map();
const sourcesByOwner = new Map();
const tombstones = new Map();
let publicationVersion = 0;
let lastPublicationRevision = 0;

function _nextPublicationRevision() {
  const wallMicros = Math.floor((performance.timeOrigin + performance.now()) * 1000);
  lastPublicationRevision = Math.max(lastPublicationRevision + 1, wallMicros);
  return lastPublicationRevision;
}

function _maxEntries() {
  return Math.max(1, Math.floor(_number(
    process.env.CTM_ROW_CURSOR_REGISTRY_MAX_ENTRIES,
    DEFAULT_MAX_ENTRIES,
  )));
}

function _enforceMaxEntries() {
  const maxEntries = _maxEntries();
  while (entries.size > maxEntries && sourcesByOwner.size > 0) {
    let oldestOwner = '';
    let oldestVersion = Infinity;
    for (const [ownerId, sourceIds] of sourcesByOwner) {
      let ownerVersion = 0;
      for (const sourceId of sourceIds) ownerVersion = Math.max(ownerVersion, versions.get(sourceId) || 0);
      if (ownerVersion < oldestVersion) {
        oldestOwner = ownerId;
        oldestVersion = ownerVersion;
      }
    }
    if (!oldestOwner) break;
    removeForCtmSession(oldestOwner);
  }
}

function _sourceId(value) {
  return String(value || '').trim();
}

function _number(value, fallback = 0) {
  const n = Number(value);
  return Number.isFinite(n) ? n : fallback;
}

function _normalize(sourceId, value = {}, previous = null) {
  const prior = previous || {};
  const publishedAt = Math.max(
    _number(value.publishedAt, Date.now()),
    _number(prior.publishedAt, 0),
  );
  const sourceAuthority = String(value.sourceAuthority ?? prior.sourceAuthority ?? '').trim();
  return Object.freeze({
    ctmSessionId: _sourceId(value.ctmSessionId ?? prior.ctmSessionId ?? sourceId),
    rowCount: Math.max(0, _number(value.rowCount, _number(prior.rowCount, 0))),
    semanticRowCount: Math.max(0, _number(
      value.semanticRowCount,
      _number(prior.semanticRowCount, _number(value.rowCount, 0)),
    )),
    maxRowId: Math.max(0, _number(value.maxRowId, _number(prior.maxRowId, 0))),
    maxMessageIndex: _number(value.maxMessageIndex, _number(prior.maxMessageIndex, -1)),
    maxByteEnd: Math.max(0, _number(value.maxByteEnd, _number(prior.maxByteEnd, 0))),
    rowMaxTimestamp: String(value.rowMaxTimestamp ?? prior.rowMaxTimestamp ?? ''),
    projectionEpoch: Math.max(0, _number(value.projectionEpoch, _number(prior.projectionEpoch, 0))),
    ...(sourceAuthority ? { sourceAuthority } : {}),
    projectionState: String(value.projectionState ?? prior.projectionState ?? 'ready'),
    dense: value.dense == null ? prior.dense === true : value.dense === true,
    userPromptCount: Math.max(0, _number(value.userPromptCount, _number(prior.userPromptCount, 0))),
    maxUserMessageIndex: _number(value.maxUserMessageIndex, _number(prior.maxUserMessageIndex, -1)),
    userPromptVersion: Math.max(0, _number(value.userPromptVersion, _number(prior.userPromptVersion, 0))),
    // -1 is the cold-seed sentinel for a source known to be missing on disk.
    jsonlSize: Math.max(-1, _number(value.jsonlSize, _number(prior.jsonlSize, 0))),
    jsonlMtimeMs: Math.max(0, _number(value.jsonlMtimeMs, _number(prior.jsonlMtimeMs, 0))),
    cursorOffset: Math.max(0, _number(value.cursorOffset, _number(prior.cursorOffset, 0))),
    backfillLagBytes: Math.max(0, _number(
      value.backfillLagBytes, _number(prior.backfillLagBytes, 0),
    )),
    parserVersion: Math.max(0, _number(value.parserVersion, _number(prior.parserVersion, 0))),
    prefixGuard: String(value.prefixGuard ?? prior.prefixGuard ?? ''),
    lastMessageUuid: String(value.lastMessageUuid ?? prior.lastMessageUuid ?? ''),
    publicationKind: String(value.publicationKind ?? prior.publicationKind ?? 'ingest'),
    publishedAt,
  });
}

function publish(sourceId, value = {}, options = {}) {
  const id = _sourceId(sourceId || value.sourceId);
  if (!id) return null;
  const previous = entries.get(id) || null;
  const incomingAt = Math.max(0, _number(value.publishedAt, Date.now()));
  const hasTransportRevision = Number.isFinite(Number(value.publicationRevision));
  const incomingRevision = hasTransportRevision
    ? Math.max(0, Number(value.publicationRevision))
    : _nextPublicationRevision();
  lastPublicationRevision = Math.max(lastPublicationRevision, incomingRevision);
  const ownerId = _sourceId(value.ctmSessionId || previous?.ctmSessionId || id);
  const tombstone = tombstones.get(id) || tombstones.get(ownerId);
  if (tombstone) {
    const olderThanDelete = incomingAt < tombstone.deletedAt
      || (incomingAt === tombstone.deletedAt && incomingRevision <= tombstone.deletedRevision);
    if (value.publicationKind === 'seed' || olderThanDelete) return null;
    tombstones.delete(id);
    if (id === ownerId) tombstones.delete(ownerId);
  }
  const clocks = fieldPublishedAt.get(id) || {};
  const revisions = fieldPublicationRevisions.get(id) || {};
  const merged = previous ? { ...previous } : {};
  let accepted = !previous;
  for (const field of REQUIRED_FIELDS) {
    if (field === 'publishedAt' || !Object.prototype.hasOwnProperty.call(value, field)) continue;
    const incomingFieldAt = Math.max(0, _number(value.fieldPublishedAt?.[field], incomingAt));
    const explicitFieldRevision = value.fieldPublicationRevisions?.[field];
    const incomingFieldRevision = Number.isFinite(Number(explicitFieldRevision))
      ? Math.max(0, Number(explicitFieldRevision))
      : incomingRevision;
    const priorFieldAt = _number(clocks[field], 0);
    const priorFieldRevision = _number(revisions[field], 0);
    if (incomingFieldAt < priorFieldAt
        || (priorFieldAt > 0 && incomingFieldAt === priorFieldAt && (
          (options.transported && !hasTransportRevision && !Number.isFinite(Number(explicitFieldRevision)))
          || incomingFieldRevision <= priorFieldRevision
        ))) continue;
    merged[field] = value[field];
    clocks[field] = incomingFieldAt;
    revisions[field] = incomingFieldRevision;
    accepted = true;
  }
  const priorOracleAt = _number(oraclePublishedAt.get(id), 0);
  const priorOracleRevision = _number(oraclePublicationRevisions.get(id), 0);
  const incomingOracleAt = Math.max(0, _number(value.oraclePublishedAt, incomingAt));
  const incomingOracleRevision = Math.max(0, _number(value.oraclePublicationRevision, incomingRevision));
  if (value.oracleState && typeof value.oracleState === 'object'
      && (priorOracleAt === 0
        || incomingOracleAt > priorOracleAt
        || (incomingOracleAt === priorOracleAt && incomingOracleRevision > priorOracleRevision))) {
    oracleStates.set(id, Object.freeze({ ...value.oracleState }));
    oraclePublishedAt.set(id, incomingOracleAt);
    oraclePublicationRevisions.set(id, incomingOracleRevision);
    accepted = true;
  }
  if (!accepted && previous) return previous;
  merged.publishedAt = Math.max(incomingAt, _number(previous?.publishedAt, 0));
  const normalized = _normalize(id, merged, previous);
  const priorOwner = _sourceId(previous?.ctmSessionId || id);
  const nextOwner = _sourceId(normalized.ctmSessionId || id);
  if (previous && priorOwner !== nextOwner) {
    const priorSet = sourcesByOwner.get(priorOwner);
    if (priorSet) {
      priorSet.delete(id);
      if (priorSet.size === 0) sourcesByOwner.delete(priorOwner);
    }
  }
  let ownerSet = sourcesByOwner.get(nextOwner);
  if (!ownerSet) { ownerSet = new Set(); sourcesByOwner.set(nextOwner, ownerSet); }
  ownerSet.add(id);
  fieldPublishedAt.set(id, clocks);
  fieldPublicationRevisions.set(id, revisions);
  publicationVersion += 1;
  entries.set(id, normalized);
  versions.set(id, publicationVersion);
  _enforceMaxEntries();
  return entries.get(id) || null;
}

function publishMany(values, options = {}) {
  const published = [];
  if (!values) return published;
  const iterable = values instanceof Map ? values.entries() : Object.entries(values);
  for (const [sourceId, value] of iterable) {
    const entry = publish(sourceId, value, options);
    if (entry) published.push({ sourceId: _sourceId(sourceId), ...entry });
  }
  return published;
}

function ingest(values) {
  if (Array.isArray(values)) {
    const keyed = new Map();
    for (const value of values) {
      const sourceId = _sourceId(value?.sourceId);
      if (sourceId) keyed.set(sourceId, value);
    }
    return publishMany(keyed, { transported: true });
  }
  return publishMany(values, { transported: true });
}

function get(sourceId) {
  return entries.get(_sourceId(sourceId)) || null;
}

function getOracleState(sourceId) {
  return oracleStates.get(_sourceId(sourceId)) || null;
}

function forCtmSession(ctmSessionId) {
  const id = _sourceId(ctmSessionId);
  if (!id) return [];
  const out = [];
  const sourceIds = new Set(sourcesByOwner.get(id) || []);
  if (entries.has(id)) sourceIds.add(id);
  for (const sourceId of sourceIds) {
    const entry = entries.get(sourceId);
    if (entry) out.push({ sourceId, ...entry });
  }
  return out;
}

function resolveSources(requestedId) {
  const id = _sourceId(requestedId);
  const direct = entries.get(id);
  if (!id || !direct) return null;
  const ownerId = _sourceId(direct.ctmSessionId || id);
  const related = forCtmSession(ownerId);
  const sources = related.map((entry, index) => ({
    id: entry.sourceId,
    reason: entry.sourceId === ownerId ? 'canonical_ctm' : (entry.sourceId === id ? 'requested_agent' : 'linked_agent'),
    isCanonical: entry.sourceId === ownerId,
    rowCount: Number(entry.rowCount || 0),
    semanticRowCount: Number(entry.semanticRowCount || 0),
    rowMaxTimestamp: String(entry.rowMaxTimestamp || ''),
    rank: 0,
    score: (entry.sourceId === ownerId ? 1_000_000_000_000 : 0)
      + (Number(entry.rowCount || 0) > 0 ? 1_000_000_000 : 0)
      + (Date.parse(entry.rowMaxTimestamp || '') || 0)
      + Math.min(Number(entry.rowCount || 0), 1_000_000)
      - index,
  })).sort((a, b) => b.score - a.score);
  sources.forEach((source, index) => { source.rank = index + 1; });
  return {
    requestedId: id,
    canonicalSessionId: ownerId,
    requestedIsAgent: id !== ownerId,
    agents: [],
    sources,
  };
}

function currentVersion() {
  return publicationVersion;
}

function versionFor(sourceId) {
  return versions.get(_sourceId(sourceId)) || 0;
}

function _transportEntry(sourceId, revisionFloor = 0) {
  const entry = entries.get(sourceId);
  if (!entry) return null;
  const clocks = fieldPublishedAt.get(sourceId) || {};
  const revisions = fieldPublicationRevisions.get(sourceId) || {};
  const fields = {};
  const selectedClocks = {};
  const selectedRevisions = {};
  for (const field of SNAPSHOT_CLOCK_FIELDS) {
    if (_number(revisions[field], 0) <= revisionFloor) continue;
    fields[field] = entry[field];
    selectedClocks[field] = clocks[field];
    selectedRevisions[field] = revisions[field];
  }
  const oracleState = oracleStates.get(sourceId);
  const oracleRevision = oraclePublicationRevisions.get(sourceId) || 0;
  const includeOracle = !!oracleState && oracleRevision > revisionFloor;
  if (Object.keys(fields).length === 0 && !includeOracle) return null;
  return {
    sourceId,
    ...fields,
    publishedAt: entry.publishedAt,
    fieldPublishedAt: selectedClocks,
    fieldPublicationRevisions: selectedRevisions,
    publicationRevision: Math.max(
      0,
      ...Object.values(selectedRevisions).map(Number),
      includeOracle ? oracleRevision : 0,
    ),
    ...(includeOracle ? {
      oracleState,
      oraclePublishedAt: oraclePublishedAt.get(sourceId) || entry.publishedAt,
      oraclePublicationRevision: oracleRevision,
    } : {}),
  };
}

function publishedAfter(version, options = {}) {
  const floor = Math.max(0, _number(version, 0));
  const revisionFloor = Math.max(0, _number(options.revisionFloor, 0));
  const requested = Array.isArray(options.sourceIds)
    ? new Set(options.sourceIds.map(_sourceId).filter(Boolean))
    : null;
  const out = [];
  for (const sourceId of entries.keys()) {
    if ((versions.get(sourceId) || 0) <= floor || (requested && !requested.has(sourceId))) continue;
    const item = _transportEntry(sourceId, revisionFloor);
    if (item) out.push(item);
  }
  return out;
}

function currentPublicationRevision() {
  return lastPublicationRevision;
}

function transport(sourceIds) {
  const out = [];
  const requested = new Set((sourceIds || []).map(_sourceId).filter(Boolean));
  const added = new Set();
  const add = (sourceId) => {
    if (!sourceId || added.has(sourceId)) return;
    const item = _transportEntry(sourceId, 0);
    if (!item) return;
    added.add(sourceId);
    out.push(item);
  };
  for (const sourceId of requested) {
    const ownerId = _sourceId(entries.get(sourceId)?.ctmSessionId);
    add(ownerId);
    add(sourceId);
  }
  return out;
}

function updateFileMetadata(sourceId, metadata = {}) {
  if (!get(sourceId)) return null;
  return publish(sourceId, {
    ...(metadata.ctmSessionId ? { ctmSessionId: metadata.ctmSessionId } : {}),
    ...(metadata.jsonlSize != null ? { jsonlSize: metadata.jsonlSize } : {}),
    ...(metadata.jsonlMtimeMs != null ? { jsonlMtimeMs: metadata.jsonlMtimeMs } : {}),
    ...(metadata.publishedAt != null ? { publishedAt: metadata.publishedAt } : {}),
  });
}

function remove(sourceId) {
  const id = _sourceId(sourceId);
  const entry = entries.get(id);
  if (!id || !entry) return false;
  const ownerId = _sourceId(entry.ctmSessionId || id);
  entries.delete(id);
  versions.delete(id);
  oracleStates.delete(id);
  fieldPublishedAt.delete(id);
  fieldPublicationRevisions.delete(id);
  oraclePublishedAt.delete(id);
  oraclePublicationRevisions.delete(id);
  const ownerSet = sourcesByOwner.get(ownerId);
  if (ownerSet) {
    ownerSet.delete(id);
    if (ownerSet.size === 0) sourcesByOwner.delete(ownerId);
  }
  publicationVersion += 1;
  return true;
}

function removeForCtmSession(ctmSessionId) {
  const id = _sourceId(ctmSessionId);
  if (!id) return [];
  const sourceIds = [...(sourcesByOwner.get(id) || [])];
  if (entries.has(id) && !sourceIds.includes(id)) sourceIds.push(id);
  for (const sourceId of sourceIds) remove(sourceId);
  return sourceIds;
}

function tombstoneForCtmSession(ctmSessionId, sourceIds = []) {
  const ownerId = _sourceId(ctmSessionId);
  if (!ownerId) return [];
  const ids = new Set([ownerId, ...(sourcesByOwner.get(ownerId) || [])]);
  for (const sourceId of sourceIds || []) {
    const id = _sourceId(sourceId);
    if (id) ids.add(id);
  }
  const deletedAt = Date.now();
  const deletedRevision = _nextPublicationRevision();
  for (const sourceId of ids) tombstones.set(sourceId, { ownerId, deletedAt, deletedRevision });
  removeForCtmSession(ownerId);
  for (const sourceId of ids) remove(sourceId);
  return [...ids];
}

function size() {
  return entries.size;
}

function clear() {
  entries.clear();
  versions.clear();
  oracleStates.clear();
  fieldPublishedAt.clear();
  fieldPublicationRevisions.clear();
  oraclePublishedAt.clear();
  oraclePublicationRevisions.clear();
  sourcesByOwner.clear();
  tombstones.clear();
  publicationVersion = 0;
  lastPublicationRevision = 0;
}

function _tableExists(db, tableName) {
  try {
    return !!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(tableName);
  } catch {
    return false;
  }
}

// SQLite fails a statement that binds more variables than its build's
// SQLITE_MAX_VARIABLE_NUMBER (999 old, 32766 modern); the boot seed binds one per known
// source, so an `IN (?, ...)` list alone can trip "too many SQL variables". Binding the
// list as one JSON array keeps every such statement to a single parameter.
function _jsonIds(ids) {
  return JSON.stringify(Array.isArray(ids) ? ids : []);
}

// MIXED-DOMAIN: ctm_sessions/agent_sessions are CORE while conversation v2 and
// transcript_files are FIREHOSE, so post-flip these reads no longer live in one file.
// Each collect is an independent statement (not a join), so they simply run on the handle
// that owns them: `coreDb` (getDomainDb('core') / the read-pool's core sibling) for the two
// core reads, `db` for the firehose ones. coreDb falls back to `db`, which is the same
// handle flag-off and pre-flip. Note the swallowed catch means a mis-routed read here would
// silently yield NO source ids rather than throwing — which is precisely why this had to be
// split rather than left to fail loud.
function _knownSourceIds(db, coreDb) {
  const ids = new Set();
  const core = coreDb || db;
  const collect = (handle, sql, column) => {
    try {
      for (const row of handle.prepare(sql).all()) {
        const id = _sourceId(row?.[column]);
        if (id) ids.add(id);
      }
    } catch (error) {
      errorSink.report('cursor:known-source-read', error);
    }
  };
  collect(core, 'SELECT id FROM ctm_sessions', 'id');
  collect(core, "SELECT agent_session_id FROM agent_sessions WHERE agent_session_id IS NOT NULL AND agent_session_id != ''", 'agent_session_id');
  collect(db, "SELECT DISTINCT session_id FROM conversation_item_placement_v2 WHERE session_id != ''", 'session_id');
  collect(db, "SELECT DISTINCT ctm_session_id FROM transcript_files WHERE ctm_session_id != ''", 'ctm_session_id');
  collect(db, "SELECT DISTINCT agent_session_id FROM transcript_files WHERE agent_session_id != ''", 'agent_session_id');
  return [...ids];
}


function _identity(db, requestedId) {
  let ownerId = requestedId;
  try {
    const agent = db.prepare('SELECT ctm_session_id FROM agent_sessions WHERE agent_session_id = ?').get(requestedId);
    if (agent?.ctm_session_id) ownerId = _sourceId(agent.ctm_session_id) || ownerId;
  } catch {}
  if (ownerId === requestedId) {
    try {
      const transcript = db.prepare(`
        SELECT ctm_session_id
          FROM transcript_files
         WHERE agent_session_id = ? AND ctm_session_id IS NOT NULL AND ctm_session_id != ''
         ORDER BY updated_at DESC
         LIMIT 1
      `).get(requestedId);
      if (transcript?.ctm_session_id) ownerId = _sourceId(transcript.ctm_session_id) || ownerId;
    } catch (error) {
      errorSink.report('cursor:owner-read', error);
    }
  }
  const ids = new Set([requestedId, ownerId]);
  try {
    for (const row of db.prepare('SELECT agent_session_id FROM agent_sessions WHERE ctm_session_id = ?').all(ownerId)) {
      const id = _sourceId(row?.agent_session_id);
      if (id) ids.add(id);
    }
  } catch {}
  return { ownerId, ids: [...ids] };
}

function _oracleState(db, ids, options = {}) {
  const empty = {
    pendingEvents: 0,
    cursorLagEvents: 0,
    rowBackfillLastError: '',
    maxTranscriptEventId: 0,
    rowBackfillCursorEventId: 0,
    seededBackfillCursors: 0,
  };
  if (!_tableExists(db, 'transcript_events') || !_tableExists(db, 'transcript_row_backfill_cursors')) return empty;
  if (!Array.isArray(ids) || ids.length === 0) return empty;
  const idsJson = _jsonIds(ids);
  try {
    const rows = db.prepare(`
      SELECT e.ctm_session_id AS ctmSessionId,
             MAX(e.id) AS maxEventId,
             COALESCE(c.max_event_id, 0) AS cursorEventId,
             COALESCE(c.last_error, '') AS lastError
        FROM transcript_events e
        LEFT JOIN transcript_row_backfill_cursors c ON c.ctm_session_id = e.ctm_session_id
       WHERE e.ctm_session_id IN (SELECT value FROM json_each(?)) OR e.agent_session_id IN (SELECT value FROM json_each(?))
       GROUP BY e.ctm_session_id
    `).all(idsJson, idsJson);
    const out = { ...empty };
    for (const row of rows) {
      const maxEventId = Math.max(0, _number(row?.maxEventId, 0));
      const cursorEventId = Math.max(0, _number(row?.cursorEventId, 0));
      const lastError = String(row?.lastError || '');
      out.maxTranscriptEventId = Math.max(out.maxTranscriptEventId, maxEventId);
      out.rowBackfillCursorEventId = Math.max(out.rowBackfillCursorEventId, cursorEventId);
      out.cursorLagEvents += Math.max(0, maxEventId - Math.min(maxEventId, cursorEventId));
      if (lastError && !out.rowBackfillLastError) out.rowBackfillLastError = lastError;
      if (lastError || maxEventId > cursorEventId) out.pendingEvents += 1;
    }
    return out;
  } catch {
    return empty;
  }
}

// Compute byte truth from enrolled transcript rows. A cutover source_path is the only
// authority that can exclude an enrolled path; status values and row counts do not establish
// supersession. The agent_sessions.file_size floor is applied only when that agent path is one
// of the counted rows, preserving the renamed-path phantom-lag fix.
function _computeCursorTruthFromRows({ files, agentRow, backfillLagByPath, authoritativePath }) {
  const rows = Array.isArray(files) ? files : [];
  const authority = String(authoritativePath || '').trim();
  const hasAuthority = !!authority && rows.some((row) => String(row?.jsonl_path || '').trim() === authority);
  const countedRows = hasAuthority ? rows.filter((row) => String(row?.jsonl_path || '').trim() === authority) : rows;
  const agentJsonlPath = String(agentRow?.jsonl_path || '').trim();
  const hasAgentPathRow = !!agentJsonlPath && countedRows.some((row) => String(row?.jsonl_path || '').trim() === agentJsonlPath);
  let jsonlSize = 0, cursorOffset = 0, jsonlMtimeMs = 0, backfillLagBytes = 0, parserVersion = 0;
  for (const row of countedRows) {
    jsonlSize += Math.max(0, _number(row.size, 0));
    cursorOffset += Math.max(0, _number(row.offset, 0));
    jsonlMtimeMs = Math.max(jsonlMtimeMs, Math.max(0, _number(row.mtime_ms, 0)));
    parserVersion = Math.max(parserVersion, _number(row.parser_version, 0));
    const rowPath = String(row.jsonl_path || '').trim();
    backfillLagBytes += (backfillLagByPath && backfillLagByPath.get(rowPath)) || 0;
  }
  if (hasAgentPathRow) jsonlSize = Math.max(jsonlSize, Math.max(0, _number(agentRow?.file_size, 0)));
  jsonlMtimeMs = Math.max(jsonlMtimeMs, Date.parse(agentRow?.modified_at || '') || 0);
  return { jsonlSize, cursorOffset, jsonlMtimeMs, backfillLagBytes, parserVersion, countedRows };
}
function _unavailableCursorTruth(sourceId, ownerId, reason) {
  return { available: false, ownerId: _sourceId(ownerId) || _sourceId(sourceId), reason: String(reason || 'cursor-truth-unavailable') };
}

// Single-source DB-querying wrapper around `_computeCursorTruthFromRows`, exported for
// transcript-store.js's real-ingest / zero-byte-catch-up reconcile path so seed and
// reconcile can never disagree about a source's byte truth. DB-truth only: this
// reads transcript_files.size, never the filesystem -- loadSnapshots may substitute a
// stat'd on-disk size instead when options.statFiles is set, so the "seed and
// reconcile can never disagree" claim holds only for the non-statFiles case.
function computeSourceCursorTruth(db, sourceId, options = {}) {
  const id = _sourceId(sourceId);
  const empty = { jsonlSize: 0, cursorOffset: 0, jsonlMtimeMs: 0, backfillLagBytes: 0, parserVersion: 0, maxByteEnd: 0, ownerId: _sourceId(options.ownerId) || id };
  if (!id) return empty;
  const coreDb = options.coreDb || db;
  let agentRow = null;
  if (_tableExists(coreDb, 'agent_sessions')) {
    try {
      agentRow = coreDb.prepare(`
        SELECT agent_session_id, ctm_session_id, file_size, modified_at, jsonl_path
          FROM agent_sessions WHERE agent_session_id = ?
      `).get(id) || null;
    } catch (error) {
      errorSink.report('cursor:compute-source-truth-agent-read', error);
      return _unavailableCursorTruth(id, options.ownerId, 'agent_sessions-read-failed');
    }
  }
  const ownerId = _sourceId(options.ownerId) || _sourceId(agentRow?.ctm_session_id) || id;
  let files = [];
  if (_tableExists(db, 'transcript_files')) {
    try {
      files = db.prepare(`
        SELECT jsonl_path, agent_session_id, ctm_session_id, size, mtime_ms, offset, parser_version, status
          FROM transcript_files WHERE agent_session_id = ?
      `).all(id);
    } catch (error) {
      errorSink.report('cursor:compute-source-truth-files-read', error);
      return _unavailableCursorTruth(id, ownerId, 'transcript_files-read-failed');
    }
  }
  let authoritativePath = '';
  if (_tableExists(db, 'conversation_session_cutover_v2')) {
    try {
      const byOwner = db.prepare(`SELECT source_path FROM conversation_session_cutover_v2 WHERE session_id = ?`);
      const cutover = byOwner.get(ownerId) || (ownerId !== id ? byOwner.get(id) : null);
      authoritativePath = String(cutover?.source_path || '').trim();
    } catch (error) {
      errorSink.report('cursor:compute-source-truth-cutover-read', error);
      return _unavailableCursorTruth(id, ownerId, 'conversation-cutover-read-failed');
    }
  }
  const backfillLagByPath = new Map();
  if (_tableExists(db, 'transcript_byte_backfill_ranges') && files.length > 0) {
    try {
      const paths = [...new Set(files.map((file) => String(file.jsonl_path || '').trim()).filter(Boolean))];
      if (paths.length > 0) {
        for (const row of db.prepare(`
          SELECT jsonl_path, MAX(0, end_offset - next_offset) AS lag_bytes
            FROM transcript_byte_backfill_ranges
           WHERE jsonl_path IN (SELECT value FROM json_each(?)) AND next_offset < end_offset AND status IN ('pending','error')
           GROUP BY jsonl_path
        `).all(_jsonIds(paths))) backfillLagByPath.set(String(row.jsonl_path || ''), Math.max(0, _number(row.lag_bytes, 0)));
      }
    } catch (error) {
      errorSink.report('cursor:compute-source-truth-backfill-read', error);
      return _unavailableCursorTruth(id, ownerId, 'transcript-backfill-read-failed');
    }
  }
  const truth = _computeCursorTruthFromRows({ files, agentRow, backfillLagByPath, authoritativePath });
  const maxByteEnd = truth.cursorOffset;
  return { jsonlSize: truth.jsonlSize, cursorOffset: truth.cursorOffset, jsonlMtimeMs: truth.jsonlMtimeMs,
    backfillLagBytes: truth.backfillLagBytes, parserVersion: truth.parserVersion, maxByteEnd, ownerId };
}

function loadSnapshots(db, options = {}) {
  const hasScopedSources = Array.isArray(options.sourceIds) && options.sourceIds.length > 0;
  const coreDb = options.coreDb || db;
  if (!hasScopedSources && options.allowFullScan !== true) {
    const error = new Error('Unscoped row cursor snapshots are boot-only');
    error.code = 'CTM_ROW_CURSOR_UNSCOPED_SCAN_FORBIDDEN';
    throw error;
  }
  const capturedAt = Math.max(1, _number(options.capturedAt, Date.now()));
  const capturedRevision = _nextPublicationRevision();
  const requested = hasScopedSources
    ? options.sourceIds
    : _knownSourceIds(db, options.coreDb);
  const sourceIds = [...new Set(requested.map(_sourceId).filter(Boolean))];
  const snapshots = new Map();
  if (sourceIds.length === 0) return snapshots;
  const agentRowsById = new Map();
  const addAgentRows = (rows) => {
    for (const row of rows || []) {
      const id = _sourceId(row?.agent_session_id);
      if (id) agentRowsById.set(id, row);
    }
  };
  if (_tableExists(coreDb, 'agent_sessions')) {
    try {
      const idsJson = _jsonIds(sourceIds);
      addAgentRows(coreDb.prepare(`
        SELECT agent_session_id, ctm_session_id, file_size, modified_at, jsonl_path
          FROM agent_sessions
         WHERE agent_session_id IN (SELECT value FROM json_each(?)) OR ctm_session_id IN (SELECT value FROM json_each(?))
      `).all(idsJson, idsJson));
    } catch (error) {
      errorSink.report('cursor:transcript-files-read', error);
    }
  }
  const ownerBySource = new Map();
  for (const sourceId of sourceIds) {
    ownerBySource.set(sourceId, _sourceId(agentRowsById.get(sourceId)?.ctm_session_id) || sourceId);
  }
  const ownerIds = [...new Set(ownerBySource.values())];
  if (_tableExists(coreDb, 'agent_sessions') && ownerIds.length > 0) {
    try {
      addAgentRows(coreDb.prepare(`
        SELECT agent_session_id, ctm_session_id, file_size, modified_at, jsonl_path
          FROM agent_sessions
         WHERE ctm_session_id IN (SELECT value FROM json_each(?))
      `).all(_jsonIds(ownerIds)));
    } catch (error) {
      errorSink.report('cursor:backfill-ranges-read', error);
    }
  }
  const groups = new Map();
  const ensureGroup = (ownerId) => {
    let group = groups.get(ownerId);
    if (!group) { group = { ownerId, ids: new Set([ownerId]) }; groups.set(ownerId, group); }
    return group;
  };
  for (const [sourceId, ownerId] of ownerBySource) ensureGroup(ownerId).ids.add(sourceId);
  for (const [agentId, row] of agentRowsById) {
    const ownerId = _sourceId(row?.ctm_session_id) || agentId;
    if (groups.has(ownerId)) ensureGroup(ownerId).ids.add(agentId);
  }
  const allOwnerIds = [...groups.keys()];
  const allScopedIds = [...new Set([...allOwnerIds, ...[...groups.values()].flatMap((group) => [...group.ids])])];
  const projectionByOwner = new Map();
  if (_tableExists(db, 'conversation_session_generation_v2') && allOwnerIds.length > 0) {
    try {
      for (const row of db.prepare(`
        SELECT session_id AS ctmSessionId,generation AS projectionEpoch
          FROM conversation_session_generation_v2
         WHERE session_id IN (SELECT value FROM json_each(?))
      `).all(_jsonIds(allOwnerIds))) {
        const ownerId = _sourceId(row?.ctmSessionId);
        if (ownerId) projectionByOwner.set(ownerId, {
          epoch: Math.max(0, _number(row?.projectionEpoch, 0)),
          state: 'ready',
        });
      }
    } catch (error) {
      errorSink.report('cursor:v2-generation-read', error);
    }
  } else if (_tableExists(db, 'conversation_projection_state') && allOwnerIds.length > 0) {
    try {
      for (const row of db.prepare(`
        SELECT ctm_session_id AS ctmSessionId,projection_epoch AS projectionEpoch,state
          FROM conversation_projection_state
         WHERE ctm_session_id IN (SELECT value FROM json_each(?))
      `).all(_jsonIds(allOwnerIds))) {
        const ownerId = _sourceId(row?.ctmSessionId);
        if (ownerId) projectionByOwner.set(ownerId, {
          epoch: Math.max(0, _number(row?.projectionEpoch, 0)),
          state: String(row?.state || 'ready'),
        });
      }
    } catch (error) {
      errorSink.report('cursor:legacy-projection-state-read', error);
    }
  }
  let files = [];
  if (_tableExists(db, 'transcript_files') && allOwnerIds.length > 0 && allScopedIds.length > 0) {
    try {
      files = db.prepare(`
        SELECT jsonl_path, agent_session_id, ctm_session_id, size, mtime_ms, offset, parser_version, status
          FROM transcript_files
         WHERE ctm_session_id IN (SELECT value FROM json_each(?))
        UNION
        SELECT jsonl_path, agent_session_id, ctm_session_id, size, mtime_ms, offset, parser_version, status
          FROM transcript_files
         WHERE agent_session_id IN (SELECT value FROM json_each(?))
      `).all(_jsonIds(allOwnerIds), _jsonIds(allScopedIds));
    } catch {}
  }
  const cutoverSourcePathById = new Map();
  if (_tableExists(db, 'conversation_session_cutover_v2') && allScopedIds.length > 0) {
    try {
      for (const row of db.prepare(`
        SELECT session_id, source_path FROM conversation_session_cutover_v2
         WHERE session_id IN (SELECT value FROM json_each(?))
      `).all(_jsonIds(allScopedIds))) {
        const sessionId = _sourceId(row?.session_id);
        const sourcePath = String(row?.source_path || '').trim();
        if (sessionId && sourcePath) cutoverSourcePathById.set(sessionId, sourcePath);
      }
    } catch (error) {
      errorSink.report('cursor:cutover-source-path-read', error);
    }
  }
  const backfillLagByPath = new Map();
  if (_tableExists(db, 'transcript_byte_backfill_ranges') && files.length > 0) {
    try {
      const paths = [...new Set(files.map((file) => String(file.jsonl_path || '').trim()).filter(Boolean))];
      if (paths.length > 0) {
        for (const row of db.prepare(`
          SELECT jsonl_path, MAX(0, end_offset - next_offset) AS lag_bytes
            FROM transcript_byte_backfill_ranges
           WHERE jsonl_path IN (SELECT value FROM json_each(?)) AND next_offset < end_offset AND status IN ('pending','error')
           GROUP BY jsonl_path
        `).all(_jsonIds(paths))) {
          backfillLagByPath.set(String(row.jsonl_path || ''), Math.max(0, _number(row.lag_bytes, 0)));
        }
      }
    } catch {}
  }
  // First-ingest rows can precede agent_sessions ownership. transcript_files is
  // authoritative for that bootstrap window; merge the provisional agent group
  // into its published CTM owner before any source snapshot can overwrite another.
  for (const file of files) {
    const agentId = _sourceId(file.agent_session_id);
    const ownerId = _sourceId(file.ctm_session_id);
    if (!agentId || !ownerId || agentId === ownerId) continue;
    const provisional = groups.get(agentId);
    if (!provisional) continue;
    const ownerGroup = ensureGroup(ownerId);
    for (const id of provisional.ids) ownerGroup.ids.add(id);
    ownerGroup.ids.add(agentId);
    groups.delete(agentId);
  }
  const snapshotScopedIds = [...new Set([
    ...allScopedIds,
    ...[...groups.values()].flatMap((group) => [...group.ids]),
    ...files.flatMap((file) => [_sourceId(file.ctm_session_id), _sourceId(file.agent_session_id)]),
  ].filter(Boolean))];
  const rowStatsById = new Map();
  if (_tableExists(db, 'conversation_text_items_v2')
      && _tableExists(db, 'conversation_item_placement_v2')
      && snapshotScopedIds.length > 0) {
    try {
      for (const row of db.prepare(`
        WITH visible AS (
          SELECT i.session_id,i.item_id,i.kind,i.created_at_ms,i.provenance, -- needed in the CTE projection
                 ROW_NUMBER() OVER (
                   PARTITION BY i.session_id ORDER BY p.position_key,p.stable_key
                 ) - 1 AS messageIndex
            FROM conversation_text_items_v2 i
            JOIN conversation_item_placement_v2 p
              ON p.session_id=i.session_id AND p.stable_key=i.stable_key
           WHERE i.session_id IN (SELECT value FROM json_each(?)) AND p.visible=1
        )
        SELECT session_id AS sourceId,
               COUNT(*) AS rowCount,
               COALESCE(MAX(item_id),0) AS maxRowId,
               COALESCE(MAX(created_at_ms),0) AS maxCreatedAtMs,
               COALESCE(SUM(CASE WHEN kind='user_prompt' AND provenance IN ('human','') THEN 1 ELSE 0 END),0) AS userPromptCount,
               COALESCE(MAX(CASE WHEN kind='user_prompt' AND provenance IN ('human','') THEN messageIndex ELSE -1 END),-1) AS maxUserMessageIndex,
               COALESCE(MAX(CASE WHEN kind='user_prompt' AND provenance IN ('human','') THEN item_id ELSE 0 END),0) AS userPromptVersion
          FROM visible
         GROUP BY session_id
      `).all(_jsonIds(snapshotScopedIds))) {
        const rowCount = _number(row?.rowCount,0);
        const maxCreatedAtMs = Math.max(0,_number(row?.maxCreatedAtMs,0));
        rowStatsById.set(_sourceId(row?.sourceId), {
          rowCount, semanticRowCount: rowCount, maxRowId: _number(row?.maxRowId,0),
          maxMessageIndex: rowCount - 1, maxByteEnd: 0,
          rowMaxTimestamp: maxCreatedAtMs > 0 ? new Date(maxCreatedAtMs).toISOString() : '',
          userPromptCount: _number(row?.userPromptCount,0),
          maxUserMessageIndex: _number(row?.maxUserMessageIndex,-1),
          userPromptVersion: _number(row?.userPromptVersion,0), dense: rowCount > 0,
        });
      }
    } catch (error) {
      errorSink.report('cursor:v2-stats-read',error);
    }
  }
  const emptyStats = {
    rowCount: 0, semanticRowCount: 0, maxRowId: 0, maxMessageIndex: -1, maxByteEnd: 0, rowMaxTimestamp: '', dense: false,
    userPromptCount: 0, maxUserMessageIndex: -1, userPromptVersion: 0,
  };
  for (const group of groups.values()) {
    const ids = [...group.ids];
    const statsFor = (sourceId) => rowStatsById.get(sourceId) || emptyStats;
    const oracleState = _oracleState(db, ids, options);
    const grouped = new Map();
    const rawFilesBySource = new Map();
    for (const file of files.filter((row) => _sourceId(row.ctm_session_id) === group.ownerId || group.ids.has(_sourceId(row.agent_session_id)))) {
      const sourceId = _sourceId(file.agent_session_id) || group.ownerId;
      group.ids.add(sourceId);
      const state = grouped.get(sourceId) || {
        ctmSessionId: _sourceId(file.ctm_session_id) || group.ownerId,
        jsonlSize: 0,
        jsonlMtimeMs: 0,
        cursorOffset: 0,
        backfillLagBytes: 0,
        parserVersion: 0,
        maxByteEnd: 0,
        missing: false,
      };
      let size = Math.max(0, _number(file.size, 0));
      let mtimeMs = Math.max(0, _number(file.mtime_ms, 0));
      if (options.statFiles) {
        try {
          if (typeof options.statFile !== 'function') throw new Error('statFile is required when statFiles is enabled');
          const stat = options.statFile(file.jsonl_path);
          size = Math.max(0, _number(stat?.size, 0));
          mtimeMs = Math.max(mtimeMs, _number(stat?.mtimeMs, 0));
        } catch {
          state.missing = true;
        }
      }
      const maxByteEnd = Math.max(0, _number(file.offset, 0));
      state.maxByteEnd = Math.max(state.maxByteEnd, maxByteEnd);
      grouped.set(sourceId, state);
      const rawFiles = rawFilesBySource.get(sourceId) || [];
      rawFiles.push({ ...file, size, mtime_ms: mtimeMs });
      rawFilesBySource.set(sourceId, rawFiles);
    }
    // seed truth shares `_computeCursorTruthFromRows` with transcript-store.js's
    // reconcile path (via the exported `computeSourceCursorTruth`) so the boot seed and a
    // real ingest can never disagree on a source's byte sums / conditional floor /
    // supersession filtering.
    for (const [sourceId, state] of grouped) {
      const truth = _computeCursorTruthFromRows({
        files: rawFilesBySource.get(sourceId) || [],
        agentRow: agentRowsById.get(sourceId) || null,
        backfillLagByPath,
        authoritativePath: cutoverSourcePathById.get(sourceId)
          || cutoverSourcePathById.get(group.ownerId) || '',
      });
      state.jsonlSize = truth.jsonlSize;
      state.jsonlMtimeMs = truth.jsonlMtimeMs;
      state.cursorOffset = truth.cursorOffset;
      state.backfillLagBytes = truth.backfillLagBytes;
      state.parserVersion = truth.parserVersion;
    }
    for (const [sourceId, fileState] of grouped) {
      const stats = statsFor(sourceId);
      snapshots.set(sourceId, {
        ...stats,
        ctmSessionId: fileState.ctmSessionId,
        projectionEpoch: projectionByOwner.get(group.ownerId)?.epoch || 0,
        projectionState: projectionByOwner.get(group.ownerId)?.state || 'ready',
        maxByteEnd: fileState.maxByteEnd,
        jsonlSize: fileState.missing ? -1 : fileState.jsonlSize,
        jsonlMtimeMs: fileState.jsonlMtimeMs,
        cursorOffset: fileState.cursorOffset,
        backfillLagBytes: fileState.backfillLagBytes,
        parserVersion: fileState.parserVersion,
        oracleState,
      });
    }
    for (const sourceId of group.ids) {
      if (snapshots.has(sourceId)) continue;
      snapshots.set(sourceId, {
        ...statsFor(sourceId),
        ctmSessionId: group.ownerId,
        projectionEpoch: projectionByOwner.get(group.ownerId)?.epoch || 0,
        projectionState: projectionByOwner.get(group.ownerId)?.state || 'ready',
        jsonlSize: 0,
        jsonlMtimeMs: 0,
        cursorOffset: 0,
        backfillLagBytes: 0,
        parserVersion: 0,
        oracleState,
      });
    }
  }
  const snapshotFieldClocks = Object.freeze(Object.fromEntries(
    SNAPSHOT_CLOCK_FIELDS.map((field) => [field, capturedAt]),
  ));
  for (const [sourceId, snapshot] of snapshots) {
    snapshots.set(sourceId, {
      ...snapshot,
      publishedAt: capturedAt,
      fieldPublishedAt: snapshotFieldClocks,
      fieldPublicationRevisions: Object.freeze(Object.fromEntries(
        SNAPSHOT_CLOCK_FIELDS.map((field) => [field, capturedRevision]),
      )),
      publicationRevision: capturedRevision,
      oraclePublishedAt: capturedAt,
      oraclePublicationRevision: capturedRevision,
      publicationKind: 'seed',
    });
  }
  return snapshots;
}

module.exports = {
  setErrorSink,
  REQUIRED_FIELDS,
  publish,
  publishMany,
  ingest,
  get,
  getOracleState,
  forCtmSession,
  resolveSources,
  currentVersion,
  currentPublicationRevision,
  versionFor,
  publishedAfter,
  transport,
  updateFileMetadata,
  remove,
  removeForCtmSession,
  tombstoneForCtmSession,
  size,
  loadSnapshots,
  computeSourceCursorTruth,
  clear,
};
