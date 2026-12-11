'use strict';
// One builder + one fan-out for the `resume-blocked` wire message, so every server site that tells
// an attached tab "this resume cannot continue" sends the same full payload (code, detail, agent
// type, local-history facts and the resume ladder's rung/coverage), never a stripped copy.

// The crash verdict a defer
// carries comes from the ONE predicate, never a local spelling (this site used Number.isFinite on a
// raw value, so a stringly code read as clean).
const { isAbnormalExit } = require('./exit-verdict');

const MISSING_CODES = new Set(['missing_claude_transcript', 'missing_codex_rollout']);

// `known` is true only when the store was actually counted (ladder ran, table present, no error); an unknown
// count must never read as an empty store.
function normalizeStoreTurns(st) {
  return { human: Number(st?.human) || 0, total: Number(st?.total) || 0, known: st?.known === true };
}

// The one place the "did CTM ever read this transcript here?" default is spelled: a missing-transcript
// code with no explicit fact is UNKNOWN, never an empty local store.
function normalizeLocalHistory(info) {
  const i = info || {};
  return i.localHistory || (MISSING_CODES.has(i.code) ? 'unknown' : '');
}

// The single word that decides the resume-blocked card's copy. "deleted here"
// and "lives on machine X" are different truths and must never be conflated.
//   facts = { origin:'this_instance'|'other_instance'|'unknown', localHistory:''|'removed'|'never_seen'|'unknown',
//             replicaRowForThisInstance:boolean, fileExists:boolean, inboxPartExists:boolean }
function deriveTranscriptState(facts) {
  const f = facts || {};
  const origin = String(f.origin || '').trim();
  const localHistory = String(f.localHistory || '').trim();
  // Precedence (first match wins): a copy that was here and is gone beats one still arriving, which beats
  // "everything is over there".
  if (origin === 'this_instance' && localHistory === 'removed') return 'deleted_here';
  if (origin === 'other_instance' && f.replicaRowForThisInstance === true && f.fileExists !== true) return 'deleted_after_copy';
  if (origin === 'other_instance' && f.inboxPartExists === true) return 'copy_pending';
  if (origin === 'other_instance') return 'on_other_machine';
  if (origin === 'this_instance' && localHistory === 'never_seen') return 'never_seen';
  return 'unknown';
}

// The sync-table facts (replicaRowForThisInstance / fileExists / inboxPartExists) now travel on the
// info payload (lib/resume-origin-facts.js fills them). An info that carries none of them still derives
// with all three false, which can only under-claim ("on another machine"), never over-claim a copy. The
// precedence in deriveTranscriptState is untouched.
function deriveTranscriptStateFromInfo(info) {
  const i = info || {};
  return i.transcriptState || deriveTranscriptState({
    origin: i.origin || 'unknown', localHistory: normalizeLocalHistory(i),
    replicaRowForThisInstance: i.replicaRowForThisInstance === true,
    fileExists: i.fileExists === true,
    inboxPartExists: i.inboxPartExists === true,
  });
}

// The ladder fields every resume-blocked message for a missing transcript carries.
// Moved this out of server.js unchanged (same body, same precedence); server.js imports it.
function resumeBlockedRungWire(info) {
  return {
    resumeRung: info?.resumeRung || '', coverage: info?.coverage || null, offerStoreFirst: info?.offerStoreFirst === true, restoreError: info?.restoreError || '',
    deterministic: info?.deterministic === true, origin: info?.origin || 'unknown',
    storeTurns: normalizeStoreTurns(info?.storeTurns), checkedAt: info?.checkedAt || '',
  };
}

// The ONE chooser for the block a
// deferred exit carries. Both exit handlers defer (keep the startup row); this decides whether the
// defer may also claim a failure, and WHICH failure, from the exit evidence alone.
//   - A resume that never became ready is a RESUME failure, whatever the exit code says -- checked
//     FIRST, so it is never swallowed by the unknown-exit rule below.
//   - An unknown exit (`exitSource === 'eof'` + a null code, a handed-off PTY macOS cannot reap) is
//     NOT a crash verdict: the defer carries no block, so the session presents as exited and
//     the next input resumes it. "Recovery was exhausted" would be a lie -- no restart ran.
//   - `session_crash_loop` ("automatic recovery was exhausted") needs BOTH a known abnormal exit
//     (a finite non-zero code, or a signal) AND a restart that actually ran.
//   - Anything else known-abnormal is a plain crash with no recovery claim.
//
// A session
// host CTM itself took down is NOT a crash, and a defer with no crash evidence names no crash. The
// order is exact, first match wins:
//   1. a resume that never became ready        -> the resume code (rule 1 beats every rule below)
//   2. `exitPersistence.reason === 'unknown-exit'`  -> null (no evidence is not a verdict)
//   3. `exitPersistence.reason` 'shell-host-lost' or 'shell-exit' -> null
//
//   4. `hostClosed === true`                   -> `session_host_lost`
//
//   5. abnormal exit + a restart that ran      -> `session_crash_loop`
//   6. abnormal exit                           -> `session_crashed`
// 7. otherwise -> null
//
// Returns the block to stamp on a defer, or null when the defer must carry no block.
function deferBlockForExit({ exitPersistence, latestResumeExit, exitCode, signal, autoRestartCount, label, hostClosed = false }) {
  const resumeExit = latestResumeExit || {};
  if (resumeExit.failedBeforeReady) {
    return { code: resumeExit.code || 'resume_failed', message: `${label} did not become ready while resuming.` };
  }
  if (exitPersistence?.reason === 'unknown-exit') return null;
  if (exitPersistence?.reason === 'shell-host-lost' || exitPersistence?.reason === 'shell-exit') return null; // no block, so the deferred shell relaunches
  if (hostClosed === true) {
    return { code: 'session_host_lost', message: `${label} stopped because its session host stopped.` }; //
  }
  const abnormalExit = isAbnormalExit({ exitCode, signal }); // the one verdict
  if (abnormalExit && Number(autoRestartCount) > 0) {
    return { code: 'session_crash_loop', message: `${label} exited unexpectedly and automatic recovery was exhausted.` };
  }
  if (abnormalExit) {
    return { code: 'session_crashed', message: `${label} exited unexpectedly.` };
  }
  return null; // no evidence, no crash claim
}

