'use strict';

// The single definition of the worker model alias a lead's subagents request when the
// pick is routed. This module also holds
// the proxy pick table.
const WORKER_MODEL_ALIAS = 'memda-worker';
const LEAD_HARNESSES = new Set(['codex-cli', 'claude-code']);
const SAFE_PICK_ID = /^[@A-Za-z0-9][A-Za-z0-9._:/@+-]{0,159}$/;

function _safePickId(value) {
  return typeof value === 'string' && SAFE_PICK_ID.test(value) && !/^[a-z][a-z0-9+.-]*:\/\//i.test(value);
}

// CTM pushes the full pick table over the admin route; each entry re-targets the
// alias request of ONE lead session to that session's current pick (route + model).
/** @type {Map<string, {processGeneration:number, harness:string, revision:number,
 * alias:string, model:string, effort:string|undefined, metadataRevision:string}>} */
const _picks = new Map();
// The model of the most recent NON-alias generation request seen on a lead token --
// the CLI's own default (inherit), used when a pick is cleared mid-session but the process
// env still says `memda-worker`. Keyed by token so one session never reads another's state.
/** @type {Map<string, string>} */
const _lastLeadModel = new Map();
// The sessions CTM has EXPLICITLY
// marked cleared -- a pick that changed away from routed mid-session while the process generation still
// carries `memda-worker` (the designed case, and the only one the fallback was ever for). A session with
// neither an entry nor a cleared mark is refused (subagent_pick_unavailable) instead of silently running
// on the lead's own model, so a LOST table is visible rather than paid for. Always replaced whole with
// the table, never merged across pushes.
/** @type {Set<string>} */
const _cleared = new Set();

// How many times each lead session's
// `memda-worker` request resolved through each outcome. Counted, never logged per call: the leak was
// invisible because a missing pick silently resolved to the lead's own model, and no counter existed to
// show how often. Keyed by ctmSessionId so one session can never be read as another's.
/** @type {Map<string, {pick:number, last_lead_model:number, stale_pick:number,
 * subagent_pick_unset:number, subagent_pick_unavailable:number, lastSource:string|null, lastAtMs:number}>} */
const _resolutionCounts = new Map();

function _isNonEmptyString(v) {
  return typeof v === 'string' && v.length > 0;
}

// `cleared` is a set of ctmSessionIds, validated exactly like `picks[].ctmSessionId` and
// BEFORE anything mutates. `undefined` means "no marks" (an empty set); anything else non-array, a
// non-string or empty member, or more than the bounded entry count is a TypeError.
const MAX_CLEARED_ENTRIES = 4096;

/** @param {*} cleared @returns {string[]} */
function _normalizeCleared(cleared) {
  if (cleared === undefined) return [];
  if (!Array.isArray(cleared)) throw new TypeError('setPicks: cleared must be an array');
  if (cleared.length > MAX_CLEARED_ENTRIES) throw new TypeError('setPicks: cleared is too large');
  for (const id of cleared) {
    if (!_isNonEmptyString(id)) throw new TypeError('setPicks: each cleared id must be a non-empty string');
  }
  return cleared;
}

/** @param {string[]} nextCleared an ALREADY validated array (see _normalizeCleared). */
function _applyCleared(nextCleared) {
  _cleared.clear();
  for (const id of nextCleared) _cleared.add(id);
}

/**
 * The HTTP mapping for a resolveWorkerAlias() error, so the proxy's refusal branch stays the
 * same length (a missing pick is now a RETRYABLE 503, not a terminal 409). Every other value keeps the
 * 409 subagent_pick_unset refusal it had before.
 * @param {string} error @returns {{status:number, code:string}}
 */
function workerSwapErrorStatus(error) {
  if (error === 'stale_pick') return { status: 409, code: 'subagent_pick_stale' };
  if (error === 'subagent_pick_unavailable') return { status: 503, code: 'subagent_pick_unavailable' };
  return { status: 409, code: 'subagent_pick_unset' };
}

/**
 * One count per resolveWorkerAlias call under the outcome it took, plus ONE stderr line when the
 * session's outcome changed since its previous call. Model and alias names are deliberately absent from
 * the line: this is a routing census, not a record of what anyone chose to run.
 * @param {string} ctmSessionId
 * @param {'pick'|'last_lead_model'|'stale_pick'|'subagent_pick_unset'|'subagent_pick_unavailable'} outcome
 * @param {number|undefined} processGeneration
 */
