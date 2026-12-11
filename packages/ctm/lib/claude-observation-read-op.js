'use strict';

// Read-worker observations only. Candidate selection and fresh claims stay on main.
const path = require('node:path');
const transcriptSource = require('./transcript-source');
const decoder = require('./decode-project-entry');
const sessionUtils = require('../session-utils');
const displayMetadata = require('./session-display-metadata');
const lineage = require('./session-lineage');
const verification = require('./session-verify');
const compactStitch = require('./compact-stitch');
const claudeDesktopSessions = require('./claude-desktop-sessions');
const { compactBakPathFor } = require('./transcript-cursor');
const { createCancelCadence } = require('./cancel-cadence');
const { getReadPoolOp } = require('./read-pool-op-registry');
const { homeDir: homeDirectory } = require('@memda/shared/platform/fs-path.js');

function invalid() {
  throw Object.assign(new TypeError('Invalid Claude observation options'), { code: 'CTM_CLAUDE_OBSERVATION_INVALID' });
}

function nonemptyString(value) { return typeof value === 'string' && !!value.trim(); }

function boundedArray(value) {
  if (!Array.isArray(value)) invalid();
  if (value.length > getReadPoolOp('statTranscripts').maxRows) {
    throw Object.assign(new RangeError('Claude observation batch exceeds row limit'), { code: 'CTM_READ_POOL_PAGE_TOO_LARGE' });
  }
  return value;
}

function validateMode(payload, db) {
  if (!nonemptyString(payload.dbPath) || !db) invalid();
  if ((payload.homeDir !== undefined && typeof payload.homeDir !== 'string')
    || (payload.claudeConfigDir !== undefined && typeof payload.claudeConfigDir !== 'string')) invalid();
  if (payload.projectEntries !== undefined) {
    if (payload.watcher !== undefined || (payload.items !== undefined
      && (!Array.isArray(payload.items) || payload.items.length !== 0))) invalid();
    for (const item of boundedArray(payload.projectEntries)) {
      if (!item || typeof item !== 'object' || Array.isArray(item) || !nonemptyString(item.projectEntry)
        || (item.projectDir !== undefined && typeof item.projectDir !== 'string')) invalid();
    }
    return;
  }
  const watcher = payload.watcher;
  if (!watcher || typeof watcher !== 'object' || Array.isArray(watcher)
    || !['new', 'claimed'].includes(watcher.kind)) invalid();
  const candidates = boundedArray(watcher.candidates);
  if (watcher.kind === 'claimed' && candidates.length !== 0) invalid();
  for (const candidate of candidates) {
    if (!candidate || typeof candidate !== 'object' || Array.isArray(candidate)
      || !nonemptyString(candidate.ctmSessionId) || typeof candidate.cwd !== 'string'
      || typeof candidate.createdAt !== 'number' || !Number.isFinite(candidate.createdAt)) invalid();
  }
  if (!Array.isArray(payload.items) || payload.items.length !== 1) invalid();
  const item = payload.items[0];
  if (!item || typeof item !== 'object' || Array.isArray(item)
    || !['filePath', 'sessionId', 'projectEntry'].every(key => nonemptyString(item[key]))
    || (item.projectDir !== undefined && typeof item.projectDir !== 'string')) invalid();
}

function decodeProject(payload, item, db, projectDir) {
  return decoder.decodeProjectEntry(item.projectEntry, {
    projectDir, homeDir: payload.homeDir, claudeConfigDir: payload.claudeConfigDir, db,
  });
}

function metadata(view) {
  return { exists: view.exists, state: view.state, size: Number(view.size) || 0,
    mtimeMs: Number(view.mtimeMs) || 0, birthtimeMs: Number(view.birthtimeMs) || 0 };
}

function rethrowCancellation(error, assertLive) {
  assertLive();
  if (error?.name === 'AbortError' || ['ABORT_ERR', 'CTM_READ_POOL_REQUEST_CANCELLED',
    'CTM_READ_POOL_REQUEST_EXPIRED'].includes(error?.code)) throw error;
}

async function verifyCandidates(filePath, candidates, db, assertLive) {
  const verified = [];
  if (candidates.length <= 1) return verified;
  for (const candidate of candidates) {
    assertLive();
    const checked = await lineage.verifyLineageAsync(filePath, candidate, db, { db });
    assertLive();
    let ok = checked.ok;
    if (!ok && ['unverifiable_no_slug', 'no_canonical_slug'].includes(checked.reason)) {
      ok = verification.verifyCandidateForTab(filePath, candidate, { db }).ok;
      assertLive();
    }
    if (ok) verified.push(candidate.ctmSessionId);
  }
  return verified;
}