// The ONE diagnostic payload every resume-block site writes, so a card the user saw can
// always be attributed to the code path that set it. `site` is always a literal at the call, never
// derived from the record, because the whole point is to name the caller.
function resumeBlockSetDetails(site, record) {
  const dialog = String(record?.dialog || '');
  return {
    site: String(site || 'unspecified'),
    code: String(record?.code || ''),
    deterministic: record?.deterministic === true,
    storeHuman: Number(record?.storeTurns?.human) || 0,
    rung: String(record?.resumeRung || ''),
    // WHICH Claude startup dialog the screen was stopped on (lib/input-readiness.js
    // `detectClaudeStartupDialog`), so the census can group blocks by code × dialog. ABSENT (not null)
    // when there is none — the same shape rule `openOnMachine` follows below — so a row written before
    // this field existed stays byte-identical and bin/resume-census.js can tell "no dialog" from "old
    // row" and re-classify the latter from the `resume-blocked` detail.
    ...(dialog ? { dialog } : {}),
  };
}

function resumeBlockedWire(sessionId, info, { agentType = '', rungWire = null } = {}) {
  const i = info || {};
  return {
    type: 'resume-blocked',
    id: sessionId,
    code: i.code,
    message: i.message,
    detail: i.detail || '',
    attempts: Number(i.attempts || 0),
    agentType: i.agentType || agentType || '',
    deterministic: i.deterministic === true,
    // Where the session was created relative to this instance, what the conversation store holds, and when
    // the facts were gathered: the card names these instead of guessing.
    origin: i.origin || 'unknown',
    storeTurns: normalizeStoreTurns(i.storeTurns),
    checkedAt: i.checkedAt || '',
    localHistory: normalizeLocalHistory(i),
    lastSeenBytes: Number(i.lastSeenBytes) || 0,
    lastSeenAt: i.lastSeenAt || '',
    trashPath: i.trashPath || '',
    originalPath: i.originalPath || '',
    // WHY the copy is in CTM's trash and WHEN it went there — recorded in the trash
    // manifest, so the card can say what actually happened instead of guessing. Empty on servers
    // (or rows) that predate the manifest keys.
    trashReason: String(i.trashReason || ''),
    trashedAt: String(i.trashedAt || ''),
    // The three facts the resume-blocked card needs to say WHERE the transcript
    // is instead of only that it is missing. Additive keys; every field above keeps its value.
    transcriptState: deriveTranscriptStateFromInfo(i),
    originHostname: String(i.originHostname || ''),
    originIsPeer: i.originIsPeer === true,
    // The tri-state above is PRESERVED exactly (`on_other_machine` is still the
    // state — "the transcript is over there" is true); this ADDITIVE field is what makes the card
    // actionable: when the origin instance is a registered, reachable machine, the client renders
    // "Open on <displayName>" and posts the resume to the hub, which forwards it to that box. The
    // key is absent (not null) when there is no such machine, so today's payload is byte-identical.
    ...(i.openOnMachine && i.openOnMachine.instanceId
      ? { openOnMachine: { instanceId: String(i.openOnMachine.instanceId), displayName: String(i.openOnMachine.displayName || '') } }
      : {}),
    ...(rungWire || {}),
  };
}

// Sends to every ready client; returns how many were sent. A send that throws is skipped so one
// dead socket cannot keep the card from the other attached tabs.
function sendResumeBlockedToClients(clients, payload, send) {
  const text = JSON.stringify(payload);
  let sent = 0;
  for (const client of Array.isArray(clients) ? clients.slice() : []) {
    if (!client || client.readyState !== 1) continue;
    try {
      send(client, text);
      sent += 1;
    } catch { /* expected: one dead socket must not block the rest; the socket's own close path reports it */ }
  }
  return sent;
}

module.exports = { normalizeStoreTurns, normalizeLocalHistory, deriveTranscriptState, resumeBlockedRungWire, resumeBlockSetDetails, resumeBlockedWire, sendResumeBlockedToClients, deferBlockForExit };
