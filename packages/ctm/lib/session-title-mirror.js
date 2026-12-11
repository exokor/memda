'use strict';

// Outbound push of a CTM user rename to the
// coding agent's own session-naming API. Dispatches on `getTitleSpec(provider).kind` —
// never on a raw `=== 'codex'` / `=== 'claude'` branch — so a new provider only needs a
// titleSpec + adapter pair, no new branch here.
//
// Adapters (lib/claude-session-title.js, lib/codex-thread-name.js) never throw; this
// function mirrors that contract — it always resolves { state, reason, error } and
// always persists the outcome via db.setSessionTitleMirror before returning (except the
// "no row at all" case in step 1, which has nothing to persist against).
//
// Real adapters are wired as lazy `require`s so a caller can inject
// `adapters: { claude, codex }` (unit tests) without ever loading them.

const { normalizeSessionTitle, providerTitleMeta } = require('./session-title-signals');
const { getTitleSpec: defaultGetTitleSpec } = require('./agent-capabilities');
const { titleRank, isUuidLike } = require('./session-title/policy');

// A provider-generated title is frequently the provider's own opaque session id
// (e.g. Codex's rollout-<uuid> preview before a real name exists) — mirroring that
// back as a "name" would just echo the id, so it's treated as unsupported rather
// than mirrored. The recogniser itself moved to lib/session-title/policy.js so the title
// generator can share it without loading this file's agent-capabilities require; it is re-exported
// below unchanged, so every existing `require('../session-title-mirror').isUuidLike` caller is
// unaffected.

let _cachedClaudeAdapter = null;
function _defaultClaudeAdapter() {
  if (!_cachedClaudeAdapter) _cachedClaudeAdapter = require('./claude-session-title');
  return _cachedClaudeAdapter;
}

let _cachedCodexAdapter = null;
function _defaultCodexAdapter() {
  if (!_cachedCodexAdapter) _cachedCodexAdapter = require('./codex-thread-name');
  return _cachedCodexAdapter;
}

// One rename can fire both a REST call and a WS message on the same
// tick (public/index.html's startRenameSession), each landing on _persistSessionRenameOnDbOwner
// → mirrorSessionTitle. Without coalescing that is two concurrent adapter spawns (two
// `codex app-server` children, two broadcastSessionList(true)) for one logical rename. A
// per-sessionId in-flight promise memo makes every caller for the SAME session during the
// SAME mirror attempt share one outcome; the entry is deleted once settled so the next
// distinct call (after this one finishes) runs again.
const _inFlightMirrors = new Map();

/**
 * @param {{ db, sessionId: string, adapters?: { claude?: {setClaudeSessionTitle}, codex?: {setCodexThreadName} }, getTitleSpec?: Function, log?: Function, force?: boolean }} o
 * @returns {Promise<{ state: 'mirrored'|'unsupported'|'failed', reason: string, error: string }>}
 */
function mirrorSessionTitle(o = {}) {
  const { sessionId } = o;
  const key = String(sessionId || '');
  if (key && _inFlightMirrors.has(key)) return _inFlightMirrors.get(key);
  const promise = _mirrorSessionTitleAttempt(o);
  if (key) {
    _inFlightMirrors.set(key, promise);
    promise.finally(() => {
      if (_inFlightMirrors.get(key) === promise) _inFlightMirrors.delete(key);
    });
  }
  return promise;
}

async function _mirrorSessionTitleAttempt(o) {
  const { db, sessionId } = o;
  try {
    return await _mirrorSessionTitleInner(o);
  } catch (error) {
    // expected: the "never throws" contract must hold for EVERY step, not just the final
    // persist call — a throwing db read/resolveSession or a rejecting adapter promise (as
    // opposed to a resolved {state:'failed'}) all land here instead of rejecting the caller.
    const message = (error && error.message) || String(error);
    try {
      if (db && typeof db.setSessionTitleMirror === 'function') {
        db.setSessionTitleMirror(sessionId, { state: 'failed', reason: 'exception', error: message, value: '' });
      }
    } catch (persistError) {
      // expected: a persist failure on this catch-all path must not turn a resolved
      // outcome into a throw either.
      void persistError;
    }
    return { state: 'failed', reason: 'exception', error: message };
  }
}