async function observeWatcher(payload, db, assertLive) {
  const item = payload.items[0];
  const { filePath } = item;
  try {
    assertLive();
    const liveView = await transcriptSource.statTranscript(filePath, { db });
    assertLive();
    if (!liveView.exists || liveView.state === 'error') throw new Error('Live source unavailable');
    const bakPath = compactBakPathFor(claudeDesktopSessions.sourcePathForStat(filePath));
    const bakView = await transcriptSource.statTranscript(bakPath, { db });
    assertLive();
    if (bakView.state === 'error') throw new Error('Backup source unavailable');
    const live = metadata(liveView);
    const bak = { path: bakPath, ...metadata(bakView) };
    const projectDir = item.projectDir === undefined ? path.dirname(filePath) : item.projectDir;
    const projectPath = decodeProject(payload, item, db, projectDir);
    assertLive();
    const watcher = payload.watcher;
    const verifiedCandidateIds = watcher.kind === 'new'
      ? await verifyCandidates(filePath, watcher.candidates, db, assertLive) : [];
    assertLive();
    let parsed = null;
    let predecessorAgentId = null;
    if (watcher.kind === 'new' && watcher.candidates.length === 0) {
      parsed = await displayMetadata.parseSessionDisplayMetadata(filePath, projectPath, item.projectEntry, { db, assertLive });
      assertLive();
      const firstUser = compactStitch.readFirstUserMessageFromFile(filePath, 16 * 1024, { db });
      assertLive();
      if (compactStitch.looksLikeCompactContinuation(firstUser)) {
        predecessorAgentId = compactStitch.findNewestBakAgentSessionId(projectDir, item.sessionId, { db });
        assertLive();
      }
    }
    return { results: [{ filePath, projectPath, parsed, observation: {
      available: true, live, bak, fileSize: live.size + bak.size, compactBakSize: bak.size,
      modifiedAt: new Date(Math.round(live.mtimeMs)).toISOString(), verifiedCandidateIds, predecessorAgentId,
    } }] };
  } catch (error) {
    rethrowCancellation(error, assertLive);
    return { results: [{ filePath, error: 'Claude observation unavailable', errorCode: 'CLAUDE_OBSERVATION_UNAVAILABLE' }] };
  }
}

async function parseMetadataBatch(payload, db, assertLive) {
  const items = Array.isArray(payload.items) ? payload.items : [];
  const results = [];
  const cancelCadence = createCancelCadence(assertLive);
  for (let index = 0; index < items.length; index += 1) {
    const it = items[index];
    cancelCadence.observe(Buffer.byteLength(`${it?.filePath || ''}\0${it?.projectPath || ''}\0${it?.projectEntry || ''}`, 'utf8'));
    try {
      const projectPath = it.projectPath || decoder.decodeProjectEntry(it.projectEntry, {
        projectDir: path.dirname(it.filePath), homeDir: payload.homeDir,
        ...(payload.metadataProfile === 'display' ? { db } : {}),
      });
      const parsed = payload.metadataProfile === 'display'
        ? await displayMetadata.parseSessionDisplayMetadata(it.filePath, projectPath, it.projectEntry, { db, assertLive })
        : sessionUtils.parseSessionFile(it.filePath, projectPath, it.projectEntry);
      results.push({ filePath: it.filePath, parsed });
    } catch (error) {
      if (payload.metadataProfile === 'display') rethrowCancellation(error, assertLive);
      results.push({ filePath: it.filePath, error: error?.message || 'parse failed' });
    }
  }
  return { results };
}

async function parseSessionMetaBatch(payload, db, assertLive = () => {}) {
  if (payload.metadataProfile !== undefined && payload.metadataProfile !== 'display') invalid();
  if (payload.metadataProfile === 'display' && (!nonemptyString(payload.dbPath) || !db)) invalid();
  if (payload.projectEntries === undefined && payload.watcher === undefined) return parseMetadataBatch(payload, db, assertLive);
  validateMode(payload, db);
  assertLive();
  if (payload.projectEntries !== undefined) {
    const projects = [];
    for (const item of payload.projectEntries) {
      assertLive();
      const projectDir = item.projectDir === undefined
        ? path.join(payload.homeDir || homeDirectory() || '', '.claude', 'projects', item.projectEntry) : item.projectDir;
      const projectPath = decodeProject(payload, item, db, projectDir);
      assertLive();
      projects.push({ projectEntry: item.projectEntry, projectPath });
    }
    return { results: [], projects };
  }
  return observeWatcher(payload, db, assertLive);
}

module.exports = { parseSessionMetaBatch };
