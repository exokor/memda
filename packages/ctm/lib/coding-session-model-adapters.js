'use strict';

// Pure decoders for native provider evidence. These functions deliberately do no discovery or I/O.
const SYNTHETIC = '<synthetic>';
const { CLAUDE_ALIASES } = require('./claude-model-selection-vocabulary');
const { WORKER_MODEL_ALIAS } = require('./model-proxy/lead-worker-picks');
const ALIASES = new Set([...CLAUDE_ALIASES, 'default']);
const GEMINI_ALIASES = new Set(['auto', 'default', 'pro', 'flash', 'flash-lite']);

/*
 * The ONE reserved delegate alias (WORKER_MODEL_ALIAS in lib/model-proxy/lead-worker-picks.js). It names
 * what a lead's SUBAGENTS ask the proxy for -- never a model a session's own CLI runs -- so it is
 * refused by VALUE (trimmed, case-insensitive) before any producer can hand it to the ledger as a
 * lead fact. Normal CLI aliases and policies keep their existing behavior.
 *
 * The value is normalised through the SAME one marker rule `modelClass` applies below:
 * The reserved alias with `[1m]` is wearing the session's context marker, not a different
 * model, so it can never be a lead fact either. Exactly one marker, and no blacklist of lookalikes
 * (lookalikes, `claude-opus-5-5[1m]` and every real id keep their existing behavior).
 */
function isReservedWorkerModel(value) {
  if (typeof value !== 'string') return false;
  const folded = value.trim().toLowerCase();
  const base = folded.endsWith('[1m]') ? folded.slice(0, -4) : folded;
  return base === WORKER_MODEL_ALIAS;
}

function bounded(value, required = false) {
  if (typeof value !== 'string') return null;
  const valueTrimmed = value.trim();
  if ((!valueTrimmed && required) || Buffer.byteLength(valueTrimmed, 'utf8') > 256 || valueTrimmed.includes(SYNTHETIC)) return null;
  return valueTrimmed || null;
}

function time(value) {
  if (typeof value === 'number') return Number.isFinite(value) && value >= 0 ? value : 0;
  if (typeof value === 'string' && value.trim()) {
    const parsed = Date.parse(value);
    return Number.isFinite(parsed) && parsed >= 0 ? parsed : 0;
  }
  return 0;
}

function ownerOk(owner) {
  return owner && ['ctmSessionId', 'agentType', 'providerSessionId'].every((k) => bounded(owner[k], true)) &&
    Number.isSafeInteger(owner.processGeneration) && owner.processGeneration >= 0;
}

function observation(owner, kind, value, providerId, selectionKind, effort, source, observedAtMs, sourceRevision = null, outcome = null) {
  const cleanValue = bounded(value, true);
  const cleanProvider = providerId == null ? null : bounded(providerId, true);
  const cleanEffort = effort == null ? null : bounded(effort, true);
  const cleanSource = bounded(source, true);
  const cleanRevision = sourceRevision == null ? null : bounded(String(sourceRevision), true);
  if (!ownerOk(owner) || !cleanValue || (providerId != null && !cleanProvider) || (effort != null && !cleanEffort) ||
      !cleanSource || (sourceRevision != null && !cleanRevision) || !Number.isFinite(observedAtMs) || observedAtMs < 0) return null;
  return {
    ctmSessionId: owner.ctmSessionId, agentType: owner.agentType, providerSessionId: owner.providerSessionId,
    processGeneration: owner.processGeneration, kind, value: cleanValue, providerId: cleanProvider,
    selectionKind, effort: cleanEffort, source: cleanSource, observedAtMs, sourceRevision: cleanRevision, outcome,
  };
}

function emit(out, args) { const item = observation(...args); if (item) out.push(item); }
function modelClass(raw) {
  const name = bounded(raw, true);
  if (!name) return null;
  if (isReservedWorkerModel(name)) return null;
  const suffix = name.toLowerCase().endsWith('[1m]') ? '[1m]' : '';
  const base = suffix ? name.slice(0, -4) : name;
  const folded = base.toLowerCase();
  if (folded === 'opusplan') return { selectionKind: 'policy', selection: name, concrete: null };
  if (ALIASES.has(folded)) return { selectionKind: 'alias', selection: name, concrete: null };
  return { selectionKind: 'concrete', selection: name, concrete: suffix ? base : name };
}
function validRecord(record) { return !!record && typeof record === 'object' && !Array.isArray(record); }
// Total in BOTH directions: the incremental reducers below ask "is this record better than what we
// hold?" for every record, including ones that produced no candidate at all, so a null `b` must mean
// "no" rather than a TypeError.
function later(a, b) { return !a || (!!b && (b.at > a.at || (b.at === a.at && b.index > a.index))); }
function claudeRootRecord(rec, owner) {
  const sessionId = rec.sessionId ?? rec.session_id;
  return (sessionId == null || sessionId === owner.providerSessionId) && rec.agent_id == null && rec.parentSessionId == null &&
    rec.isSidechain !== true && rec.sidechain !== true;
}

