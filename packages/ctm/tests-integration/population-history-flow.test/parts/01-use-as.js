'use strict';
const S = require('../state');
const path = require('node:path');
const SELF = 'ctm-flow-primary';
const STANDBY = 'ctm-flow-standby';
const LEAF = 'ctm-flow-leaf';
const OFFLINE = 'ctm-flow-offline';
const POOL = 'pool-history-flow';
const crypto = require('node:crypto');



/* ------------------------------------------------------------------------------------------------
 * Fixtures
 * ---------------------------------------------------------------------------------------------- */

function useAsPrimary(poolId, { standby = STANDBY, historyMode = 'existing', enabled = true } = {}) {
  const role = S.db.hubRoleStoreMutate('read', {}).role;
  S.db.hubRoleStoreMutate('commit', {
    requestId: `flow-role-${(role ? role.revision : 0) + 1}`,
    actorPrincipalId: 'owner',
    preflightId: 'flow-preflight',
    expectedRevision: role ? role.revision : 0,
    enabled,
    historyMode,
    coordinatorIds: [],
  });
  const current = S.db.hubRoleStoreMutate('populationRead', {}).population;
  const assignment = { poolId, authorityId: 'owner-pinned-flow', revision: 1, coordinatorIds: [SELF, standby] };
  S.db.hubRoleStoreMutate('populationSet', { assignment, expectedRevision: current ? current.revision : 0 });
  return { assignment, digest: S.assignmentDigest(assignment) };
}

/**
 * How many journal rows this pool really holds. The pool's tables only exist once an OWNER write has
 * created them, so a read is guarded by `sqlite_master`: a refused request must NEVER be turned into a
 * production DDL just to make a counter work — "no table" is genuinely "nothing was written".
 */
function journalCounts(poolId) {
  const d = S.db.getDomainDb('core');
  const exists = (name) => !!d.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?").get(name);
  if (!exists('population_history_entries') || !exists('population_history_fanout')) return { entries: 0, fanout: 0 };
  return {
    entries: d.prepare('SELECT COUNT(*) AS n FROM population_history_entries WHERE pool_id = ?').get(poolId).n,
    fanout: d.prepare('SELECT COUNT(*) AS n FROM population_history_fanout WHERE pool_id = ?').get(poolId).n,
  };
}

/** Clear ONLY this pool's journal rows (the owner-store test's own pattern), so a crossing is real. */
function clearPoolJournal(poolId) {
  const d = S.db.getDomainDb('core');
  const exists = (name) => !!d.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?").get(name);
  if (!exists('population_history_entries')) return;
  d.prepare('DELETE FROM population_history_fanout WHERE pool_id = ?').run(poolId);
  d.prepare('DELETE FROM population_history_entries WHERE pool_id = ?').run(poolId);
  d.prepare('DELETE FROM population_history_sources WHERE pool_id = ?').run(poolId);
  d.prepare('DELETE FROM population_history_replicas WHERE pool_id = ?').run(poolId);
}

function machineRow(instanceId, hub) {
  return { instanceId, enabled: true, url: `http://${instanceId}.test`, ...(hub ? { hub } : {}) };
}

/**
 * The ACTUAL runtime surface: `acknowledgedTargets` is a list of instance-id STRINGS, and `self` is
 * the box's OWN id — the driver derives its role from `self === roots[0]`, so a leaf fixture MUST
 * report the same id it passes as `selfInstanceId` or every guard reads a moved context.
 */
function runtimeSeam({ self = SELF, admitted = [], acknowledged = [], roots = [SELF, STANDBY], digest, configured = true } = {}) {
  return {
    snapshot: () => ({
      configured,
      self,
      roots: [...roots],
      assignmentDigest: digest,
      acknowledgedTargets: [...acknowledged],
      admittedPeerIds: [...admitted],
    }),
    isAdmittedPeer: (id) => admitted.includes(id),
    bulkReplicaPeerIds: () => (admitted.includes(STANDBY) ? [STANDBY] : []),
  };
}

function configSeam(assignment) {
  return {
    currentPopulationConfiguration: () => ({ configured: true, assignment, poolId: assignment.poolId }),
    activePoolId: () => assignment.poolId,
  };
}

/**
 * The ACTUAL receiver front — `createDataReceiver(...)` exactly as it is built, NOT a wrapper. The pin
 * the API reads comes from the receiver's OWN private WeakMap through its real `contextFor`, so no test
 * can mask a broken integration with a copy of the pin it invented for itself.
 */
