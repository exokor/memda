'use strict';
// (multi-machine): WHERE a session was created, in one place. `resumeOriginFor` is the pure
// relative-origin rule (moved here from server.js so the resume-blocked record and the transcripts
// route cannot drift apart); `resumeOriginFacts` adds the two facts the resume-blocked card needs to
// stop saying only "another CTM instance" — the host that wrote the session, and whether that host is
// a configured sync peer (i.e. whether a copy is even possible).
//
// Nothing here throws: every DB/identity read is best-effort, and a miss degrades to
// `{ origin:'unknown', originHostname:'', originIsPeer:false }` — an honest "CTM does not know",
// never a wrong host name on the card.

const fs = require('node:fs');
const path = require('node:path');

const { deriveTranscriptState, normalizeLocalHistory } = require('./resume-blocked-wire');

// Pure: where the session was created relative to this instance. `identity` is { instanceId, lineage:Set } (a bare string = instanceId).
// Origin equal to the current id or inside its lineage (clone-detected mints share one host) -> this_instance; else other_instance; missing -> unknown.
function resumeOriginFor(ctmRow, identity) {
  const origin = String(ctmRow?.origin_instance_id || ctmRow?.originInstanceId || '').trim();
  const idn = typeof identity === 'string' ? { instanceId: identity } : (identity || {});
  const current = String(idn.instanceId || '').trim();
  if (!origin || !current) return 'unknown';
  return (origin === current || (idn.lineage && typeof idn.lineage.has === 'function' && idn.lineage.has(origin))) ? 'this_instance' : 'other_instance';
}

function _originIdOf(ctmRow) {
  return String(ctmRow?.origin_instance_id || ctmRow?.originInstanceId || '').trim();
}

// `db` may be the db module or a domain handle; both ctm_sessions and agent_sessions are CORE, so one
// handle serves every read here (a caller with a live connection passes it, a test passes its own).
function _coreHandle(db) {
  const m = db || require('../db');
  return typeof m.dbFor === 'function' ? m.dbFor('ctm_sessions') : m;
}

// `syncPeers` is parseSyncPeers()' array of { instanceId, url, index }; only rows that carry an id can
// ever match an origin id, and a URL-only peer row simply never claims a session.
function _peerInstanceIds(syncPeers) {
  const list = Array.isArray(syncPeers) ? syncPeers : require('./hosted-sync-worker').parseSyncPeers(process.env);
  return new Set(list.map((peer) => String(peer?.instanceId || peer?.instance_id || '').trim()).filter(Boolean));
}

function resumeOriginFacts(db, ctmSessionId, options = {}) {
  const facts = { origin: 'unknown', originHostname: '', originInstanceId: '', originIsPeer: false };
  try {
    const id = String(ctmSessionId || '').trim();
    if (!id) return facts;
    const handle = _coreHandle(db);
    const identity = options.instanceIdentity === undefined
      ? require('./instance-identity-access').getInstanceIdentity({ required: false })
      : options.instanceIdentity;
    // The first agent_sessions row by created_at is the session's birth record: the host it was created
    // on. Later rows are forks/imports onto this machine and must not be named as the origin host.
    const birth = handle.prepare('SELECT * FROM agent_sessions WHERE ctm_session_id = ? ORDER BY created_at ASC, agent_session_id ASC LIMIT 1').get(id) || null;
    const originId = _originIdOf(handle.prepare('SELECT origin_instance_id FROM ctm_sessions WHERE id = ?').get(id));
    facts.origin = resumeOriginFor({ origin_instance_id: originId }, identity);
    facts.originHostname = String(birth?.hostname || '').trim();
    // The raw MINTED origin id travels too, because it — never the hostname
    // is the key a machine registration is pinned by. It is
    // what lets the resume-blocked card offer "open on <machine>" and what routes the resume itself.
    facts.originInstanceId = originId;
    facts.originIsPeer = !!originId && _peerInstanceIds(options.syncPeers).has(originId);
    // When the origin is a REGISTERED, REACHABLE machine, the card can act on it
    // instead of dead-ending at `on_other_machine`. Additive, and absent (not null) otherwise, so
    // every existing payload keeps its exact shape. `displayName` is the registry's user label; a
    // hostname is never used here.
    const openOnMachine = _openOnMachineFor(originId, facts.origin);
    if (openOnMachine) facts.openOnMachine = openOnMachine;
    return facts;
  } catch {
    return facts; // expected: pre-boot / a test harness with no database -> the card says what it knows, which is nothing
  }
}

// A machine that is not registered, is disabled, or is not reachable is NOT an actionable origin:
// the 60 s health walk means a reachable verdict is the only one worth offering an action on.
function _openOnMachineFor(originId, origin) {
  const id = String(originId || '').trim();
  if (!id || origin !== 'other_instance') return null;
  try {
    const registry = require('./machine-registry');
    const db = require('../db-owner-client');
    const { machines } = registry.listMachines({ db }) || {};
    return _openOnMachineIn(Array.isArray(machines) ? machines : [], id);
  } catch {
    return null; // expected: pre-boot / no machines table -> today's card copy, byte-for-byte
  }
}

function _openOnMachineIn(machines, originId) {
  const row = (Array.isArray(machines) ? machines : [])
    .find((machine) => machine && String(machine.instanceId || '') === originId);
  if (!row || row.enabled === false) return null;
  if (String(row.health || '') !== 'reachable') return null;
  return { instanceId: String(row.instanceId || ''), displayName: String(row.displayName || '') };
}