async function _mirrorSessionTitleInner({ db, sessionId, adapters, getTitleSpec = defaultGetTitleSpec, log, force = false } = {}) {
  const logger = typeof log === 'function' ? log : () => {};
  const persist = (state, reason, error, value) => {
    try {
      // The REASON travels with the outcome — db.setSessionTitleMirror composes
      // title_mirror_error = reason + (error ? ': ' + error : ''), so an `unsupported` row can no
      // longer sit there with an empty error and no recorded cause.
      db.setSessionTitleMirror(sessionId, { state, reason: reason || '', error: error || '', value: value || '' });
    } catch (persistError) {
      // expected: a persist failure must not turn a resolved outcome into a throw —
      // the caller still gets the real state/reason/error, just unrecorded in the DB.
      logger('mirrorSessionTitle: persist failed', persistError);
    }
    return { state, reason, error: error || '' };
  };

  // Step 1: no row at all → nothing to mirror and nothing to persist against.
  const row = db.getSessionTitleMirror(sessionId);
  if (!row) return { state: 'unsupported', reason: 'no_user_title', error: '' };
  // Mirror fires for rank >= 40 (user 50 and program 40), never for provider/ai/default.
  if (titleRank(row) < 40 || !row.title) {
    return persist('unsupported', 'no_user_title', '', row.value);
  }

  // Step 2: provider + titleSpec.
  const session = (typeof db.resolveSession === 'function' && db.resolveSession(sessionId)) || {};
  const provider = session.provider || '';
  const spec = getTitleSpec(provider);
  if (!spec) return persist('unsupported', 'no_title_spec', '', row.value);

  // Step 3: normalize + reject uuid-like names.
  const name = normalizeSessionTitle(row.title);
  if (isUuidLike(name)) return persist('unsupported', 'uuid_like_name', '', row.value);

  // Step 4: idempotent re-assert — already mirrored at this exact value, no adapter call.
  // `force` skips ONLY this short-circuit — a relink/resume that repoints
  // the session to a NEW provider id must still push out even though the value+state matches
  // what was mirrored to the OLD id; every rule above (userRenamed/uuid-like/unsupported) still
  // applies unchanged.
  if (!force && row.value === name && row.state === 'mirrored') {
    return { state: 'mirrored', reason: 'already_mirrored', error: '' };
  }

  // Step 5: resolve the provider-native id.
  let providerId = '';
  if (spec.kind === 'appServerJsonRpc') {
    providerId = session.provider_resume_id || session.agent_session_id || '';
  } else if (spec.kind === 'agentSdk') {
    providerId = session.agent_session_id || '';
  }
  if (!providerId) return persist('unsupported', 'no_provider_id', '', row.value);

  // Step 6: dispatch on spec.kind — the only branch point, never on the raw provider string.
  let outcome;
  if (spec.kind === 'agentSdk') {
    const claude = adapters?.claude || _defaultClaudeAdapter();
    outcome = await claude.setClaudeSessionTitle({ sessionId: providerId, title: name, dir: session.cwd || '' });
  } else if (spec.kind === 'appServerJsonRpc') {
    const codex = adapters?.codex || _defaultCodexAdapter();
    outcome = await codex.setCodexThreadName({ threadId: providerId, name });
  } else {
    outcome = { state: 'unsupported', reason: 'unknown_title_spec_kind', error: '' };
  }

  // Step 7: persist + return. A failure that reports no reason of its own still gets one, so
  // `failed`/`unsupported` never lands with an empty reason to compose from.
  return persist(
    outcome.state,
    outcome.reason || (outcome.state === 'failed' ? 'adapter_failed' : ''),
    outcome.error || '',
    outcome.state === 'mirrored' ? name : row.value
  );
}