function receiverFront({ assignment, runtime, role = null }) {
  return S.createDataReceiver({
    configuration: () => ({ configured: true, assignment }),
    poolId: () => assignment.poolId,
    selfInstanceId: () => SELF,
    role: () => role,
    responsibilities: () => null,
    runtime: () => runtime,
    db: S.db,
  });
}

function fakeReq(body, { peerId = LEAF, scope = 'own-origin', digest, bearer = 'secret-1', brand = 'memda' } = {}) {
  const handlers = new Map();
  const req = {
    headers: {
      authorization: `Bearer ${bearer}`,
      [S.HEADER_SCOPE.toLowerCase()]: scope,
      [S.HEADER_ASSIGNMENT.toLowerCase()]: digest,
      [S.STORAGE_BRAND_HEADER.toLowerCase()]: brand,
    },
    ctmAuth: { authenticated: true, source: 'peer-control', scopes: ['peer-control'], peerInstanceId: peerId },
    complete: true,
    on(event, fn) {
      if (!handlers.has(event)) handlers.set(event, []);
      handlers.get(event).push(fn);
      return req;
    },
  };
  setImmediate(() => {
    const payload = body === undefined ? '' : JSON.stringify(body);
    for (const fn of handlers.get('data') || []) fn(Buffer.from(payload));
    for (const fn of handlers.get('end') || []) fn();
  });
  return req;
}

function fakeRes() {
  return {
    status: null,
    payload: null,
    headersSent: false,
    writableEnded: false,
    headers: {},
    setHeader(key, value) { this.headers[key] = value; },
    writeHead(status, headers) { this.status = status; this.headersSent = true; Object.assign(this.headers, headers || {}); },
    end(text) { this.writableEnded = true; this.payload = text ? JSON.parse(text) : null; },
  };
}

function configureApi({ front, pool }) {
  S.api._resetForTests();
  S.api.configure({
    db: S.db,
    populationReceiver: front,
    selfInstanceId: () => SELF,
    pool: pool || { isCurrent: (bearer) => bearer === 'secret-1', isMember: (id) => id === LEAF },
    machineRegistry: { listMachines: () => [machineRow(LEAF)] },
  });
}

async function hitApi({ body, peerId, scope, digest, front, pool }) {
  configureApi({ front, pool });
  const res = fakeRes();
  await S.api.handlePopulationHistory(fakeReq(body, { peerId, scope, digest }), res);
  return res;
}

/**
 * One scripted peer behind the REAL transport. Its owner surface is ASYNC (like db.js's DB owner proxy),
 * it READS each posted body to answer with that page's own sequence, and it offers NO raw-file seam:
 * Removed the `nextFileSeed` /
 * `finishFileSeed` pair and the strict seeder behind them, so a test can assert the driver never asks
 * for one (the `captureOwn` tripwire stays, and stays empty).
 */