function _recordResolution(ctmSessionId, outcome, processGeneration) {
  const counts = _resolutionCounts.get(ctmSessionId)
    || { pick: 0, last_lead_model: 0, stale_pick: 0, subagent_pick_unset: 0,
      subagent_pick_unavailable: 0, lastSource: null, lastAtMs: 0 };
  counts[outcome] += 1;
  counts.lastAtMs = Date.now();
  if (counts.lastSource !== outcome) {
    counts.lastSource = outcome;
    process.stderr.write(`[lead-worker-picks] resolve session=${String(ctmSessionId).slice(0, 8)} gen=${processGeneration} source=${outcome}\n`);
  }
  _resolutionCounts.set(ctmSessionId, counts);
}

/** Per-session resolution counters as copies (the readback never hands out the live entries). */
function resolutionCounts() {
  return [..._resolutionCounts.entries()].map(([ctmSessionId, counts]) => ({
    ctmSessionId,
    pick: counts.pick,
    last_lead_model: counts.last_lead_model,
    stale_pick: counts.stale_pick,
    subagent_pick_unset: counts.subagent_pick_unset,
    subagent_pick_unavailable: counts.subagent_pick_unavailable,
    lastSource: counts.lastSource,
    lastAtMs: counts.lastAtMs,
  }));
}

/**
 * The GET /_admin/lead-worker-picks body -- table size, session ids and the per-session
 * resolution census (how often `memda-worker` resolved through the pick, the fallback, a stale pick
 * or nothing). The cleared marks ride along, so a readback says which sessions may still take the
 * fallback. Session ids and outcomes only, never a model or an alias.
 */
function adminReadback() {
  return { count: pickCount(), sessions: sessions(), cleared: exportCleared(), resolutions: resolutionCounts() };
}

/** Drop every per-session counter (test seam; also the in-process reset). */
function resetResolutionCounts() {
  _resolutionCounts.clear();
}

/**
 * Full replace of the pick table. Validates every entry up front so a malformed
 * push can never leave a partial table behind: on throw the previous table is kept verbatim.
 * @param {Array<{ctmSessionId:string, processGeneration:number, harness:string, revision:number,
 *   alias:string, model:string, effort?:string, metadataRevision:string}>} picks
 * @param {{cleared?: string[]}} [options] the sessions CTM has explicitly cleared, replaced
 *   with the table. Validated with the picks, before anything mutates, so a malformed pair leaves the
 *   previous table AND the previous cleared set exactly as they were.
 */
function setPicks(picks, { cleared } = {}) {
  if (!Array.isArray(picks)) {
    throw new TypeError('setPicks: picks must be an array');
  }
  const nextCleared = _normalizeCleared(cleared);
  const next = new Map();
  for (const pick of picks) {
    if (!pick || typeof pick !== 'object' || Array.isArray(pick)) {
      throw new TypeError('setPicks: each pick must be an object');
    }
    const allowedKeys = new Set(['ctmSessionId', 'processGeneration', 'harness', 'revision',
      'alias', 'model', 'effort', 'metadataRevision']);
    if (Object.keys(pick).some((key) => !allowedKeys.has(key))) {
      throw new TypeError('setPicks: unknown pick field');
    }
    if (!_isNonEmptyString(pick.ctmSessionId)) {
      throw new TypeError('setPicks: ctmSessionId must be a non-empty string');
    }
    if (!Number.isSafeInteger(pick.processGeneration) || pick.processGeneration < 1) {
      throw new TypeError('setPicks: processGeneration must be a positive safe integer');
    }
    if (!LEAD_HARNESSES.has(pick.harness)) {
      throw new TypeError('setPicks: harness must be codex-cli or claude-code');
    }
    if (!Number.isSafeInteger(pick.revision) || pick.revision < 1 || pick.revision > 0x7fffffff) {
      throw new TypeError('setPicks: revision must be a bounded positive integer');
    }
    if (!_isNonEmptyString(pick.alias) || !_safePickId(pick.alias)) {
      throw new TypeError('setPicks: alias must be a bounded route identifier');
    }
    if (!_isNonEmptyString(pick.model) || !_safePickId(pick.model)) {
      throw new TypeError('setPicks: model must be a bounded model identifier');
    }
    if (pick.effort !== undefined && (typeof pick.effort !== 'string' || !/^[A-Za-z][A-Za-z0-9_-]{0,31}$/.test(pick.effort))) {
      throw new TypeError('setPicks: effort must be a string when present');
    }
    if (typeof pick.metadataRevision !== 'string' || !/^[a-f0-9]{64}$/.test(pick.metadataRevision)) {
      throw new TypeError('setPicks: metadataRevision must be the selected deployment facts digest');
    }
    if (next.has(pick.ctmSessionId)) throw new TypeError('setPicks: duplicate session pick');
    next.set(pick.ctmSessionId, { processGeneration: pick.processGeneration, harness: pick.harness,
      revision: pick.revision, alias: pick.alias, model: pick.model, effort: pick.effort,
      metadataRevision: pick.metadataRevision });
  }
  _picks.clear();
  for (const [key, value] of next) _picks.set(key, value);
  _applyCleared(nextCleared);
}