// The three sync-table facts the resume-blocked card needs to distinguish "the copy is
// here and gone", "the copy is on its way" and "everything is on the other machine". Every read is
// best-effort: a missing sync_transcript_replicas table or a pre-boot harness
// degrades to all-false, which can only under-claim a copy in flight, never over-claim one.
// Is a copy of THIS session still arriving? The part file is keyed by agent session id
// but its sidecar records the ctm session id — and the sidecar lands with the FIRST chunk, while the
// identity row (`agent_sessions`, which is the only other way to name this session's agent ids) is
// written only at COMPLETION. Reading the sidecars is therefore what makes the card say `copy_pending`
// during the transfer instead of `on_other_machine`. Missing dir / torn sidecar = not a fact.
const INBOX_PART_STATE_SUFFIX = '.part.json';

// `state` is lib/transcript-source.js's own vocabulary ('file' | 'missing' | 'nonfile' | ...); a path
// this runtime cannot resolve counts as missing, which is the under-claiming side of the fact.
function _transcriptState(p) {
  try {
    return String(require('./transcript-source').statTranscriptSync(p).state || 'missing');
  } catch {
    return 'missing'; // expected: unresolvable path -> the copy is not here
  }
}

function _inboxPartForCtmSession(inboxDir, ctmSessionId) {
  let names = [];
  try { names = fs.readdirSync(inboxDir); } catch { return false; }
  for (const name of names) {
    if (!name.endsWith(INBOX_PART_STATE_SUFFIX)) continue;
    try {
      const state = JSON.parse(fs.readFileSync(path.join(inboxDir, name), 'utf8'));
      if (String(state?.ctmSessionId || '') === ctmSessionId) return true;
    } catch { /* expected: a torn/incomplete sidecar is not evidence of a copy in flight */ }
  }
  return false;
}

function transcriptSyncFacts(ctmSessionId, options = {}) {
  const facts = { replicaRowForThisInstance: false, fileExists: false, inboxPartExists: false };
  try {
    const id = String(ctmSessionId || '').trim();
    if (!id) return facts;
    const identity = options.instanceIdentity === undefined
      ? require('./instance-identity-access').getInstanceIdentity({ required: false })
      : options.instanceIdentity;
    const thisInstanceId = String(identity?.instanceId || '').trim();
    const handle = _coreHandle(options.db);
    const dbModule = options.dbModule || require('../db');
    const dbPath = typeof dbModule.getDbPath === 'function' ? String(dbModule.getDbPath() || '') : '';
    const inboxDir = dbPath ? path.join(path.dirname(dbPath), 'sync-inbox') : '';
    if (inboxDir) facts.inboxPartExists = _inboxPartForCtmSession(inboxDir, id);
    const agentIds = handle.prepare('SELECT agent_session_id FROM agent_sessions WHERE ctm_session_id = ?')
      .all(id).map((row) => String(row.agent_session_id || '').trim()).filter(Boolean);
    if (!agentIds.length) return facts;
    const replica = handle.prepare(
      `SELECT agent_session_id, jsonl_path FROM sync_transcript_replicas
       WHERE instance_id = ? AND agent_session_id IN (${agentIds.map(() => '?').join(', ')}) LIMIT 1`,
    ).get(thisInstanceId, ...agentIds) || null;
    facts.replicaRowForThisInstance = !!replica;
    // A replica row names a provider transcript path, so ask lib/transcript-source.js whether it is
    // there (../../tools/transcript-open-lint.js): the same resolver the resume path itself uses, so the
    // card and the rung can never disagree about "the copy is here".
    facts.fileExists = !!replica && _transcriptState(String(replica.jsonl_path || '')) !== 'missing';
    if (inboxDir) {
      facts.inboxPartExists = facts.inboxPartExists
        || agentIds.some((agentId) => fs.existsSync(path.join(inboxDir, `${agentId}.part`)));
    }
    return facts;
  } catch {
    return facts; // expected: no sync schema yet -> all-false under-claims, never over-claims
  }
}

// The record fields every resume-blocked record carries. `info` wins where it already knows a
// fact (a preflight result is never re-queried), the database fills the rest.
function resumeOriginRecordFields(sessionId, info = {}) {
  const i = info || {};
  const facts = resumeOriginFacts(null, sessionId, {});
  // 'unknown' is the absence of a fact, not a fact: only a REAL origin from info wins over the database.
  const origin = (i.origin && i.origin !== 'unknown') ? i.origin : facts.origin;
  // The sync-table facts replace two hard-coded false placeholders. They ride on the record
  // too, so a caller re-deriving the state downstream (resumeBlockedWire) sees the same evidence.
  const sync = transcriptSyncFacts(sessionId, {});
  const syncFacts = {
    replicaRowForThisInstance: i.replicaRowForThisInstance === true || sync.replicaRowForThisInstance === true,
    fileExists: i.fileExists === true || sync.fileExists === true,
    inboxPartExists: i.inboxPartExists === true || sync.inboxPartExists === true,
  };
  return {
    origin,
    originHostname: String(i.originHostname || facts.originHostname || ''),
    originInstanceId: String(i.originInstanceId || facts.originInstanceId || ''),
    originIsPeer: i.originIsPeer === true || facts.originIsPeer === true,
    // The actionable-origin fact survives the record round-trip, so a caller that
    // re-derives the wire object from the record still offers "open on <machine>".
    ...(i.openOnMachine || facts.openOnMachine ? { openOnMachine: i.openOnMachine || facts.openOnMachine } : {}),
    ...syncFacts,
    transcriptState: i.transcriptState || deriveTranscriptState({
      origin, localHistory: normalizeLocalHistory(i), ...syncFacts,
    }),
  };
}

module.exports = { resumeOriginFor, resumeOriginFacts, resumeOriginRecordFields, transcriptSyncFacts };