function scriptedPeer({
  pages = 1, uploadThrough = null, role = 'leaf', admitted = [], runBulk = null, entryBytes = 0,
  entriesPerPage = S.flow.PAGE_LIMIT, totalEntries = null,
} = {}) {
  const calls = [];
  const captured = [];
  const digest = 'a'.repeat(64);
  const assignment = { poolId: POOL, authorityId: 'owner-pinned-flow', revision: 1, coordinatorIds: [SELF, STANDBY] };
  // The journal is FINITE and read by the seq the driver asks for: a page is the entries ABOVE
  // `afterSeq`, capped at `entriesPerPage`. Without the filter a partial page would replay itself and
  // the tick would look like it made progress it never made.
  const perPage = Number.isSafeInteger(entriesPerPage) && entriesPerPage > 0 ? entriesPerPage : S.flow.PAGE_LIMIT;
  const total = Number.isSafeInteger(totalEntries) && totalEntries >= 0 ? totalEntries : perPage * pages;
  const pageFor = (afterSeq) => {
    const start = Math.max(0, Number(afterSeq) || 0);
    const out = [];
    for (let seq = start + 1; seq <= total && out.length < perPage; seq += 1) {
      out.push({
        sourceInstanceId: LEAF,
        sourceSeq: seq,
        entry: {
          entityType: 'folder', entityId: `leaf-folder-${seq}`, operationId: `leaf-op-${seq}`,
          op: 'upsert', sourceInstanceId: LEAF, currentOwnerInstanceId: LEAF,
          payload: entryBytes ? { blob: 'x'.repeat(entryBytes) } : { seq },
        },
      });
    }
    return out;
  };
  const pageMore = (afterSeq, count) => Math.max(0, Number(afterSeq) || 0) + count < total;
  const deps = {
    db: S.db,
    configuration: configSeam(assignment),
    runtime: role === 'primary'
      ? runtimeSeam({ admitted, roots: [SELF, STANDBY], digest })
      : runtimeSeam({ self: LEAF, acknowledged: [SELF], roots: [SELF, STANDBY], digest }),
    machineRegistry: {
      listMachines: () => [
        machineRow(SELF, { configured: true, enabled: true, state: 'ready', historyMode: role === 'primary' ? 'existing' : 'on-demand' }),
        machineRow(STANDBY, { configured: true, enabled: true, state: 'ready', historyMode: 'on-demand' }),
        machineRow(OFFLINE, { configured: true, enabled: true, state: 'ready', historyMode: 'offline' }),
      ],
    },
    selfInstanceId: role === 'primary' ? SELF : LEAF,
    hubRole: { enabled: true, state: 'ready', historyMode: role === 'primary' ? 'existing' : 'on-demand' },
    owner: async (op, args) => {
      if (op === 'status') {
        return { ok: true, ownThrough: total, seedDone: role === 'primary', pendingFiles: 0, replicaThrough: 0, sourceThrough: 0, selfInstanceId: SELF };
      }
      if (op === 'seed') return { ok: true, done: pages === 0, phase: 'folders', pendingFiles: 0, seedDone: false };
      if (op === 'captureOwn') {
        // The ONLY caller of this op was the strict file seeder, which is gone. The branch stays
        // as a TRIPWIRE — anything that journals through the owner capture is visible to a test — and
        // `captured` must stay empty for every test.
        const entry = args && args.entry;
        captured.push(entry ? { ...entry, payload: entry.payload ? { ...entry.payload } : null } : null);
        return { ok: true, captured: true, duplicate: false, sourceSeq: 1 };
      }
      if (op === 'ownPage') {
        const after = Number(args.afterSeq) || 0;
        const entries = pageFor(after);
        return { ok: true, entries, more: pageMore(after, entries.length), seedDone: false };
      }
      if (op === 'fanoutPage') {
        const index = Math.floor((Number(args.afterSeq) || 0) / S.flow.PAGE_LIMIT);
        const entries = index >= pages ? [] : Array.from({ length: S.flow.PAGE_LIMIT }, (_v, offset) => ({
          fanoutSeq: index * S.flow.PAGE_LIMIT + offset + 1,
          sourceInstanceId: SELF,
          sourceSeq: index * S.flow.PAGE_LIMIT + offset + 1,
          entry: { entityType: 'folder', entityId: `fanout-${index}-${offset}`, operationId: `fanout-op-${index}-${offset}`, op: 'upsert', payload: { offset } },
        }));
        return { ok: true, entries, more: index + 1 < pages, seedDone: role === 'primary' };
      }
      return { ok: true };
    },
  };
  const fetchImpl = async (url, options) => {
    calls.push(url);
    const reply = (json) => ({
      status: 200,
      headers: { get: (name) => (name.toLowerCase() === S.STORAGE_BRAND_HEADER.toLowerCase() ? 'memda' : null) },
      text: async () => JSON.stringify(json),
    });
    const target = role === 'primary' ? (url.includes(OFFLINE) ? OFFLINE : STANDBY) : SELF;
    if (url.endsWith(S.transportModule.MANIFEST_PATH)) return reply({ ok: true, instanceId: target });
    const body = JSON.parse(String(options.body || '{}'));
    if (body.op === 'cursor') return reply({ ok: true, throughSeq: 0 });
    if (body.op === 'upload') {
      const last = body.entries.length ? body.entries[body.entries.length - 1].sourceSeq : 0;
      return reply({ ok: true, throughSeq: uploadThrough ? uploadThrough(last) : last });
    }
    const lastFanout = body.entries.length ? body.entries[body.entries.length - 1].fanoutSeq : 0;
    return reply({ ok: true, throughSeq: lastFanout });
  };
  deps.fetchImpl = fetchImpl;
  if (runBulk) {
    deps.transport = S.transportModule.createHistoryTransport({
      fetchImpl, selfInstanceId: deps.selfInstanceId, assignmentDigest: digest, storageBrand: 'memda', runBulk,
    });
  }
  return {
    deps,
    captured,
    posts: () => calls.filter((u) => u.endsWith(S.transportModule.HISTORY_PATH)).length,
    controlPosts: () => Math.min(1, calls.filter((u) => u.endsWith(S.transportModule.HISTORY_PATH)).length),
    dataPosts: () => Math.max(0, calls.filter((u) => u.endsWith(S.transportModule.HISTORY_PATH)).length - 1),
  };
}