// Inbound half of the mirror — a coding
// agent's OWN session name (Codex `threads.name`, Claude's `custom-title`/summary) fills an
// unnamed CTM session. Precedence is strict: (1) a CTM user rename never loses to an agent
// name — at most it gets RE-ASSERTED outward via mirrorSessionTitle when the agent has drifted
// away from it; (2) absent a user rename, the agent's own name wins and is written at the
// 'provider_title' tier via setSessionTitleNew's existing meta/guard machinery; (3) no agent
// name at all is a no-op, leaving whatever CTM-default/AI title already occupies the row.
// Synchronous by design (setSessionTitleNew is a plain DB write, not provider I/O) — callers on
// a live-session sync tick (lib/coding-agent-models.js, workers/db-owner-worker.js) never await
// this; a rejection would have nothing to propagate to, so it's log-and-drop and retried next tick.
// The LAST agent name a re-assert was fired for, per CTM session. The observed name is
// re-read on every sync tick while the agent's own name only changes when the AGENT renames
// itself, so a plain per-session memo is what turns "observed on every tick" into "mirrored once per
// observed name". Convergence clears the entry (the agent's name equals the CTM title again), so a
// later drift fires again. In-memory by design: it is a coalescing memo for a live process, never a
// durable state machine — a restart simply re-observes.
const _lastReassertedName = new Map();

function applyProviderTitle(o = {}) {
  const { db, sessionId, provider, mirror = mirrorSessionTitle } = o;
  const agentName = normalizeSessionTitle(o.agentName);
  const row = db.getSessionTitleMirror(sessionId);

  if (row && titleRank(row) >= 40 && row.title) {
    if (agentName && agentName !== normalizeSessionTitle(row.title)) {
      // Fire-and-forget re-assert: the agent has drifted from the user's CTM name: push the
      // CTM name back out. NEVER write the agent's name over a user rename.
      const key = String(sessionId || '');
      if (_lastReassertedName.get(key) === agentName) return { applied: 'none', reason: 'already_reasserted' };
      _lastReassertedName.set(key, agentName);
      void mirror({ db, sessionId });
      return { applied: 'reasserted' };
    }
    if (agentName) _lastReassertedName.delete(String(sessionId || ''));
    return { applied: 'none' };
  }

  if (agentName) {
    // No write churn: a row already carrying this exact name (tier 2 or a tier-3 title that
    // happens to match) is left alone — no setSessionTitleNew, no updated_at bump.
    if (row && normalizeSessionTitle(row.title) === agentName) return { applied: 'none', reason: 'unchanged' };
    try {
      // Explicitly detached: the write is best-effort off a live-session sync tick and this
      // function is synchronous, so a rejection has no caller to propagate to — the next tick
      // simply retries the same decision. Promise.resolve() also covers a synchronous
      // (non-promise) return from a stubbed db.
      Promise.resolve(db.setSessionTitleNew(sessionId, agentName, false, providerTitleMeta(provider))).catch((error) => {
        // expected: see above — best-effort, retried on the next tick.
        void error;
      });
    } catch (error) {
      // expected: a synchronous throw from setSessionTitleNew must not take down the caller's
      // sync loop — the write is best-effort and retried on the next tick.
      void error;
    }
    return { applied: 'agent' };
  }

  return { applied: 'none' };
}

// `canWriteTier3Title` is DELETED. Its "is this row protected from a tier-3 write?"
// question is now `policy.canWrite(storedRow, 'default')` — the rank predicate — and the durable
// decision is always the UPDATE's own rank gate (db/parts/27-set-session.js). Callers use
// policy.canWrite only as a cheap pre-filter.

module.exports = { mirrorSessionTitle, isUuidLike, applyProviderTitle };