/*
 * The single Claude decoder, split into candidate extraction (one JSONL record -> at most one typed
 * candidate) and emission (candidate -> observation). lib/coding-session-model-scan.js consumes the
 * SAME two halves for its bounded reverse scan, so a recovered fact can never be a second, differently
 * interpreted provider decoder: the only difference between a tail read and a recovered read is which
 * offsets the records came from.
 */
function claudeIdentityCandidate(owner, rec, index) {
  if (!ownerOk(owner) || !validRecord(rec) || !claudeRootRecord(rec, owner)) return null;
  const attachment = rec.attachment;
  const identityModel = attachment?.identity?.modelId;
  if (!bounded(identityModel, true) || !(rec.type === 'attachment' || attachment?.type === 'model')) return null;
  const klass = modelClass(identityModel);
  if (!klass) return null;
  return { at: time(rec.timestamp), index, klass, source: 'transcript:identity', sourceRevision: rec.uuid == null ? null : rec.uuid };
}

function claudeTurnCandidate(owner, rec, index) {
  if (!ownerOk(owner) || !validRecord(rec) || !claudeRootRecord(rec, owner)) return null;
  const message = rec.message;
  const rawModel = message?.model;
  /*
   * SELECTION parity with the committed decoder: EVERY bounded assistant model competes for the latest
   * (timestamp, index) winner, and concreteness is decided only when that winner is EMITTED. Deciding
   * it during selection instead would let a NEWER lateral alias (or policy) silently fall back to an
   * older concrete turn -- a different answer from the decoder this replaces.
   */
  if (rec.type !== 'assistant' || !bounded(rawModel, true) || rec.error || message?.error) return null;
  const klass = modelClass(rawModel);
  if (!klass) return null;
  return { at: time(rec.timestamp), index, value: klass.concrete, klass, emittable: klass.selectionKind === 'concrete',
    effort: rec.effort ?? rec.perTurnEffort ?? null, turnId: rec.uuid ?? null, source: 'transcript:turn' };
}

/*
 * The newest assistant row Claude Code flagged with `isApiErrorMessage` -- what a REFUSED
 * turn looks like (`message.model` is `<synthetic>`, so `claudeTurnCandidate` can never see it).
 * The record predicate is the tail scan's (lib/coding-agent-models.js), plus the same root/owner
 * filters every other Claude candidate applies. It carries NO model: `value` is empty by design.
 */
function claudeTurnFailureCandidate(owner, rec, index) {
  if (!ownerOk(owner) || !validRecord(rec) || !claudeRootRecord(rec, owner)) return null;
  if (rec.type !== 'assistant' || rec.isApiErrorMessage !== true) return null;
  return { at: time(rec.timestamp), index, status: Number.isSafeInteger(rec.apiErrorStatus) ? rec.apiErrorStatus : null,
    turnId: rec.uuid ?? null, requestId: rec.requestId ?? null, source: 'transcript:turn' };
}

function claudeIdentityObservations(owner, candidate) {
  const out = [];
  if (!candidate) return out;
  emit(out, [owner, 'selection', candidate.klass.selection, null, candidate.klass.selectionKind, null, 'transcript:identity',
    candidate.at, candidate.sourceRevision]);
  if (candidate.klass.concrete) emit(out, [owner, 'resolved', candidate.klass.concrete, null, 'concrete', null, 'transcript:identity',
    candidate.at, candidate.sourceRevision]);
  return out;
}

function claudeTurnObservations(owner, candidate) {
  const out = [];
  // The winner is a RANK receipt whether or not it is emittable; only a concrete winner is emitted.
  if (!candidate || candidate.emittable !== true) return out;
  emit(out, [owner, 'completed-turn', candidate.value, null, 'concrete', candidate.effort, 'transcript:turn', candidate.at,
    candidate.turnId, 'completed']);
  return out;
}