/* ------------------------------------------------------------------------------------------------
 * 11. Through the REAL DRIVER: a primary whose fanout log started MID-JOURNAL — this box captured
 * its own rows BEFORE it was promoted, so the fresh log's first row names source seq K+1 — feeds a
 * FRESH standby on the FIRST tick, and the receiver's cursor advances past 0. The owner is the REAL
 * store, the transport is the REAL one, and the receiver is the REAL `applyReplica`; the store test owns
 * the store-level detail, this owns the driver loop (the defect stalled it: the receiver refused the page
 * `history_sequence_gap` and the driver re-sent the identical page on every tick).
 * ---------------------------------------------------------------------------------------------- */

/** Pin the owner's assignment with an EXPLICIT coordinator order: `[0]` is the primary, `[1]` the standby. */
function pinAssignmentMid(poolId, coordinatorIds, { revision = 1 } = {}) {
  const role = S.db.hubRoleStoreMutate('read', {}).role;
  S.db.hubRoleStoreMutate('commit', {
    requestId: `flow-mid-role-${(role ? role.revision : 0) + 1}`,
    actorPrincipalId: 'owner',
    preflightId: 'flow-mid-preflight',
    expectedRevision: role ? role.revision : 0,
    enabled: true,
    historyMode: 'existing',
    coordinatorIds: [],
  });
  const current = S.db.hubRoleStoreMutate('populationRead', {}).population;
  const assignment = { poolId, authorityId: 'owner-pinned-flow', revision, coordinatorIds };
  S.db.hubRoleStoreMutate('populationSet', { assignment, expectedRevision: current ? current.revision : 0 });
  return assignment;
}

function ownFolderEntry(seq) {
  return {
    operationId: `flow-mid-op-${seq}`, entityType: 'folder', entityId: `flow-mid-folder-${seq}`, op: 'upsert',
    payload: { folder: { id: seq } }, sourceInstanceId: SELF, currentOwnerInstanceId: SELF,
  };
}

/** The standby's cursor row for this primary — the value the receiver's own `cursor` op reports. */
function replicaCursor(poolId) {
  const d = S.db.getDomainDb('core');
  const exists = !!d.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'population_history_replicas'").get();
  if (!exists) return 0;
  const row = d.prepare('SELECT last_seq FROM population_history_replicas WHERE pool_id = ? AND primary_instance_id = ?').get(poolId, SELF);
  return row ? Number(row.last_seq) : 0;
}

/** One transcript-side session (ctm_sessions + agent_sessions + transcript_files) over `jsonlPath`. */
function parkTranscriptSession(sessionId, agentSessionId, jsonlPath, bytes) {
  S.db.dbFor('ctm_sessions').prepare(`
    INSERT OR REPLACE INTO ctm_sessions (id, provider, cwd, origin_instance_id, current_owner_instance_id, updated_at)
    VALUES (?, 'claude', ?, ?, ?, datetime('now'))
  `).run(sessionId, S.tmpDir, SELF, SELF);
  S.db.dbFor('agent_sessions').prepare(`
    INSERT OR REPLACE INTO agent_sessions (agent_session_id, ctm_session_id, provider, provider_resume_id, jsonl_path)
    VALUES (?, ?, 'claude', ?, ?)
  `).run(agentSessionId, sessionId, agentSessionId, jsonlPath);
  S.db.dbFor('transcript_files').prepare(`
    INSERT OR REPLACE INTO transcript_files (jsonl_path, agent_session_id, ctm_session_id, provider, size, updated_at)
    VALUES (?, ?, ?, 'claude', ?, datetime('now'))
  `).run(jsonlPath, agentSessionId, sessionId, bytes);
  // A live startup task, so the REAL stopped transition below has a row to move (that is the state a
  // session is in when it is exited or parked for real).
  S.db.addStartupTask(sessionId, 'flow fixture', 'bash', ['-lc', 'sleep 1'], S.tmpDir);
  S.db.updateStartupTaskAgentSession(sessionId, agentSessionId, S.tmpDir, ['claude', '--resume']);
}