/** The cleared marks as a plain array copy (`[]` when nothing is cleared). */
function exportCleared() {
  return [..._cleared];
}

/** @returns {{alias:string, model:string, effort:string|undefined}|null} */
function getPick(ctmSessionId) {
  const pick = _picks.get(ctmSessionId);
  return pick ? { ...pick } : null;
}

function pickCount() {
  return _picks.size;
}

/** Ids only -- the GET /_admin/lead-worker-picks readback (never models). */
function sessions() {
  return [..._picks.keys()];
}

/** Record this token's most recent non-alias generation model; empty and the alias itself are ignored. */
function noteLeadModel(token, model) {
  if (!_isNonEmptyString(token)) return;
  if (!_isNonEmptyString(model) || model === WORKER_MODEL_ALIAS) return;
  _lastLeadModel.set(token, model);
}

/** @returns {string|null} */
function lastLeadModel(token) {
  const model = _lastLeadModel.get(token);
  return typeof model === 'string' ? model : null;
}

/** Drops the per-token last-lead-model memory (called on DELETE /_admin/tokens). */
function forgetToken(token) {
  _lastLeadModel.delete(token);
}

/** The memory-only per-token model memory, as IPC-safe rows. */
function exportLastLeadModel() {
  return [..._lastLeadModel.entries()];
}

/**
 * Register each exported pair verbatim. A malformed row is skipped rather than thrown on:
 * one unreadable pair must not keep a successor from serving the pairs that are readable.
 * @returns {number} how many pairs were registered
 */
function importLastLeadModel(rows) {
  if (!Array.isArray(rows)) return 0;
  let imported = 0;
  for (const row of rows) {
    if (!Array.isArray(row) || row.length !== 2) continue;
    const [token, model] = row;
    if (!_isNonEmptyString(token) || !_isNonEmptyString(model)) continue;
    _lastLeadModel.set(token, model);
    imported += 1;
  }
  return imported;
}

/**
 * Resolve a `memda-worker` model request against this lead session's pick table.
 * The fallback is for an EXPLICITLY CLEARED pick only. A session CTM never marked
 * cleared has no business running a sub-agent on the lead's own (expensive) model, so a missing entry is
 * REFUSED with a retryable `subagent_pick_unavailable` and counted -- a lost table is visible, not paid for.
 * @returns {{swapped:false} | {swapped:true, alias:string, model:string, source:'pick'|'last_lead_model'}
 *   | {error:'subagent_pick_unset'|'subagent_pick_unavailable'}}
 */