/*
 * A REFUSED turn, as a typed observation. `value` is the empty string on purpose -- there is
 * no model to name -- so this cannot go through `observation()`, whose value bound is required. Every
 * owner field is the same one every other observation carries; the status is the provider's own.
 * lib/coding-session-model-state.js refuses the unknown kind, so this can never become model evidence.
 */
function claudeTurnFailureObservations(owner, candidate) {
  const out = [];
  if (!candidate || !ownerOk(owner)) return out;
  out.push({
    ctmSessionId: owner.ctmSessionId, agentType: owner.agentType, providerSessionId: owner.providerSessionId,
    processGeneration: owner.processGeneration, kind: 'failed-turn', value: '', providerId: null,
    selectionKind: null, effort: null, source: 'transcript:turn', observedAtMs: candidate.at,
    sourceRevision: candidate.turnId == null ? null : String(candidate.turnId),
    outcome: 'failed', apiErrorStatus: candidate.status,
  });
  return out;
}

function claudeModelObservations(owner, records) {
  const out = []; if (!ownerOk(owner) || !Array.isArray(records)) return out;
  let identity = null; let turn = null; let failure = null;
  records.forEach((rec, index) => {
    const identityCandidate = claudeIdentityCandidate(owner, rec, index);
    if (later(identity, identityCandidate)) identity = identityCandidate;
    const turnCandidate = claudeTurnCandidate(owner, rec, index);
    if (later(turn, turnCandidate)) turn = turnCandidate;
    const failureCandidate = claudeTurnFailureCandidate(owner, rec, index);
    if (later(failure, failureCandidate)) failure = failureCandidate;
  });
  out.push(...claudeIdentityObservations(owner, identity), ...claudeTurnObservations(owner, turn));
  // Only a refusal NEWER than the newest successful turn (timestamp, then index) is still open: the
  // completed-turn observation above keeps its own, unchanged meaning.
  if (later(turn, failure)) out.push(...claudeTurnFailureObservations(owner, failure));
  return out;
}

function claudeHookModelObservations(owner, payload, observedAtMs) {
  const out = [];
  if (!ownerOk(owner) || !validRecord(payload) || (payload.session_id != null && payload.session_id !== owner.providerSessionId)) return out;
  const hook = payload.hook_event_name;
  const at = Number.isFinite(observedAtMs) && observedAtMs >= 0 ? observedAtMs : time(payload.timestamp);
  if (hook === 'PostModelSwitch') {
    const requested = payload.requested_model == null ? null : bounded(payload.requested_model, true);
    const target = bounded(payload.to_model, true);
    const klass = requested && modelClass(requested);
    if (klass) emit(out, [owner, 'selection', klass.selection, null, klass.selectionKind, null, 'hook:PostModelSwitch', at, null]);
    const concrete = target && modelClass(target);
    if (concrete?.selectionKind === 'concrete') emit(out, [owner, 'resolved', concrete.concrete, null, 'concrete', null, 'hook:PostModelSwitch', at, null]);
  } else if (hook === 'SessionStart') {
    const klass = modelClass(payload.model);
    if (klass?.selectionKind === 'concrete') emit(out, [owner, 'resolved', klass.concrete, null, 'concrete', null, 'hook:SessionStart', at, null]);
  }
  return out;
}

// Codex evidence is read from the same record vocabulary in both directions: `isCodexRelatedRecord` is
// the one place the thread/type filter lives, and the three candidate extractors below are the whole
// decoder for settings, turn contexts and terminal outcomes.
function isCodexRelatedRecord(rec) { return validRecord(rec) && (rec.type === 'event_msg' || rec.type === 'turn_context'); }

function codexThreadMatches(owner, rec, resumeId) {
  const threadId = rec.payload?.thread_id ?? rec.thread_id;
  return threadId == null || threadId === owner.providerSessionId || threadId === resumeId;
}