/** Every `transcript_file` entry this pool's journal holds, oldest source seq first. */
function journalTranscriptEntries(poolId) {
  const d = S.db.getDomainDb('core');
  if (!d.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'population_history_entries'").get()) return [];
  return d.prepare(`
    SELECT source_seq, operation_id, entry_json FROM population_history_entries
    WHERE pool_id = ? AND entity_type = 'transcript_file' ORDER BY source_seq
  `).all(poolId).map((row) => ({ sourceSeq: row.source_seq, operationId: row.operation_id, entry: JSON.parse(row.entry_json) }));
}

/** The legacy outbox rows this agent session produced (a configured box must write none). */
function outboxTranscriptRows(agentSessionId) {
  return S.db.listSyncOutbox({ afterSeq: 0, includeDelivered: true })
    .filter((entry) => entry.entityType === 'transcript_file' && entry.entityId === agentSessionId);
}

/** How many `sync_transcript_replicas` rows this agent session has on THIS box (must stay 0). */
function replicaRowCount(agentSessionId) {
  const d = S.db.dbFor('sync_transcript_replicas');
  const row = d.prepare('SELECT COUNT(*) AS n FROM sync_transcript_replicas WHERE agent_session_id = ?').get(agentSessionId);
  return Number((row && row.n) || 0);
}

/**
 * The REAL STOPPED transition — exactly what `POST /api/sessions/:id/park` and the exited-session sweep
 * reach in `db.js`. That work removed the transcript
 * producer that used to run here, so this helper asserts nothing itself: its whole job is to drive the
 * production transition while a test looks at the journal, the outbox and the replica table.
 */
function stopSession(sessionId) {
  S.db.markStartupTaskExited(sessionId);
  S.db.markStartupTaskParked(sessionId, { reason: 'flow-stop' });
  return Promise.resolve();
}

/** A deterministic, non-repeating byte body (so two sizes never share a digest by accident). */
function transcriptBody(bytes) {
  const body = Buffer.alloc(bytes);
  for (let i = 0; i < bytes; i += 1) body[i] = (i * 31 + 7) % 251;
  return body;
}

function entriesFor(entries, agentSessionId) {
  return entries.filter((row) => row.entry.entityId === agentSessionId);
}

/* ------------------------------------------------------------------------------------------------
 * 12. The manifest/chunk
 * helpers that used to live here (`chunkDigest`, the `transcript_manifest_v1` capability injection and
 * the `deps.poolSupports` seam) are GONE with the copy they served. `journalRowsOfType` stays: it is
 * how a test proves the journal holds NO transcript entity of any kind.
 * ---------------------------------------------------------------------------------------------- */

/** Every journal row of ONE entity type this pool holds, oldest source seq first, with its raw JSON. */
function journalRowsOfType(poolId, entityType) {
  const d = S.db.getDomainDb('core');
  if (!d.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'population_history_entries'").get()) return [];
  return d.prepare(`
    SELECT source_seq, operation_id, entry_json FROM population_history_entries
    WHERE pool_id = ? AND entity_type = ? ORDER BY source_seq
  `).all(poolId, entityType).map((row) => ({
    sourceSeq: row.source_seq, operationId: row.operation_id, entryJson: row.entry_json, entry: JSON.parse(row.entry_json),
  }));
}

exports.useAsPrimary = useAsPrimary;
exports.journalCounts = journalCounts;
exports.clearPoolJournal = clearPoolJournal;
exports.machineRow = machineRow;
exports.runtimeSeam = runtimeSeam;
exports.configSeam = configSeam;
exports.receiverFront = receiverFront;
exports.fakeReq = fakeReq;
exports.fakeRes = fakeRes;
exports.configureApi = configureApi;
exports.hitApi = hitApi;
exports.scriptedPeer = scriptedPeer;
exports.pinAssignmentMid = pinAssignmentMid;
exports.ownFolderEntry = ownFolderEntry;
exports.replicaCursor = replicaCursor;
exports.parkTranscriptSession = parkTranscriptSession;
exports.journalTranscriptEntries = journalTranscriptEntries;
exports.outboxTranscriptRows = outboxTranscriptRows;
exports.replicaRowCount = replicaRowCount;
exports.stopSession = stopSession;
exports.transcriptBody = transcriptBody;
exports.entriesFor = entriesFor;
exports.journalRowsOfType = journalRowsOfType;
