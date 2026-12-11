'use strict';

// Pure per-session Claude model-truth ledger.
//
// No fs, no db, no net, no timers. `now` is injected by the caller so this
// module stays deterministic under test.

const SOURCE_RANK = Object.freeze({
  'hook:PostModelSwitch': 3,
  'hook:SessionStart': 3,
  'transcript:identity': 2,
  'transcript:turn': 1,
  'db:restore': 0,
});

const SYNC_INTERVAL_MS = 5000;

const CONCRETE_ALIASES = new Set(['sonnet', 'opus', 'haiku', 'opusplan', 'default']);
const KNOWN_ALIASES = new Set(['opus', 'sonnet', 'haiku', 'default']);

// A fact ('selected'/'resolved'/'turn') may only be observed from these source classes.
// This is what "kind mismatch" in .observe() rejects: e.g. a 'turn' fact pushed by a
// hook, or a 'resolved'/'selected' fact claiming to come from a transcript turn row
// (transcript:turn only ever updates 'turn', and 'resolved' indirectly via the 'turn'
// kind itself).
const ALLOWED_SOURCES_BY_KIND = Object.freeze({
  selected: Object.freeze(['hook:PostModelSwitch', 'hook:SessionStart', 'transcript:identity', 'db:restore']),
  resolved: Object.freeze(['hook:PostModelSwitch', 'hook:SessionStart', 'transcript:identity', 'db:restore']),
  turn: Object.freeze(['transcript:turn', 'db:restore']),
});

/**
 * Strip a trailing "[...]" suffix, reporting context1m only when it is
 * literally "[1m]" (case-insensitive). Reject anything that isn't a served
 * concrete "claude-*" id: the synthetic marker, bare aliases/policy
 * words, non-"claude-" ids, non-strings, and empty strings.
 *
 * @param {unknown} raw
 * @returns {{ id: string, context1m: boolean } | null}
 */
function normalizeClaudeModelId(raw) {
  if (typeof raw !== 'string') return null;
  let s = raw.trim();
  if (!s) return null;

  let context1m = false;
  const bracketMatch = s.match(/\[.*\]$/);
  if (bracketMatch) {
    context1m = /^\[1m\]$/i.test(bracketMatch[0]);
    s = s.slice(0, s.length - bracketMatch[0].length).trim();
  }
  if (!s) return null;

  const lower = s.toLowerCase();
  if (CONCRETE_ALIASES.has(lower)) return null;
  if (!lower.startsWith('claude-')) return null;

  return { id: lower, context1m };
}

/**
 * Classify a raw user/policy selection string.
 *
 * @param {unknown} raw
 * @returns {
 *   { kind: 'concrete', id: string, context1m: boolean }
 *   | { kind: 'policy', value: 'opusplan', context1m: boolean }
 *   | { kind: 'alias', value: 'opus'|'sonnet'|'haiku'|'default', context1m: boolean }
 *   | null
 * }
 */
function classifyClaudeSelection(raw) {
  if (typeof raw !== 'string') return null;
  let s = raw.trim();
  if (!s) return null;

  let context1m = false;
  const bracketMatch = s.match(/\[.*\]$/);
  if (bracketMatch) {
    context1m = /^\[1m\]$/i.test(bracketMatch[0]);
    s = s.slice(0, s.length - bracketMatch[0].length).trim();
  }
  if (!s) return null;

  const lower = s.toLowerCase();
  if (lower === 'opusplan') return { kind: 'policy', value: 'opusplan', context1m };
  if (KNOWN_ALIASES.has(lower)) return { kind: 'alias', value: lower, context1m };
  if (lower.startsWith('claude-')) return { kind: 'concrete', id: lower, context1m };
  return null;
}

function isPlainObject(v) {
  return v !== null && typeof v === 'object' && !Array.isArray(v);
}

/**
 * Does a new observation of source `newSource`/`newObservedAtMs` replace
 * the current value (which may be null) of the same fact?
 * 'db:restore' never replaces a live (non-db:restore) value, regardless of
 * timestamps.
 */
function shouldReplace(current, newSource, newObservedAtMs) {
  if (!current) return true;
  if (newSource === 'db:restore' && current.source !== 'db:restore') return false;

  const curRank = SOURCE_RANK[current.source];
  const newRank = SOURCE_RANK[newSource];
  if (newRank > curRank) return true;
  if (newRank === curRank) return newObservedAtMs >= current.observedAtMs;
  return newObservedAtMs >= current.observedAtMs + SYNC_INTERVAL_MS;
}

/**
 * Create a fresh, independent per-session Claude model-truth ledger.
 *
 * @param {{ now?: () => number }} [opts]
 */