function codexSettingsCandidate(owner, rec, index, resumeId) {
  if (!ownerOk(owner) || !isCodexRelatedRecord(rec) || !codexThreadMatches(owner, rec, resumeId)) return null;
  const p = rec.payload || {};
  if (rec.type !== 'event_msg' || p.type !== 'thread_settings_applied' || !p.thread_id ||
      (p.thread_id !== owner.providerSessionId && p.thread_id !== resumeId) || !p.thread_settings) return null;
  const model = bounded(p.thread_settings.model, true);
  // Codex carries the same reserved alias in its thread settings and turn contexts when a lead's
  // subagents are routed through the proxy; neither can be the lead's own model.
  if (!model || isReservedWorkerModel(model)) return null;
  const ordinal = Number.isSafeInteger(rec.ordinal) && rec.ordinal >= 0 ? String(rec.ordinal) : null;
  return { at: time(rec.timestamp), index, value: model, effort: p.thread_settings.reasoning_effort ?? null,
    sourceRevision: ordinal, source: 'codex:thread-settings' };
}

function codexSettingsObservations(owner, candidate) {
  const out = [];
  if (!candidate) return out;
  for (const kind of ['selection', 'resolved']) {
    emit(out, [owner, kind, candidate.value, null, 'concrete', candidate.effort, 'codex:thread-settings', candidate.at, candidate.sourceRevision]);
  }
  return out;
}

function codexTurnContextCandidate(owner, rec, index, resumeId) {
  if (!ownerOk(owner) || !isCodexRelatedRecord(rec) || !codexThreadMatches(owner, rec, resumeId)) return null;
  const p = rec.payload || {};
  if (!(rec.type === 'turn_context' || (rec.type === 'event_msg' && p.type === 'turn_context'))) return null;
  const model = bounded(p.model ?? p.model_id, true);
  const turnId = p.turn_id == null ? null : String(p.turn_id);
  if (isReservedWorkerModel(model)) return null;
  return { at: time(rec.timestamp), index, payload: p, model, turnId };
}

// The terminal outcome a `task_complete`/`turn_aborted` record reports, or null for anything else.
function codexTerminalCandidate(rec) {
  if (!validRecord(rec) || rec.type !== 'event_msg' || !rec.payload) return null;
  const q = rec.payload;
  if (q.type !== 'task_complete' && q.type !== 'turn_aborted') return null;
  if (q.type === 'turn_aborted') return { outcome: 'aborted', turnId: q.turn_id == null ? null : String(q.turn_id) };
  return { outcome: q.error ? 'failed' : 'completed', turnId: q.turn_id == null ? null : String(q.turn_id) };
}

function codexTurnObservations(owner, candidate) {
  const out = [];
  if (!candidate) return out;
  emit(out, [owner, 'completed-turn', candidate.model, null, 'concrete',
    candidate.payload.effort ?? candidate.payload.reasoning_effort ?? null,
    'codex:turn-context', candidate.at, candidate.payload.turn_id, 'completed']);
  return out;
}

function codexModelObservations(owner, records, { resumeId } = {}) {
  const out = []; if (!ownerOk(owner) || !Array.isArray(records)) return out;
  const related = records.filter((r) => isCodexRelatedRecord(r) && codexThreadMatches(owner, r, resumeId));
  let settings = null; const turns = [];
  related.forEach((rec, index) => {
    const candidate = codexSettingsCandidate(owner, rec, index, resumeId);
    if (later(settings, candidate)) settings = candidate;
    const turn = codexTurnContextCandidate(owner, rec, index, resumeId);
    if (turn) turns.push(turn);
  });
  out.push(...codexSettingsObservations(owner, settings));
  let latestCompletedTurn = null;
  turns.forEach((turn, turnIndex) => {
    if (!turn.model || !turn.turnId) return;
    const nextTurnIndex = turns[turnIndex + 1]?.index ?? Infinity;
    for (const item of related.slice(turn.index + 1, nextTurnIndex)) {
      const terminal = codexTerminalCandidate(item);
      if (!terminal) continue;
      if (String(terminal.turnId ?? '') !== turn.turnId) continue;
      if (terminal.outcome === 'completed') {
        if (later(latestCompletedTurn, turn)) latestCompletedTurn = turn;
      }
      break;
    }
  });
  out.push(...codexTurnObservations(owner, latestCompletedTurn));
  return out;
}