function resolveWorkerAlias({ token, tokenEntry, tokenAlias, model }) {
  if (model !== WORKER_MODEL_ALIAS) return { swapped: false };
  // Worker (ctmw_) tokens never swap -- the alias passes through as a model and the
  // upstream decides. Only a lead token's session owns a pick.
  if (!tokenEntry || tokenEntry.kind !== 'lead' || tokenEntry.delegateScope !== true) return { swapped: false };
  const pick = _picks.get(tokenEntry.ctmSessionId);
  if (pick) {
    if (pick.processGeneration !== tokenEntry.processGeneration || pick.harness !== tokenEntry.harness) {
      _recordResolution(tokenEntry.ctmSessionId, 'stale_pick', tokenEntry.processGeneration);
      return { error: 'stale_pick' };
    }
    _recordResolution(tokenEntry.ctmSessionId, 'pick', tokenEntry.processGeneration);
    return { swapped: true, alias: pick.alias, model: pick.model, effort: pick.effort,
      metadataRevision: pick.metadataRevision, processGeneration: pick.processGeneration,
      harness: pick.harness, revision: pick.revision, source: 'pick' };
  }
  if (!_cleared.has(tokenEntry.ctmSessionId)) {
    // No entry and no explicit cleared mark -- refuse, and never fall back silently.
    _recordResolution(tokenEntry.ctmSessionId, 'subagent_pick_unavailable', tokenEntry.processGeneration);
    return { error: 'subagent_pick_unavailable' };
  }
  const last = _lastLeadModel.get(token);
  if (_isNonEmptyString(last)) {
    _recordResolution(tokenEntry.ctmSessionId, 'last_lead_model', tokenEntry.processGeneration);
    return { swapped: true, alias: tokenAlias, model: last, source: 'last_lead_model' };
  }
  _recordResolution(tokenEntry.ctmSessionId, 'subagent_pick_unset', tokenEntry.processGeneration);
  return { error: 'subagent_pick_unset' };
}

/**
 * The pick table as rows in the exact setPicks() input shape, for the handoff state message.
 * `effort` rides along only when it is defined, so a row that lacked it round-trips without gaining an
 * explicit `undefined` key across the IPC channel.
 */
function exportPicks() {
  return [..._picks.entries()].map(([ctmSessionId, pick]) => {
    const row = { ctmSessionId, processGeneration: pick.processGeneration, harness: pick.harness,
      revision: pick.revision, alias: pick.alias, model: pick.model, metadataRevision: pick.metadataRevision };
    if (pick.effort !== undefined) row.effort = pick.effort;
    return row;
  });
}

/**
 * Register a predecessor's exported table verbatim. An absent or empty carry is NOT a push --
 * a successor that was told nothing must keep whatever table it already has, never clear it (the same
 * rule setRoutes keeps for routes). A malformed carry is rejected whole by setPicks() before it mutates
 * anything, so the previous table survives and the successor keeps serving; the one line says so.
 * @param {*} rows
 * @param {*} [cleared] the predecessor's cleared marks. Carried WITH the table, under the same
 *   rule: an empty rows carry is not a push, but non-empty cleared marks that arrived with no table are
 *   still applied to the cleared set (validated), because the fallback's authority travels with them.
 * @returns {number} the table size after the import, or 0 when nothing was imported
 */
function importPicks(rows, cleared) {
  if (!Array.isArray(rows) || rows.length === 0) {
    // The table is NOT cleared (the rule above), but the marks are still applied: a malformed carry is
    // REPORTed and the previous marks survive, exactly like a malformed table.
    if (Array.isArray(cleared) && cleared.length > 0) {
      try {
        _applyCleared(_normalizeCleared(cleared));
      } catch (err) {
        process.stderr.write(`[lead-worker-picks] handoff import rejected: ${String((err && err.message) || err).slice(0, 200)}\n`);
      }
    }
    return 0;
  }
  try {
    setPicks(rows, { cleared });
  } catch (err) {
    // REPORT: the successor keeps its own table and serves on; CTM's next push re-seats the table, so a
    // rejected carry is a line and a zero, never a startup failure.
    process.stderr.write(`[lead-worker-picks] handoff import rejected: ${String((err && err.message) || err).slice(0, 200)}\n`);
    return 0;
  }
  return pickCount();
}

module.exports = {
  WORKER_MODEL_ALIAS,
  setPicks,
  getPick,
  pickCount,
  sessions,
  noteLeadModel,
  lastLeadModel,
  forgetToken,
  exportLastLeadModel,
  importLastLeadModel,
  resolveWorkerAlias,
  resolutionCounts,
  resetResolutionCounts,
  adminReadback,
  exportPicks,
  importPicks,
  exportCleared,
  workerSwapErrorStatus,
};