function createClaudeModelTruth({ now = Date.now } = {}) {
  void now; // reserved for future wall-clock defaults; every call site here passes observedAtMs explicitly.
  const ledgerStates = new Map(); // keyed by CTM session id; NOT the live session map

  function getState(sessionId) {
    let state = ledgerStates.get(sessionId);
    if (!state) {
      state = { selected: null, resolved: null, lastTurn: null };
      ledgerStates.set(sessionId, state);
    }
    return state;
  }

  function view(sessionId) {
    const state = ledgerStates.get(sessionId);
    if (!state) {
      return { selected: null, resolved: null, lastTurn: null, source: null, observedAtMs: 0 };
    }
    return {
      selected: state.selected ? { ...state.selected } : null,
      resolved: state.resolved ? { ...state.resolved } : null,
      lastTurn: state.lastTurn ? { ...state.lastTurn } : null,
      source: state.resolved ? state.resolved.source : null,
      observedAtMs: state.resolved ? state.resolved.observedAtMs : 0,
    };
  }

  function forget(sessionId) {
    ledgerStates.delete(sessionId);
  }

  function observe(sessionId, obs) {
    if (!isPlainObject(obs)) return { changed: false, view: view(sessionId) };

    const { kind, value, source, observedAtMs } = obs;
    if (kind !== 'selected' && kind !== 'resolved' && kind !== 'turn') {
      return { changed: false, view: view(sessionId) };
    }
    if (typeof source !== 'string' || !Object.prototype.hasOwnProperty.call(SOURCE_RANK, source)) {
      return { changed: false, view: view(sessionId) };
    }
    if (!ALLOWED_SOURCES_BY_KIND[kind].includes(source)) {
      return { changed: false, view: view(sessionId) };
    }
    if (typeof value !== 'string' || !value.trim()) {
      return { changed: false, view: view(sessionId) };
    }
    if (typeof observedAtMs !== 'number' || !Number.isFinite(observedAtMs)) {
      return { changed: false, view: view(sessionId) };
    }

    const state = getState(sessionId);
    let changed = false;

    if (kind === 'turn') {
      const norm = normalizeClaudeModelId(value);
      if (!norm) return { changed: false, view: view(sessionId) };

      if (!state.lastTurn || observedAtMs >= state.lastTurn.observedAtMs) {
        const effort = typeof obs.effort === 'string' && obs.effort.trim() ? obs.effort.trim() : null;
        if (!state.lastTurn || state.lastTurn.id !== norm.id || state.lastTurn.observedAtMs !== observedAtMs
          || (state.lastTurn.effort || null) !== effort) {
          changed = true;
        }
        state.lastTurn = { id: norm.id, observedAtMs, effort };
      }

      // A 'transcript:turn' observation also updates `resolved`, ranked at
      // its own class; a bare db:restore seed of lastTurn must not touch resolved.
      if (source === 'transcript:turn') {
        const candidate = { id: norm.id, context1m: norm.context1m, source, observedAtMs };
        if (shouldReplace(state.resolved, source, observedAtMs)) {
          if (!state.resolved || state.resolved.id !== candidate.id || state.resolved.source !== candidate.source
            || state.resolved.observedAtMs !== candidate.observedAtMs || state.resolved.context1m !== candidate.context1m) {
            changed = true;
          }
          state.resolved = candidate;
        }
      }
    } else if (kind === 'resolved') {
      const norm = normalizeClaudeModelId(value);
      if (!norm) return { changed: false, view: view(sessionId) };

      const candidate = { id: norm.id, context1m: norm.context1m, source, observedAtMs };
      if (shouldReplace(state.resolved, source, observedAtMs)) {
        if (!state.resolved || state.resolved.id !== candidate.id || state.resolved.source !== candidate.source
          || state.resolved.observedAtMs !== candidate.observedAtMs || state.resolved.context1m !== candidate.context1m) {
          changed = true;
        }
        state.resolved = candidate;
      }
    } else {
      // kind === 'selected'
      const cls = classifyClaudeSelection(value);
      if (!cls) return { changed: false, view: view(sessionId) };

      const candidate = { value: value.trim(), kind: cls.kind, context1m: cls.context1m, source, observedAtMs };
      if (shouldReplace(state.selected, source, observedAtMs)) {
        if (!state.selected || state.selected.value !== candidate.value || state.selected.source !== candidate.source
          || state.selected.observedAtMs !== candidate.observedAtMs || state.selected.kind !== candidate.kind
          || state.selected.context1m !== candidate.context1m) {
          changed = true;
        }
        state.selected = candidate;
      }
    }

    return { changed, view: view(sessionId) };
  }

  function seedFromDb(sessionId, row) {
    const safeRow = isPlainObject(row) ? row : {};
    const { model_id, model_selected, model_source, model_observed_at, model_last_turn } = safeRow;
    const observedAtMs = Number.isFinite(Number(model_observed_at)) ? Number(model_observed_at) : 0;

    if (model_id) {
      observe(sessionId, { kind: 'resolved', value: String(model_id), source: 'db:restore', observedAtMs });
    }
    if (model_selected) {
      observe(sessionId, { kind: 'selected', value: String(model_selected), source: 'db:restore', observedAtMs });
    }
    if (model_last_turn) {
      observe(sessionId, { kind: 'turn', value: String(model_last_turn), source: 'db:restore', observedAtMs });
    }

    // model_source is recorded for display only; ranking always uses 'db:restore'.
    const state = ledgerStates.get(sessionId);
    if (state && state.resolved && state.resolved.source === 'db:restore' && model_source) {
      state.resolved = { ...state.resolved, dbSource: String(model_source) };
    }

    return view(sessionId);
  }

  return { observe, view, forget, seedFromDb };
}