function geminiModelObservations(owner, conversation) {
  const out = []; if (!ownerOk(owner) || !validRecord(conversation) || conversation.sessionId !== owner.providerSessionId ||
      (conversation.kind != null && conversation.kind !== 'main') || !Array.isArray(conversation.messages)) return out;
  let best = null;
  conversation.messages.forEach((message, index) => {
    const content = message?.content;
    const hasContent = (typeof content === 'string' && content.length > 0) || (Array.isArray(content) && content.length > 0);
    const hasTokens = validRecord(message?.tokens) && Object.keys(message.tokens).length > 0;
    if (!validRecord(message) || message.type !== 'gemini' || message.error || !bounded(message.model, true) ||
        GEMINI_ALIASES.has(message.model.trim().toLowerCase()) || (!hasContent && !hasTokens) ||
        !time(message.timestamp)) return;
    const candidate = { message, index, at: time(message.timestamp) };
    if (later(best, candidate)) best = candidate;
  });
  if (best) emit(out, [owner, 'completed-turn', best.message.model, null, 'concrete', null, 'gemini:transcript-turn', best.at,
    bounded(best.message.id, true), 'completed']);
  return out;
}

function parseObject(value) {
  if (value && typeof value === 'object' && !Array.isArray(value)) return value;
  if (typeof value === 'string') { try { const parsed = JSON.parse(value); return validRecord(parsed) ? parsed : null; } catch { return null; } }
  return null;
}

function opencodeModelObservations(owner, { sessionRow, assistantRows } = {}) {
  const out = []; if (!ownerOk(owner) || !validRecord(sessionRow) || sessionRow.id !== owner.providerSessionId ||
      (sessionRow.parent_id != null && sessionRow.parent_id !== '') || !Array.isArray(assistantRows)) return out;
  const sessionModel = parseObject(sessionRow.model);
  const encodedModel = typeof sessionRow.model === 'string' && sessionRow.model.trim().startsWith('{');
  const sessionId = sessionModel ? bounded(sessionModel.id ?? sessionModel.modelID, true) : (encodedModel ? null : bounded(sessionRow.model, true));
  const sessionProvider = sessionModel?.providerID == null ? null : bounded(sessionModel.providerID, true);
  if (sessionId && (typeof sessionRow.model === 'string' || sessionModel)) {
    // OpenCode 1.x writes `session.model` once, at creation, and bumps `time_updated` after every turn
    // (observed on 1.19.5: a turn on m2/m3 leaves it m1, updated ~2 ms after the turn completed). Stamped
    // with `time_updated`, this fact outranked every completed turn; it is as old as the session row.
    for (const kind of ['selection', 'resolved']) emit(out, [owner, kind, sessionId, sessionProvider, 'concrete', null,
      'opencode:session-store', time(sessionRow.time_created ?? sessionRow.time_updated), null]);
  }
  let best = null;
  assistantRows.forEach((row, index) => {
    if (!validRecord(row)) return;
    const data = parseObject(row.data);
    const rowSessionId = row.session_id ?? row.sessionID;
    if (!data || (rowSessionId != null && rowSessionId !== owner.providerSessionId) || data.role !== 'assistant' || data.summary === true || data.time?.completed == null || !Number.isFinite(Number(data.time.completed)) ||
        Number(data.time.completed) <= 0 || data.error || row.parent_id != null && row.parent_id !== '') return;
    const model = bounded(data.modelID, true); const provider = bounded(data.providerID, true);
    if (!model || !provider) return;
    const candidate = { row, data, model, provider, index, at: time(Number(data.time.completed)) };
    if (later(best, candidate)) best = candidate;
  });
  if (best) emit(out, [owner, 'completed-turn', best.model, best.provider, 'concrete', best.data.ability ?? null,
    'opencode:message', best.at, best.row.id ?? best.data.id ?? null, 'completed']);
  return out;
}

module.exports = { claudeModelObservations, claudeHookModelObservations, codexModelObservations,
  geminiModelObservations, opencodeModelObservations,
  // Incremental evidence reducers: the same decoder, one record at a time, for the bounded
  // reverse scanner. `laterRank` is the shared (timestamp, index) ordering so a recovered winner is
  // byte-identical to the one a whole-tail read would have produced.
  laterRank: later, isCodexRelatedRecord, codexThreadMatches,
  claudeIdentityCandidate, claudeTurnCandidate, claudeIdentityObservations, claudeTurnObservations,
  claudeTurnFailureCandidate, claudeTurnFailureObservations,
  codexSettingsCandidate, codexSettingsObservations, codexTurnContextCandidate, codexTerminalCandidate,
  codexTurnObservations,
  // The one shared "is this the reserved delegate alias?" predicate (see the doc comment above).
  isReservedWorkerModel };