/** The all-null flat truth shape (no observation yet). */
const EMPTY_CLAUDE_TRUTH = Object.freeze({
  selected: null, resolved: null, context1m: false, lastTurn: null, effort: null,
  source: null, observedAtMs: 0, lastTurnAtMs: 0,
  // The newest REFUSED turn the transcript recorded, as { status, atMs, turnId, requestId },
  // or null. It is carried for the lead-model switch's failure branch only -- it names no model, so no
  // consumer of `resolved`/`selected`/`lastTurn`/`effort` may read it as one.
  lastTurnFailure: null,
});

/**
 * Assemble the flat truth shape from the transcript facts a Claude Code JSONL carries:
 * the identity record is the verbatim "set to" selection, assistant rows are what
 * actually served. An identity that names no served model ('opusplan') still sets `selected`
 * while `resolved` falls back to the last turn.
 *
 * Adds the third fact: `failure` ({ status, atMs, turnId, requestId } | null) is copied
 * verbatim and changes nothing else about the shape.
 */
function truthFromTranscriptFacts(identity, turn, failure = null) {
  const truth = {
    ...EMPTY_CLAUDE_TRUTH,
    lastTurn: turn ? turn.model : null,
    lastTurnAtMs: turn ? (turn.observedAtMs || 0) : 0,
    effort: turn ? (turn.effort || null) : null,
    lastTurnFailure: failure || null,
  };
  const identityNorm = identity ? normalizeClaudeModelId(identity.modelId) : null;
  if (identity) truth.selected = identity.modelId;
  if (identityNorm) {
    truth.resolved = identityNorm.id;
    truth.context1m = identityNorm.context1m;
    truth.source = 'transcript:identity';
    truth.observedAtMs = identity.observedAtMs || 0;
  } else if (turn) {
    truth.resolved = turn.model;
    truth.context1m = !!turn.context1m;
    truth.source = 'transcript:turn';
    truth.observedAtMs = turn.observedAtMs || 0;
  }
  return truth;
}

/** Project a ledger view back into the flat truth shape, per field falling back to `fallback`. */
function viewToTruth(view, fallback = EMPTY_CLAUDE_TRUTH) {
  const resolved = view.resolved || null;
  const selected = view.selected || null;
  const lastTurn = view.lastTurn || null;
  return {
    selected: selected ? selected.value : fallback.selected,
    resolved: resolved ? resolved.id : fallback.resolved,
    context1m: resolved ? !!resolved.context1m : fallback.context1m,
    lastTurn: lastTurn ? lastTurn.id : fallback.lastTurn,
    effort: lastTurn ? (lastTurn.effort || null) : (fallback.effort || null),
    source: resolved ? resolved.source : fallback.source,
    observedAtMs: resolved ? resolved.observedAtMs : fallback.observedAtMs,
    lastTurnAtMs: lastTurn ? lastTurn.observedAtMs : fallback.lastTurnAtMs,
    // The failure provenance is not ledger evidence (the ledger has no slot for it), so it
    // passes straight through from the transcript facts that produced this view.
    lastTurnFailure: fallback.lastTurnFailure || null,
  };
}

/**
 * Feed a transcript-derived truth into `ledger` and return the merged answer. The TURN fact is
 * observed BEFORE the identity fact so the identity record (the higher-ranked source) is what
 * `resolved` ends up naming, matching truthFromTranscriptFacts' own precedence.
 */
function observeTranscriptTruth(ledger, sessionId, truth) {
  if (truth.lastTurn) {
    ledger.observe(sessionId, {
      kind: 'turn', value: truth.lastTurn, effort: truth.effort || null, source: 'transcript:turn', observedAtMs: truth.lastTurnAtMs || 0,
    });
  }
  if (truth.selected) {
    const obs = { value: truth.selected, source: 'transcript:identity', observedAtMs: truth.observedAtMs || 0 };
    ledger.observe(sessionId, { kind: 'selected', ...obs });
    if (truth.source === 'transcript:identity') ledger.observe(sessionId, { kind: 'resolved', ...obs });
  }
  return viewToTruth(ledger.view(sessionId), truth);
}

/** The four live-session/db fields a truth stamps. */
function claudeTruthFields(truth) {
  return {
    model_selected: truth.selected || '',
    model_source: truth.source || '',
    model_observed_at: truth.observedAtMs || 0,
    model_last_turn: truth.lastTurn || '',
    // The reasoning effort the latest served turn ran at, observed from the transcript row only.
    model_effort: truth.effort || '',
  };
}

module.exports = {
  EMPTY_CLAUDE_TRUTH,
  SOURCE_RANK,
  SYNC_INTERVAL_MS,
  normalizeClaudeModelId,
  classifyClaudeSelection,
  createClaudeModelTruth,
  truthFromTranscriptFacts,
  viewToTruth,
  observeTranscriptTruth,
  claudeTruthFields,
};
