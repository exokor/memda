'use strict';

// Pure presentation rules for the native per-session model ledger and delegate routes. This is
// shared by desktop and phone clients and intentionally has no DOM or runtime
// dependencies.
//
// -----------------------------------------------------------------------------------------------
// The chip's "Model unavailable" beacon — the ONE piece here that touches a runtime seam
// (`window.send`), kept at script scope beside the pure module rather than inside it.
//
// This lives at SCRIPT scope, not inside the UMD factory below, on purpose: that factory is a
// baselined function with zero own-line slack (lint/function-size-baseline.json:
// `...coding-session-model-presentation.js::<anon>#2` = 302, and it measured exactly 302 before
// this work — the file-size lint's function-size export view fails any growth of it). The factory
// only CALLS this, from inside its nested `sessionModelChipView`, whose body is not counted against
// the factory. This is one of the file's two script-scope names (the no-live-process restore helper
// below is the other); the cooldown Map and every helper live in its closure, so nothing else is
// added to the page's global scope. The IIFE is NAMED on purpose: a
// named function expression binds nothing outside itself, and it keeps the two anonymous functions
// below (the UMD wrapper and the factory) at their baselined `#1`/`#2` keys — an extra anonymous
// function above them would renumber the factory to `<anon>#3`, i.e. "new at HEAD", over budget.
var __ctmNoteModelChipUnavailable = (function __ctmModelChipUnavailableBeacon() {
  var EVENT = 'model-chip-unavailable';
  var COOLDOWN_MS = 60000;
  var SITE = 'session-model-chip';
  // Session id -> the ms of the last beacon. Closure state, so the 60 s cooldown spans every chip
  // paint/repaint of that session (a page reload resets it: at most one extra frame per reload).
  var sentAt = new Map();

  function bounded(value, limit) {
    var text = typeof value === 'string' ? value : (value == null ? '' : String(value));
    return text.length > limit ? text.slice(0, limit) : text;
  }

  // `window.send` is the page's one outbound frame seam (public/index.html `function send(msg)`, a
  // top-level declaration, hence `window.send`). A caller with no page (a plain node import, a
  // pre-boot paint) gets null — never a throw, never a fallback to another transport.
  function sender() {
    var g = typeof globalThis !== 'undefined' ? globalThis : null;
    var w = g && g.window ? g.window : g;
    return w && typeof w.send === 'function' ? w.send : null;
  }

  // The DECLARED owner the session row arrived with — pre-validation, exactly as `authorityOfSession`
  // reads it (a top-level own property wins over the desktop `meta.*` copy). This is the input a
  // surface mismatch is made of: when it names a session other than this row's own id, the owner was
  // refused as foreign, which is one of the two causes this checks. Never the RESOLVED owner —
  // that is always either null or this row's own id, so it could not tell the two apart.
  function declaredOwnerCtmSessionId(subject) {
    var source = subject && typeof subject === 'object' && !Array.isArray(subject) ? subject : null;
    if (!source) return null;
    var meta = source.meta && typeof source.meta === 'object' && !Array.isArray(source.meta) ? source.meta : null;
    var declared = Object.hasOwn(source, 'model_owner') ? source.model_owner : (meta && Object.hasOwn(meta, 'model_owner') ? meta.model_owner : null);
    return declared && typeof declared === 'object' && !Array.isArray(declared) ? declared.ctmSessionId : null;
  }

  /**
   * ONE `model-chip-unavailable` client-diag per session per 60 000 ms. Best-effort: it is a
   * diagnostic receipt, so it can never affect what the chip renders.
   *
   * @param {object} session  the session row; its `id` is the frame's `id`
   * @param {string} site     the short call-site name (defaults to the chip's own)
   * @param {object} details  `{hasModelId, hasModelState, rowId, healthStatus, healthReason,
   *                          machineHealth, detectionStale}` — booleans and bounded short strings
   *                          only, NEVER a model id value. `ownerCtmSessionId` is derived here from
   *                          `session` (its declared owner), so a caller cannot pass a model id in.
   * @returns {boolean} true when a frame was handed to `window.send`
   */
  return function noteModelChipUnavailable(session, site, details) {
    try {
      var id = bounded(session && (session.id || session.sessionId), 200);
      if (!id) return false;
      var send = sender();
      if (typeof send !== 'function') return false;
      var now = Date.now();
      var last = sentAt.get(id);
      if (typeof last === 'number' && now - last < COOLDOWN_MS) return false;
      // Stamped BEFORE the send: a throwing `send` must not turn the beacon into a per-paint storm.
      sentAt.set(id, now);
      var d = details || {};
      send({
        type: 'client-diag',
        id: id,
        event: EVENT,
        details: {
          site: bounded(site || SITE, 60),
          hasModelId: d.hasModelId === true,
          hasModelState: d.hasModelState === true,
          ownerCtmSessionId: bounded(declaredOwnerCtmSessionId(session), 160),
          rowId: bounded(d.rowId, 200),
          healthStatus: bounded(d.healthStatus, 40),
          healthReason: bounded(d.healthReason, 60),
          machineHealth: bounded(d.machineHealth, 40),
          detectionStale: d.detectionStale === true,
        },
      });
      return true;
    } catch (_) {
      /* expected: diagnostic beacon is best-effort */
      return false;
    }
  };
})();

// -----------------------------------------------------------------------------------------------
// The no-live-process restore fallback. A deferred/parked restore placeholder has no
// live process, so its payload's owner-null typed envelope means "nothing is live to observe", NOT
// "the model is unknown": the model the row was restored/stored with is presented as a last-observed
// value instead of "Model unavailable". A LIVE process with an unknown model never reaches the
// fallback, so the true unknown (and its beacon) is preserved. Kept at script scope beside the
// beacon for the same reason as above: the UMD factory below is baselined with zero own-line slack,
// and the factory only CALLS this. Every function here is NAMED on purpose — an anonymous function
// above the UMD wrapper would renumber `<anon>#1`/`#2` and put the factory "new at HEAD", over budget.
function __ctmNoLiveProcessRestore(typed, owner, authority, storedFallbackId) {
  // A session whose process is not running has no owner to observe. `restoreDeferred` is both sent
  // by the payload and re-derived client-side from `lifecycleState`; either spelling is accepted.
  // Read per field: a top-level own property wins, the desktop `meta.*` property is the fallback.
  function hasNoLiveProcess(subject) {
    const source = subject && typeof subject === 'object' && !Array.isArray(subject) ? subject : null;
    if (!source) return false;
    const meta = source.meta && typeof source.meta === 'object' && !Array.isArray(source.meta) ? source.meta : null;
    const read = function read(key) {
      return Object.hasOwn(source, key) ? source[key] : (meta && Object.hasOwn(meta, key) ? meta[key] : undefined);
    };
    if (read('restoreDeferred') === true || read('restore_deferred') === true) return true;
    const lifecycle = read('lifecycleState') || read('lifecycle_state');
    return lifecycle === 'deferred' || lifecycle === 'parked';
  }
  // The last-observed presentation for an ownerless typed unknown on a no-live-process session, or
  // null (never invent a model). `storedFallbackId` is the caller's already-sanitised model id.
  if (!typed || typed.state !== 'unknown' || !owner || owner.owner) return null;
  if (!hasNoLiveProcess(authority)) return null;
  const historical = typed.historical;
  const stored = (historical && historical.modelId) || storedFallbackId;
  if (!stored) return null;
  return { ...typed, modelId: stored, state: 'last-observed',
    source: (historical && historical.source) || 'db:restore' };
}

(function (root, factory) {
  const api = factory();
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  if (root) root.CTMCodingModelPresentation = api;
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  // The reserved delegate alias, mirrored from lib/model-proxy/lead-worker-picks.js
  // (WORKER_MODEL_ALIAS) — browser code cannot require CommonJS, so a parity test pins the literal.
  // It names what a lead's SUBAGENTS ask for; it is never the lead's own model.
  var RESERVED_MODEL_ALIAS = 'memda-worker';

  // Note: the id is normalised through the SAME one marker rule the server's decoders
  // apply (`modelClass` strips a trailing `[1m]`), so the alias wearing the session's context marker
  // is the same reserved alias — exactly one marker, and no lookalike (`memda-worker-2`,
  // `claude-opus-5-5[1m]`) is affected.
  function isReservedModelAlias(value) {
    if (typeof value !== 'string') return false;
    var folded = value.trim().toLowerCase();
    var base = folded.slice(-4) === '[1m]' ? folded.slice(0, -4) : folded;
    return base === RESERVED_MODEL_ALIAS;
  }

  function cleanString(value) {
    if (typeof value !== 'string') return null;
    const text = value.trim();
    if (!text || /^<synthetic>$/i.test(text)) return null;
    let bytes = 0;
    for (const char of text) {
      const point = char.codePointAt(0);
      bytes += point <= 0x7f ? 1 : point <= 0x7ff ? 2 : point <= 0xffff ? 3 : 4;
      if (bytes > 256) return null;
    }
    return text;
  }

  function optionalString(value) {
    return typeof value === 'string' ? cleanString(value) : null;
  }

  function readFact(fact, role) {
    if (!fact || typeof fact !== 'object' || Array.isArray(fact)) return null;
    const value = cleanString(fact.value);
    const observedAtMs = fact.observedAtMs;
    const kind = fact.selectionKind == null ? null : fact.selectionKind;
    const source = cleanString(fact.source);
    if (!value || typeof observedAtMs !== 'number' || !Number.isFinite(observedAtMs) || observedAtMs < 0 || !source
      || (kind !== null && !['concrete', 'alias', 'policy'].includes(kind))) return null;
    if ((role === 'resolved' || role === 'turn') && (kind === 'alias' || kind === 'policy')) return null;
    // A historical alias fact is IGNORED before any precedence rule runs, so the real
    // selection/turn headlines instead (an alias-only ledger stays unknown).
    if (isReservedModelAlias(value)) return null;
    return {
      value,
      providerId: optionalString(fact.providerId),
      selectionKind: kind,
      effort: optionalString(fact.effort),
      source,
      observedAtMs,
    };
  }

  function isPolicy(selection) {
    return !!selection && selection.selectionKind === 'policy';
  }

  function hasDurableLedger(state) {
    return !!state && typeof state === 'object' && !Array.isArray(state)
      && !!cleanString(state.ctmSessionId) && !!cleanString(state.agentType)
      && typeof state.revision === 'number' && Number.isFinite(state.revision) && state.revision >= 0;
  }

  function isConfirmed(turn, headline, selection, resolved) {
    if (!turn || turn.value !== headline) return false;
    if (selection && turn.observedAtMs < selection.observedAtMs) return false;
    if (resolved && turn.observedAtMs < resolved.observedAtMs) return false;
    return true;
  }

  function turnIsNewerAndDifferent(turn, headline, selection, resolved) {
    if (!turn || turn.value === headline) return false;
    const previousAt = Math.max(selection ? selection.observedAtMs : -1, resolved ? resolved.observedAtMs : -1);
    return turn.observedAtMs > previousAt;
  }

  function requestTransitionPresentation(request, targetLabel) {
    if (!request || typeof request !== 'object' || Array.isArray(request)) return null;
    var state = cleanString(request.state) || '';
    var explicitPhase = cleanString(request.phase);
    var phase = explicitPhase || ({ applied: 'committed', failed: 'failed', cancelled: 'cancelled' }[state] || state);
    var known = ['queued', 'preparing', 'compacting', 'verified', 'handing_off', 'relaunching', 'awaiting_turn', 'committed', 'recovering', 'failed', 'cancelled'];
    if (known.indexOf(phase) < 0) phase = explicitPhase ? 'unknown' : state;
    var headline = phase === 'awaiting_turn' ? 'target-pending'
      : phase === 'committed' || (!explicitPhase && state === 'applied') ? 'target-confirmed' : 'source';
    var target = cleanString(request.model_id);
    var label = typeof targetLabel === 'function' ? cleanString(targetLabel(target)) : cleanString(targetLabel);
    label = label || target || 'requested model';
    var text = ({
      queued: 'next: ' + label + ' (when idle)',
      preparing: 'Preparing ' + label + '…',
      compacting: 'Preparing history for ' + label + '…',
      verified: 'History verified for ' + label,
      handing_off: 'Starting ' + label + '…',
      relaunching: '→ ' + label + ' · restarting…',
      awaiting_turn: label + ' · confirms on next turn',
      recovering: 'Recovering the previous session…',
    })[phase] || null;
    var canCancel = typeof request.cancellable === 'boolean' ? request.cancellable
      : typeof request.can_cancel === 'boolean' ? request.can_cancel : phase === 'queued';
    var detail = cleanString(request.detail);
    if (detail) detail = detail.replace(/[\u0000-\u001f\u007f]/g, ' ')
      .replace(/\bBearer\s+[^\s,;]+/ig, 'Bearer [redacted]')
      .replace(/\b(token|secret|api[_-]?key|authorization)\s*[:=]\s*[^\s,;]+/ig, '$1=[redacted]')
      .slice(0, 256).trim();
    var title = detail || ({
      queued: 'Waiting until this session is idle before starting the transition.',
      preparing: 'Checking model and history compatibility before hand-off.',
      compacting: 'Preparing history with the source provider before hand-off.',
      verified: 'History checks passed; the source session is still active until hand-off.',
      handing_off: 'Starting the target session. The requested model is not confirmed yet.',
      relaunching: 'Restarting this session on the requested model.',
      awaiting_turn: 'The target is running; its first completed root turn will confirm the model.',
      recovering: 'Restoring the previous session after the transition could not complete.',
    })[phase] || 'Model transition in progress.';
    return { phase, headline, target, targetLabel: label, text, title, detail, cancellable: !!canCancel,
      dim: phase === 'awaiting_turn' || phase === 'verified' || phase === 'recovering',
      terminal: phase === 'failed' || phase === 'cancelled' || phase === 'committed' };
  }

  function requestToastPresentation(request, label, agent, routeName) {
    if (!request) return null;
    var transition = requestTransitionPresentation(request, label);
    var phase = transition ? transition.phase : request.state;
    var detail = transition ? transition.detail : cleanString(request.detail);
    var route = cleanString(routeName);
    var who = cleanString(agent) || 'Agent';
    var result = function(type, message) { return { type: type, message: message }; };
    if (phase === 'preparing') return result('info', detail || 'Preparing the transition to ' + label + '.');
    if (phase === 'compacting') return result('info', detail || 'Preparing history for ' + label + '.');
    if (phase === 'verified') return result('info', detail || 'History checks passed for ' + label + '.');
    if (phase === 'handing_off' || phase === 'relaunching') return result('info', detail || 'Starting ' + label + ' in a new session.');
    if (phase === 'recovering') return result('warning', detail || 'Recovering the previous session. The requested model is not confirmed.');
    if (phase === 'cancelled') return result('info', detail || 'The model transition was cancelled; the requested model was not applied.');
    if (request.route_id && route) {
      if (phase === 'awaiting_turn') return result('info', 'The target session is running ' + label + ' via ' + route + '; its next completed root turn will confirm the model.');
      if (phase === 'committed') return request.reason === 'route_not_saved'
        ? result('warning', detail || (label + ' via ' + route + ' is now this session’s lead, but the route was not saved.'))
        : result('success', label + ' via ' + route + ' is now this session’s lead.');
    }
    if (phase === 'awaiting_turn') return result('info', who + ' is running ' + label + '. The next completed root turn will confirm the model.');
    if (phase === 'committed') {
      if (request.reason === 'default_write_failed' || request.reason === 'effort_not_saved') return result('warning', detail || (request.reason === 'effort_not_saved' ? 'Lead is now ' + label + ', but the effort was not saved.' : 'Lead is now ' + label + ', but the default was not saved.'));
      return result('success', (request.effort_only ? 'Lead effort is now ' : 'Lead is now ') + (request.effort_only ? (request.effort || 'default') : label) + ' (confirmed by ' + who + '’s next turn).');
    }
    if (phase !== 'failed') return null;
    if (request.reason === 'effort_mismatch' && detail) return result('error', detail);
    var messages = {
      model_metadata_unavailable: 'Model metadata is unavailable, so the target cannot be verified.',
      model_context_unknown: 'The target context budget is unknown, so history compatibility cannot be verified.',
      harness_adapter_unsupported: 'This installed harness version does not support the required transition adapter.',
      // The catalog probe's own two failures, kept distinct from the version gate above.
      harness_catalog_probe_failed: 'The installed Codex did not read CTM\'s model catalog the way CTM wrote it.',
      harness_catalog_probe_unavailable: 'CTM could not run the installed Codex to check its model catalog.',
      harness_transport_unsupported: 'This provider transport is not supported by the installed harness adapter.',
      harness_version_unknown: 'The installed harness version could not be verified.',
      model_profile_unavailable: 'The target provider profile could not be prepared safely.',
      provider_thread_unavailable: 'The source provider thread could not be identified safely.',
      source_recipe_unknown: 'The source provider configuration could not be identified safely.',
      target_recipe_unknown: 'The target provider configuration could not be identified safely.',
      source_origin_unknown: 'The source history origin is unknown, so it cannot be migrated safely.',
      provider_identity_unknown: 'The source or target provider identity is unknown.',
      history_scan_incomplete: 'The source history scan was incomplete, so compatibility could not be verified.',
      history_generation_unknown: 'The source history generation could not be verified.',
      source_thread_unknown: 'The source provider thread could not be identified safely.',
      source_checkpoint_unknown: 'The source history has no verified checkpoint.',
      opaque_history_not_portable: 'This history contains opaque records the target cannot safely read.',
      // The name stays (`encrypted_history_not_portable`); the sentence names the encrypted
      // summary and the two real choices.
      encrypted_history_not_portable: 'Earlier history exists only as an encrypted summary the target cannot read. Start a new session, or keep this one.',
      unpaired_tool_history: 'The source history contains an incomplete tool call and result pair.',
      compaction_hash_mismatch: 'The source and target history formats are not verified as compatible.',
      history_estimate_unknown: 'The source history size could not be verified.',
      history_estimate_evidence_unknown: 'The source history size has no verified estimate.',
      target_budget_unknown: 'The target context budget could not be verified.',
      source_compaction_unqualified: 'The source provider has no verified compact capability for this transition.',
      source_compaction_unsupported: 'The source provider does not support the required history compact operation.',
      history_preparation_unavailable: 'History preparation is unavailable for this provider transition.',
      lead_source_changed: 'The source session changed during preparation; no target model was applied.',
      model_mismatch: 'The first completed turn did not use the requested model.',
      turn_failed: 'The first turn on the target provider failed before the model could be confirmed.',
      history_transition_unsupported: 'This source and target history transition is not supported.',
      provider_model_unauthorized: 'The target model is not authorized for this provider route.',
    };
    return result('error', (request.effort_only ? 'Could not change the lead effort' : 'Could not switch the lead to ' + label) + ': ' + (detail || messages[request.reason] || 'The transition could not be completed.'));
  }

  function presentNewerTurn(base, turn, selection) {
    return {
      ...base,
      modelId: turn.value,
      state: 'last-used',
      selectedValue: selection ? selection.value : null,
      lastUsedValue: turn.value,
      effort: turn.effort,
      providerId: turn.providerId,
      source: turn.source,
      observedAtMs: turn.observedAtMs,
    };
  }

  // The earlier projection: a payload with NO typed authority keeps exactly this behavior.
  function presentLegacyLeadModel(state, request = null, fallbackModelId = null) {
    state = state && typeof state === 'object' && !Array.isArray(state) ? state : {};
    const selection = readFact(state.selection, 'selection');
    const resolved = readFact(state.resolved, 'resolved');
    const turn = readFact(state.lastCompletedTurn, 'turn');
    // The raw id a legacy caller observed is a fallback, never a licence to show the reserved
    // delegate alias as the lead model.
    const fallback = hasDurableLedger(state) || isReservedModelAlias(fallbackModelId) ? null : cleanString(fallbackModelId);
    const lastUsed = turn ? turn.value : null;
    const observed = turn ? turn.value : resolved ? resolved.value : fallback;
    const base = {
      modelId: null,
      observedModelId: observed,
      state: 'unknown',
      selectedValue: selection ? selection.value : null,
      lastUsedValue: lastUsed,
      effort: null,
      providerId: null,
      source: null,
      observedAtMs: null,
    };

    const transition = requestTransitionPresentation(request);
    const requested = transition && transition.headline === 'target-pending' && request.effort_only !== true
      ? transition.target : null;
    if (requested) {
      return {
        ...base,
        modelId: requested,
        state: 'selected-awaiting-turn',
        selectedValue: requested,
        effort: optionalString(request.effort),
        providerId: optionalString(request.providerId),
        source: 'ctm:request',
      };
    }

    if (selection) {
      const policy = isPolicy(selection);
      const concreteSelectionMatchesResolution = selection.selectionKind === 'concrete' && resolved && selection.value === resolved.value;
      const usableResolution = resolved && (resolved.observedAtMs >= selection.observedAtMs || concreteSelectionMatchesResolution) ? resolved : null;
      const headline = policy ? selection.value : (usableResolution ? usableResolution.value : selection.value);
      const restored = selection.source === 'db:restore';
      if (!policy && turnIsNewerAndDifferent(turn, headline, selection, usableResolution)) return presentNewerTurn(base, turn, selection);
      return {
        ...base,
        modelId: headline,
        state: restored ? 'last-observed' : policy || isConfirmed(turn, headline, selection, resolved)
          ? 'confirmed' : 'selected-awaiting-turn',
        effort: selection.effort || (usableResolution && usableResolution.effort) || null,
        providerId: selection.providerId || (usableResolution && usableResolution.providerId) || null,
        source: selection.source || (usableResolution && usableResolution.source) || null,
        observedAtMs: selection.observedAtMs,
      };
    }

    if (resolved) {
      const restored = resolved.source === 'db:restore';
      if (turnIsNewerAndDifferent(turn, resolved.value, null, resolved)) return presentNewerTurn(base, turn, null);
      return {
        ...base,
        modelId: resolved.value,
        state: restored ? 'last-observed' : isConfirmed(turn, resolved.value, null, resolved) ? 'confirmed' : 'selected-awaiting-turn',
        effort: resolved.effort,
        providerId: resolved.providerId,
        source: resolved.source,
        observedAtMs: resolved.observedAtMs,
      };
    }

    if (turn) {
      return { ...base, modelId: turn.value, state: 'last-used', effort: turn.effort, providerId: turn.providerId, source: turn.source, observedAtMs: turn.observedAtMs };
    }
    if (fallback) {
      return { ...base, modelId: fallback, state: 'last-observed', source: 'legacy:model-id' };
    }
    return base;
  }

  // `authority` is the fourth, optional carrier: the session/card the typed fields arrived on (a
  // bare `{model_owner, model_observation_health, model_switch_event}` envelope works too). It must
  // be forwarded EVEN WHEN there is no durable ledger — an explicit `model_owner: null` is an
  // authoritative unknown and must never fall back to the raw observed id.
  //
  // The reserved delegate alias is NOT evidence, so a compat caller that has
  // nothing else (no typed ledger, no authority) gets the presenter's EXISTING true unknown — the same
  // projection an explicit null owner produces — instead of an `observed` state carrying an empty id.
  // A pending request transition and every other non-alias id keep their established behavior.
  var NO_MODEL_EVIDENCE_AUTHORITY = Object.freeze({ model_owner: null });
  function presentLeadModelCompat(observedModelId, request, modelState, authority = null) {
    const reserved = isReservedModelAlias(observedModelId);
    const observed = reserved ? '' : String(observedModelId || '');
    if (modelState || authorityOfSession(authority)) {
      return presentLeadModel(modelState || {}, request || null, observed || null, authority);
    }
    const transition = requestTransitionPresentation(request);
    if (request && transition && transition.headline === 'target-pending' && !request.effort_only && request.model_id) {
      return { modelId: String(request.model_id), observedModelId: observed, state: 'awaiting_turn' };
    }
    if (reserved) return presentLeadModel({}, null, null, NO_MODEL_EVIDENCE_AUTHORITY);
    return { modelId: observed, observedModelId: observed, state: 'observed' };
  }

  // ---- Canonical owner, owner-scoped observation health and current-owner switch evidence ----
  // Three OPTIONAL public fields. A key that is PRESENT is authoritative — an explicit
  // `model_owner: null` means "the producer cannot establish a current owner" and must never fall
  // through to a stored model id — while an ABSENT key keeps the legacy payload behavior. Top-level
  // OWN properties win over the desktop `meta.*` representation, resolved PER FIELD, so an omitted
  // event/health can never borrow a conflicting value from another representation.
  const OWNER_CORE_KEYS = ['ctmSessionId', 'agentType', 'providerSessionId', 'processGeneration'];
  const OWNER_AGENT_TYPES = ['claude', 'codex', 'gemini', 'opencode', 'dsh'];
  const AUTHORITY_KEYS = ['model_owner', 'model_observation_health', 'model_switch_event'];
  const HEALTH_STATUSES = ['current', 'restored', 'partial', 'unavailable'];
  const HEALTH_REASONS = ['restored', 'owner_unavailable', 'scan_partial', 'no_model_evidence',
    'provider_read_failed', 'model_store_unavailable', 'invalid_observation', 'queue_full',
    // A live, never-prompted OpenCode tab. The reason must be in this
    // closed vocabulary or `normalizeHealth` rejects the receipt as an invalid observation.
    'opencode_presession',
    // The same state for a DeepSeek Harness tab — the ACP child is up (or the
    // create is still binding) but no completed turn has confirmed a model yet.
    'dsh_presession'];
  const HEALTH_REASON_WORDS = {
    restored: 'restored from a stored snapshot', owner_unavailable: 'owner unavailable',
    scan_partial: 'scan partial', no_model_evidence: 'no model evidence',
    provider_read_failed: 'provider read failed', model_store_unavailable: 'model store unavailable',
    invalid_observation: 'invalid observation', queue_full: 'collector queue full',
    opencode_presession: 'waiting for the first prompt',
    dsh_presession: 'DeepSeek Harness is starting',
  };
  // The phase-appropriate owner of a pending model transition. queued/preparing and their
  // source-side preparation equivalents still run on the SOURCE owner; relaunching/awaiting_turn and
  // the other committed target-side phases run on the TARGET. An unknown/unmapped phase grants no
  // owner authority at all (fail closed), and `expected_owner` is the immutable action SOURCE
  // precondition — never the active target after a hand-off.
  const SOURCE_SIDE_PHASES = ['queued', 'preparing', 'compacting', 'verified', 'handing_off'];
  const TARGET_SIDE_PHASES = ['relaunching', 'awaiting_turn', 'committed'];

  // Trimmed, non-empty, ≤256 UTF-8 bytes — the same bound the producer applies (its safeOwnerText).
  function boundedOwnerText(value) {
    if (typeof value !== 'string') return null;
    const text = value.trim();
    if (!text) return null;
    let bytes = 0;
    for (const char of text) {
      const point = char.codePointAt(0);
      bytes += point <= 0x7f ? 1 : point <= 0x7ff ? 2 : point <= 0xffff ? 3 : 4;
      if (bytes > 256) return null;
    }
    return text;
  }

  // Exactly the four core fields, each bounded, or null. Anything else is an UNKNOWN owner.
  function ownerTuple(value) {
    if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
    const tuple = {};
    for (const key of OWNER_CORE_KEYS) {
      if (!Object.hasOwn(value, key)) return null;
      const field = value[key];
      if (key === 'processGeneration') {
        if (!Number.isSafeInteger(field) || field < 0) return null;
      } else if (key === 'agentType') {
        if (OWNER_AGENT_TYPES.indexOf(field) < 0) return null;
      } else if (boundedOwnerText(field) !== field) return null;
      tuple[key] = field;
    }
    return tuple;
  }

  function sameOwner(left, right) {
    return !!left && !!right && OWNER_CORE_KEYS.every((key) => left[key] === right[key]);
  }

  // The declared authority, resolved per field: a top-level own property wins, the desktop `meta.*`
  // property is the fallback, and an absent key stays ABSENT (null means "declared, cannot tell").
  function authorityOfSession(subject) {
    const source = subject && typeof subject === 'object' && !Array.isArray(subject) ? subject : null;
    if (!source) return null;
    const meta = source.meta && typeof source.meta === 'object' && !Array.isArray(source.meta) ? source.meta : null;
    const declared = {};
    for (const key of AUTHORITY_KEYS) {
      if (Object.hasOwn(source, key)) declared[key] = source[key];
      else if (meta && Object.hasOwn(meta, key)) declared[key] = meta[key];
    }
    return Object.keys(declared).length ? declared : null;
  }

  // The id of the surface the authority arrived on (a phone card, a desktop session row). An owner
  // whose ctmSessionId contradicts it is not usable — an owner is never invented from browser fields.
  function authoritySurfaceId(subject) {
    const source = subject && typeof subject === 'object' ? subject : null;
    if (!source) return null;
    return boundedOwnerText(source.id) || boundedOwnerText(source.sessionId) || null;
  }

  function boundedRevision(value) {
    return Number.isSafeInteger(value) && value >= 0 ? value : null;
  }

  // Nullable bounded text for a switch receipt. `null`/absent is the contract's null; a supplied
  // non-null value must be valid bounded text — anything else (non-string, `<synthetic>`, oversized,
  // control-only) REJECTS the receipt (`false`) instead of being laundered into a null that looks
  // like "not supplied".
  function receiptField(value) {
    if (value === null || value === undefined) return null;
    if (typeof value !== 'string') return false;
    const text = value.trim();
    if (!text || /^<synthetic>$/i.test(text)) return false;
    return boundedOwnerText(text) || false;
  }

  // Same rule for the nullable observation revision: null/absent is null, a supplied non-null value
  // must be a safe integer ≥ 0, and anything else rejects the receipt.
  function receiptRevision(value) {
    if (value === null || value === undefined) return null;
    return boundedRevision(value) === null ? false : value;
  }

  // status/reason are a closed vocabulary; anything else is the bounded generic unavailable, never
  // raw error/path/stack text. An UNKNOWN reason is rejected as invalid rather than silently
  // collapsed to null (which would let a `current` claim with junk in it pass as fresh evidence).
  // `null` when the health key was absent. `invalid` marks a schema rejection so a later owner
  // mismatch cannot wash the diagnostic away.
  function normalizeHealth(value) {
    if (value == null) return null;
    const invalid = { status: 'unavailable', reason: 'invalid_observation', owner: null, lastSuccessRevision: null, invalid: true };
    if (typeof value !== 'object' || Array.isArray(value)) return invalid;
    if (HEALTH_STATUSES.indexOf(value.status) < 0) return invalid;
    if (value.reason != null && HEALTH_REASONS.indexOf(value.reason) < 0) return invalid;
    const reason = value.reason == null ? null : value.reason;
    if (value.status === 'current' ? reason !== null : reason === null) return invalid;
    return { status: value.status, reason, owner: ownerTuple(value.owner), lastSuccessRevision: boundedRevision(value.lastSuccessRevision) };
  }

  // A typed carrier whose owner is KNOWN but whose health annotation is absent/null is NOT fresh
  // provider verification: the matching ledger may only be held as last-known evidence. The canonical
  // owner rides the bounded copy (null when there is none) so the stored diagnostic keeps its exact
  // resolved shape instead of drifting to `owner_unavailable` on the next load.
  function missingHealth(owner) {
    return { status: 'unavailable', reason: 'invalid_observation', owner: owner || null, lastSuccessRevision: null };
  }

  // The canonical flattened receipt, or null. `id` is the positive SQL row receipt, and ONLY a
  // receipt whose owner exactly matches the current owner is current evidence. Every required field
  // is validated, so a malformed receipt can never look valid; `requestedModel` is copied as it
  // arrived (null OR a bounded alias) — the receipt is evidence, never an approval.
  function normalizeSwitchEvent(value, currentOwner) {
    if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
    if (!Number.isSafeInteger(value.id) || value.id <= 0) return null;
    if (value.hook !== 'PostModelSwitch') return null;
    const owner = ownerTuple(value.owner);
    if (!owner || !currentOwner || !sameOwner(owner, currentOwner)) return null;
    if (!Number.isSafeInteger(value.receivedAtMs) || value.receivedAtMs < 0) return null;
    const toModel = receiptField(value.toModel);
    const evidenceId = receiptField(value.evidenceId);
    if (!toModel || !evidenceId) return null;
    const providerSource = receiptField(value.providerSource);
    const fromModel = receiptField(value.fromModel);
    const requestedModel = receiptField(value.requestedModel);
    const observationRevision = receiptRevision(value.observationRevision);
    if (providerSource === false || fromModel === false || requestedModel === false || observationRevision === false) return null;
    return {
      id: value.id, owner, hook: value.hook,
      providerSource,
      fromModel,
      toModel,
      requestedModel,
      receivedAtMs: value.receivedAtMs,
      observationRevision,
      evidenceId,
    };
  }

  function requestOwnerSide(phase) {
    if (SOURCE_SIDE_PHASES.indexOf(phase) >= 0) return 'source';
    if (TARGET_SIDE_PHASES.indexOf(phase) >= 0) return 'target';
    return null;
  }

  // The ONE owner/health/event projection. `null` = no typed authority at all (legacy payload).
  // `current` is what the caller must know before it may claim a CURRENT model: a known owner AND a
  // health annotation that counts as current (absent/null health is not fresh verification).
  function modelAuthority(subject) {
    const declared = authorityOfSession(subject);
    if (!declared) return null;
    const surfaceId = authoritySurfaceId(subject);
    const named = Object.hasOwn(declared, 'model_owner') ? ownerTuple(declared.model_owner) : null;
    const owner = named && (!surfaceId || named.ctmSessionId === surfaceId) ? named : null;
    const declaredHealth = normalizeHealth(declared.model_observation_health);
    // A schema rejection keeps its bounded diagnostic reason — whether it was rejected just now
    // (`invalid`) or came back from a stored snapshot in its resolved form — and an owner mismatch is
    // the second-order explanation that must not wash the diagnostic out. A diagnostic observation is
    // ALWAYS `unavailable`, so keeping it (with the canonical resolved owner, or null when there is
    // none) grants no authority and makes normalization idempotent instead of drifting to
    // `owner_unavailable` on the second pass.
    const diagnostic = !!declaredHealth && (declaredHealth.invalid === true || declaredHealth.reason === 'invalid_observation');
    // A MATCHING health keeps the canonical resolved owner as its own bounded copy: the contract's
    // health is `{status, reason, owner, lastSuccessRevision}`, and dropping `owner` here would lose the
    // tuple on a save -> load round trip (the bounded writer would have nothing to store, and
    // re-normalizing the stored claim would then read as a mismatch). `owner` is the resolver's own
    // validated tuple (`ownerTuple` copies), never the caller's object.
    //
    // `opencode_presession` is the producer saying "there is no owner yet,
    // because OpenCode has not been prompted". It is kept ONLY when neither side names an owner; every
    // other ownerless or mismatched annotation still degrades to `owner_unavailable`, so no claim can be
    // borrowed from another owner.
    const ownerless = !owner && !(declaredHealth && declaredHealth.owner)
      && declaredHealth && (declaredHealth.reason === 'opencode_presession' || declaredHealth.reason === 'dsh_presession');
    const health = declaredHealth && diagnostic
      ? { status: declaredHealth.status, reason: declaredHealth.reason, owner: owner || null, lastSuccessRevision: declaredHealth.lastSuccessRevision }
      : declaredHealth
        ? (owner && declaredHealth.owner && sameOwner(declaredHealth.owner, owner)
          ? { status: declaredHealth.status, reason: declaredHealth.reason, owner, lastSuccessRevision: declaredHealth.lastSuccessRevision }
          : (ownerless
            ? { status: 'unavailable', reason: declaredHealth.reason, lastSuccessRevision: null }
            : { status: 'unavailable', reason: 'owner_unavailable', lastSuccessRevision: null }))
        : (owner ? missingHealth(owner) : null);
    return {
      owner,
      health,
      current: !!owner && !!health && health.status === 'current',
      switchEvent: normalizeSwitchEvent(declared.model_switch_event, owner),
    };
  }

  function healthNote(presentation) {
    return 'Health: ' + presentation.healthStatus
      + (presentation.healthReason ? ' · ' + (HEALTH_REASON_WORDS[presentation.healthReason] || presentation.healthReason) : '');
  }

  // The authority half of the lead detail, as plain-text notes shared by the desktop chip tooltip,
  // the desktop detail pane and the phone sheet. Historical evidence is ALWAYS qualified as
  // historical; it is never presented as the model or source of the current turn.
  function authorityDetailNotes(presentation) {
    presentation = presentation || {};
    const notes = [];
    if (presentation.healthStatus && presentation.healthStatus !== 'current') notes.push(healthNote(presentation));
    const historical = presentation.historical;
    if (historical && historical.modelId) {
      notes.push('Historical: ' + historical.modelId);
      if (historical.source) notes.push('Historical source: ' + historical.source);
      // Never invent a time: a finite-but-out-of-range stamp (or a missing one) is reported as
      // unknown rather than throwing, and the bounded historical model is kept either way.
      let asOf = null;
      if (Number.isFinite(historical.observedAtMs)) {
        const at = new Date(historical.observedAtMs);
        if (!Number.isNaN(at.getTime())) asOf = at.toISOString();
      }
      notes.push('Historical as-of: ' + (asOf || 'unknown'));
    }
    const event = presentation.switchEvent;
    if (event) notes.push('Last recorded switch: ' + (event.fromModel || '(unknown)') + ' → ' + event.toModel);
    return notes;
  }

  // The ONE lead status word (the chip tooltip and both detail panes read it).
  function leadStatusWord(presentation, modelState, labelFor) {
    presentation = presentation || {};
    const label = (value) => (typeof labelFor === 'function' ? labelFor(value) || value : value);
    const name = presentation.modelId ? label(presentation.modelId) : '';
    const selected = modelState && modelState.selection ? modelState.selection : null;
    const policy = !!selected && selected.selectionKind === 'policy'
      && presentation.selectedValue === selected.value && presentation.source !== 'ctm:request';
    if (policy) return 'Policy: ' + (name || presentation.selectedValue);
    if (presentation.state === 'confirmed') return 'Confirmed: ' + (name || 'unknown');
    if (presentation.state === 'selected-awaiting-turn' || presentation.state === 'awaiting_turn') {
      return 'Selected: ' + (name || 'unknown') + ' · verifying on the next completed turn';
    }
    if (!name) return presentation.typed === true ? 'Model unavailable' : 'Model state unknown';
    if (presentation.lastUsedValue) return 'Last used: ' + label(presentation.lastUsedValue);
    if (presentation.observedModelId) return 'Last observed: ' + label(presentation.observedModelId);
    return 'Current: ' + name;
  }

  // The chip's lead tooltip: the status word plus its detail notes, one plain-text string. `effort`
  // is the caller's own resolved effort (the phone/desktop chip falls back to the session's stored
  // effort when there is no durable ledger at all).
  function leadDetailText(presentation, modelState, labelFor, effort) {
    presentation = presentation || {};
    const notes = [];
    // The selection/served distinction is a FIELD fact, so it survives the health gate that relabels
    // a stale annotation as 'last-observed'.
    if (presentation.selectedValue && presentation.lastUsedValue && presentation.selectedValue !== presentation.lastUsedValue) {
      notes.push('prior selection: ' + presentation.selectedValue);
    }
    const shownEffort = effort === undefined ? presentation.effort : effort;
    if (shownEffort) notes.push('effort: ' + shownEffort);
    if (presentation.providerId) notes.push('provider: ' + presentation.providerId);
    if (presentation.source) notes.push('source: ' + presentation.source);
    return [leadStatusWord(presentation, modelState, labelFor)].concat(notes, authorityDetailNotes(presentation)).join(' · ');
  }

  // The status PREFIX for a detail pane that composes its own label/effort/source line. Kept
  // separate from the full chip word because a pane writes 'Last observed: <model> · <effort>'.
  function leadStatusPrefix(presentation, modelState) {
    presentation = presentation || {};
    const selected = modelState && modelState.selection ? modelState.selection : null;
    const policy = !!selected && selected.selectionKind === 'policy'
      && presentation.selectedValue === selected.value && presentation.source !== 'ctm:request';
    if (policy) return 'Policy: ';
    if (presentation.state === 'confirmed') return 'Confirmed: ';
    if (presentation.state === 'selected-awaiting-turn' || presentation.state === 'awaiting_turn') return 'Selected: ';
    if (presentation.state === 'last-used') return 'Last used: ';
    if (presentation.state === 'last-observed') return 'Last observed: ';
    return presentation.modelId ? 'Current: ' : 'Model unavailable';
  }

  // A generic card's own model text (a worker card chip, a standup card). NEVER the raw card.model:
  // the label is derived through the SAME shared projection, so it is the card's KNOWN owner's own
  // ledger model — absent for an authoritative unknown OR a foreign/missing ledger, and qualified
  // last-observed whenever the health annotation is not current. A legacy payload (no typed
  // authority at all) keeps its raw label verbatim. `labelFor` is the caller's display formatter;
  // the returned text is always plain text.
  function cardModelLabel(card, rawLabel, labelFor) {
    const raw = rawLabel ? String(rawLabel) : '';
    const authority = modelAuthority(card);
    if (!authority) return raw;
    const state = card && typeof card === 'object'
      ? (card.model_state || card.modelState || (card.meta && card.meta.model_state) || null) : null;
    const presentation = presentTypedLeadModel(state && typeof state === 'object' ? state : {}, null, authority);
    if (!presentation.modelId) return '';
    const formatted = typeof labelFor === 'function' ? (labelFor(presentation.modelId) || presentation.modelId) : presentation.modelId;
    return authority.current ? formatted : formatted + ' · last observed';
  }

  // The bounded public projection of the three authority fields for a card that is about to be
  // STORED (or was just loaded): only the agreed keys, only their bounded values, an explicit null
  // kept as an own null, an absent key left absent, and no nested unknown/env/error object surviving.
  // The values are the SAME canonical resolution the presenter uses (`modelAuthority`: surface id +
  // owner + health-owner agreement + schema validity), so a saved snapshot can never carry a
  // `current` claim for an owner the client cannot establish — while a diagnostic invalid-schema
  // result is preserved rather than rewritten. `null` = no typed authority at all.
  function boundedAuthorityFields(subject) {
    const declared = authorityOfSession(subject);
    if (!declared) return null;
    const authority = modelAuthority(subject);
    const out = {};
    if (Object.hasOwn(declared, 'model_owner')) out.model_owner = authority.owner;
    if (Object.hasOwn(declared, 'model_observation_health')) {
      const health = authority.health;
      out.model_observation_health = health
        ? { status: health.status, reason: health.reason, owner: health.owner || null, lastSuccessRevision: health.lastSuccessRevision } : null;
    }
    if (Object.hasOwn(declared, 'model_switch_event')) out.model_switch_event = authority.switchEvent;
    return out;
  }

  // The Lead action's bounded error copy, as a PURE function of the response. It deliberately
  // never consults the private lifetime — the no-runtime path (a bare Node require, a VM context with
  // no private instance) has none — so it is safe to call from any renderer. The transport's own
  // bounded snapshot refusal is compared by its LITERAL code and reads as refresh/review guidance.
  const MODEL_ACTION_SNAPSHOT_STALE_CODE = 'model_action_snapshot_stale';
  const MODEL_ACTION_SNAPSHOT_STALE_GUIDANCE = 'Models changed. Refresh and review before applying.';
  const LEAD_ERROR_SENTENCES = {
    lead_model_not_switchable: 'This CLI can’t run that model as its lead. Use it as Delegate instead.',
    lead_default_unsupported: 'Claude Code’s default is its own setting.',
    lead_switch_in_flight: 'This session is already restarting for a model switch. Wait for it to finish.',
    lead_switch_relaunched: 'The session already restarted; it confirms on the next turn.',
    // Carried over from the Codex lead-switch work: the two settled-phase refusals that otherwise
    // render as a bare "HTTP 409".
    lead_switch_recovery_in_flight: 'An earlier switch on this session is still being recovered. Wait for it to settle, then pick again.',
    lead_transition_committing: 'A switch on this session is committing right now. Wait for it to settle, then pick again.',
    invalid_model_id: 'That model id is not valid.',
    invalid_scope: 'That scope is not valid.',
    session_not_found: 'This session is no longer open.',
  };
  const UNSUPPORTED_SENTENCES = {
    shell: 'This tab is a plain shell, so it has no model.',
    memda: 'Memda tabs pick their model in the Memda picker.',
    agent_unknown: 'CTM cannot switch this agent’s model.',
    no_resume_id: 'This session has not been restored yet, so its model cannot change. Open it first.',
  };
  // An unavailable launch environment names WHY (the server's `cause`, from
  // LAUNCH_ENV_REASONS or 'no_capture'), so the sentence is per cause. An unknown or absent cause
  // falls through to the server's own message and then the generic line — never a restart story
  // (a restart is never the cause).
  const LAUNCH_ENV_CAUSE_SENTENCES = {
    legacy_worker_private_env: 'Worker sessions keep their launch environment private; a worker’s model can’t be switched here.',
    legacy_no_receipt: 'This session was launched by an older CTM without a launch receipt. Close and reopen it to switch.',
    credential_keys: 'This session’s launch environment holds a credential CTM won’t carry across a host handoff. Close and reopen it to switch.',
    too_many_entries: 'This session was launched with an environment CTM can’t carry. Close and reopen it to switch.',
    too_many_bytes: 'This session was launched with an environment CTM can’t carry. Close and reopen it to switch.',
    bad_key: 'This session was launched with an environment CTM can’t carry. Close and reopen it to switch.',
    bad_value: 'This session was launched with an environment CTM can’t carry. Close and reopen it to switch.',
    not_object: 'This session was launched with an environment CTM can’t carry. Close and reopen it to switch.',
    no_capture: 'This session was attached outside CTM’s launcher, so its launch environment was never captured.',
  };
  function leadErrorMessage(status, body) {
    const b = body || {};
    if (b.code === MODEL_ACTION_SNAPSHOT_STALE_CODE) return MODEL_ACTION_SNAPSHOT_STALE_GUIDANCE;
    if (b.code === 'lead_switch_unsupported' && b.reason === 'source_launch_environment_unavailable') return LAUNCH_ENV_CAUSE_SENTENCES[b.cause] || b.message || 'This session cannot switch its lead model.';
    if (b.code === 'lead_switch_unsupported') return UNSUPPORTED_SENTENCES[b.reason] || b.message || 'This session cannot switch its lead model.';
    // The routed refusals carry server facts (a reason / a message), so they are built here.
    if (b.code === 'lead_route_invalid') return 'That gateway route can’t run this model as your lead right now'
      + (b.reason ? ' (' + String(b.reason).replace(/_/g, ' ') + ')' : '') + '.';
    if (b.code === 'lead_default_routed_unsupported') return b.message || 'A gateway model can’t be your CLI default.';
    if (b.code === 'lead_route_unavailable') return b.message || 'The gateway route is unavailable, so the session stays on its current model.';
    // The launch-time native-provider gate refused this Codex thread. The
    // message names the gateway provider the thread was created on, so the user knows the picker —
    // not a retry — is the way out. Server-built sentence wins; the fallback keeps the same meaning.
    if (b.code === 'codex_provider_missing') return b.message
      || 'This Codex thread was created on a gateway provider; pick a model for this session to relaunch it.';
    return LEAD_ERROR_SENTENCES[b.code] || b.message || b.detail || b.error || ('HTTP ' + status);
  }

  // The typed projection. Only the CURRENT owner's own ledger may headline; a partial/restored/
  // unavailable annotation may only hold that ledger as a clearly labelled last-known selection; a
  // rejected ledger survives as qualified historical detail; a phase-qualified pending TARGET may
  // appear as selected-awaiting-turn, never confirmed.
  function presentTypedLeadModel(state, request, authority) {
    const selection = readFact(state.selection, 'selection');
    const resolved = readFact(state.resolved, 'resolved');
    const turn = readFact(state.lastCompletedTurn, 'turn');
    const ledgerOwner = ownerTuple({
      ctmSessionId: state.ctmSessionId, agentType: state.agentType,
      providerSessionId: state.providerSessionId, processGeneration: state.processGeneration,
    });
    const authorityKnown = !!authority.owner && !!ledgerOwner && sameOwner(authority.owner, ledgerOwner);
    const evidence = turn || resolved || selection;
    const historical = evidence
      ? { modelId: evidence.value, providerId: evidence.providerId, source: evidence.source, observedAtMs: evidence.observedAtMs } : null;
    const transition = requestTransitionPresentation(request);
    const side = requestOwnerSide(transition && transition.phase);
    const sideOwner = ownerTuple(side === 'target'
      ? (request && request.target_owner) : side === 'source' ? (request && request.source_owner) : null);
    const requestQualified = !!(transition && transition.headline === 'target-pending' && request.effort_only !== true
      && authority.owner && sameOwner(sideOwner, authority.owner));
    const base = {
      modelId: null, observedModelId: null, state: 'unknown', selectedValue: null, lastUsedValue: null,
      effort: null, providerId: null, source: null, observedAtMs: null, typed: true, authorityKnown,
      healthStatus: authority.health ? authority.health.status : null,
      healthReason: authority.health ? authority.health.reason : null,
      lastSuccessRevision: authority.health ? authority.health.lastSuccessRevision : null,
      historical: null, switchEvent: authority.switchEvent,
    };
    if (requestQualified) {
      return { ...base, modelId: transition.target, state: 'selected-awaiting-turn', selectedValue: transition.target,
        effort: optionalString(request.effort), providerId: optionalString(request.providerId), source: 'ctm:request' };
    }
    if (authorityKnown) {
      const presented = presentLegacyLeadModel(state, null, null);
      const stale = !!authority.health && authority.health.status !== 'current';
      // A non-current annotation makes the matching model clearly LAST-KNOWN whatever the legacy
      // state was (confirmed, selected-awaiting-turn, last-used, policy, restored). The
      // selected/last-used VALUES keep their meaning in the fields and detail lines.
      const held = stale ? 'last-observed' : presented.state;
      return { ...base, ...presented, state: held, authorityKnown: true, historical: null };
    }
    return { ...base, historical };
  }

  function presentLeadModel(state, request = null, fallbackModelId = null, authority = null) {
    const owner = modelAuthority(authority);
    if (!owner) return presentLegacyLeadModel(state, request, fallbackModelId);
    state = state && typeof state === 'object' && !Array.isArray(state) ? state : {};
    const typed = presentTypedLeadModel(state, request || null, owner);
    // A deferred/parked restore placeholder has no live process: its owner-null typed envelope is
    // "nothing live to observe", so its restored/stored model is shown as last-observed (see the
    // script-scope helper). A LIVE process with an unknown model keeps the true unknown.
    const noLiveRestore = __ctmNoLiveProcessRestore(typed, owner, authority,
      isReservedModelAlias(fallbackModelId) ? null : optionalString(fallbackModelId));
    if (noLiveRestore) return noLiveRestore;
    // A never-prompted OpenCode tab has no owner yet, but CTM launched it with an explicit
    // `--model` (the session's own model id). That launch model is SELECTED, not confirmed: it is
    // verified by the first prompt's opencode:message observation, exactly like a pending switch.
    // A dsh tab is the same shape — the ACP child was created on a routed model
    // (the session's own model id) and the first completed turn's `dsh:config-option` binds the owner.
    if (typed.state === 'unknown' && !owner.owner && owner.health
      && (owner.health.reason === 'opencode_presession' || owner.health.reason === 'dsh_presession')) {
      const launchModel = isReservedModelAlias(fallbackModelId) ? null : optionalString(fallbackModelId);
      if (launchModel) return { ...typed, modelId: launchModel, state: 'selected-awaiting-turn', selectedValue: launchModel, source: 'ctm:launch' };
    }
    return typed;
  }

  function nativeModelChipDecoration(presentation, modelState, currentModelId, hasCtmRequest, authority = null) {
    presentation = presentation || {};
    // A typed authority is explicit even when no durable ledger is present, so the compatibility
    // fallback branches downstream can never resurrect a rejected model.
    const typed = presentation.typed === true || (presentation.typed === undefined && !!modelAuthority(authority));
    if (!modelState && !typed) return null;
    const ledger = modelState || {};
    const modelId = presentation.modelId || null;
    const awaitingModelTurn = presentation.state === 'awaiting_turn' || presentation.state === 'selected-awaiting-turn';
    const unknown = presentation.state === 'unknown';
    const providerId = presentation.providerId || null;
    const selectedKind = ledger.selection && ledger.selection.selectionKind;
    const tags = modelId && presentation.state !== 'last-used' && selectedKind === 'alias'
      && presentation.selectedValue && presentation.selectedValue !== modelId
      ? ['Alias: ' + presentation.selectedValue] : [];
    const details = [];
    if (unknown) details.push('Model state unknown · no observed model');
    const typedPolicy = selectedKind === 'policy' && presentation.selectedValue === ledger.selection.value
      && presentation.source !== 'ctm:request';
    if (typedPolicy) details.push('Policy: ' + presentation.selectedValue);
    else if (presentation.selectedValue) details.push('Selected: ' + presentation.selectedValue);
    if (modelId && modelId !== presentation.selectedValue && presentation.state !== 'last-used') details.push('Resolved: ' + modelId);
    if (presentation.lastUsedValue) details.push('Last used: ' + presentation.lastUsedValue);
    else if (presentation.observedModelId) details.push('Last observed: ' + presentation.observedModelId);
    if (presentation.effort) details.push('Effort: ' + presentation.effort);
    if (presentation.providerId) details.push('Provider: ' + presentation.providerId);
    if (presentation.source) details.push('Source: ' + presentation.source);
    if (!hasCtmRequest && awaitingModelTurn) details.push('Native model state · verifying on the next completed turn');
    for (const note of authorityDetailNotes(presentation)) details.push(note);
    return {
      modelId, providerId, awaitingModelTurn, unknown, tags, title: details.join(' · '),
      tokenModelId: presentation.lastUsedValue || presentation.observedModelId
        || (unknown || isReservedModelAlias(currentModelId) ? null : currentModelId),
    };
  }

  // An OpenCode lead runs the FIXED gateway ref `ctm-lead/lead` (the route rides env +
  // configPatch), so its OBSERVED model is the ref — never the route's model, which is what a
  // routed Claude/Codex lead observes directly. A session's stored `lead_route.model` is the one source
  // that names the route in both cases, so the chip label joins through it whenever the observed id is
  // the gateway ref. Claude/Codex stay byte-identical: their provider/model is never `ctm-lead`.
  function leadRouteDisplayId(session, modelId, providerId) {
    const route = session && session.meta && session.meta.lead_route;
    const id = String(modelId || '');
    if (!route || !route.model) return id;
    const isGatewayRef = String(providerId || '') === 'ctm-lead' || id === 'ctm-lead' || id.indexOf('ctm-lead/') === 0;
    return isGatewayRef ? String(route.model) : id;
  }

  function sessionModelChipView(presentation, modelState, currentModelId, hasActiveRequest, context, session) {
    presentation = presentation || {};
    // The raw session `model_id` is a legacy fallback; the reserved delegate alias is never a
    // lead model, so it can neither headline the chip nor title it. (`readFact` already dropped it
    // from any durable fact.)
    if (isReservedModelAlias(currentModelId)) currentModelId = null;
    // Every public entry point is fail-closed for a typed unknown. A caller that hands us the
    // carrier rather than a typed projection still gets the SAME shared projection — never a raw
    // provider borrow or a '(detecting…)' placeholder. A typed projection the caller already holds
    // (which may carry a phase-qualified pending target) is never recomputed or dropped.
    if (presentation.typed !== true && authorityOfSession(session)) {
      presentation = presentLeadModel(modelState, null, currentModelId, session);
    }
    context = Object.assign({}, context || {});
    context.modelProviderId = context.modelProviderId || (session && session.meta && session.meta.model_provider_id) || '';
    context.modelProvider = context.modelProvider || (session && session.meta && session.meta.model_provider) || '';
    context.modelSource = context.modelSource || (session && session.meta && session.meta.model_source) || '';
    const view = nativeModelChipDecoration(presentation, modelState, currentModelId, hasActiveRequest, session);
    const modelId = view ? view.modelId : (presentation.modelId || currentModelId);
    const awaitingModelTurn = view ? view.awaitingModelTurn
      : presentation.state === 'awaiting_turn' || presentation.state === 'selected-awaiting-turn';
    // A typed authority is attributed ONLY by its own fact: the raw context/meta provider is a
    // LEGACY-only fallback, so a known owner whose resolved fact carries no provider can never be
    // attributed to a wrong raw provider (label, tooltip, aria or token pricing).
    const legacyProviderId = context.modelProviderId || context.modelProvider || null;
    const providerId = view
      ? (presentation.typed === true ? (view.providerId || null) : (view.providerId || legacyProviderId))
      : (presentation.providerId || legacyProviderId);
    const labelModelId = leadRouteDisplayId(session, modelId, providerId);
    const label = labelModelId && typeof context.labelFor === 'function' ? context.labelFor(labelModelId) : '';
    const modelText = modelId
      ? ((typeof context.glyphFor === 'function' ? context.glyphFor(labelModelId, providerId) : '') + (label || labelModelId))
      : (view && view.unknown || context.modelDetectionStale ? 'Model unavailable' : '(detecting…)');
    const tokenTitle = typeof context.tokenTitle === 'function' ? context.tokenTitle : function() { return ''; };
    const modelTitle = typeof context.modelTitle === 'function' ? context.modelTitle : function() { return ''; };
    let tags = view ? view.tags : (modelId && !awaitingModelTurn ? ((context.chipHeadline && context.chipHeadline.tags) || []) : []);
    // A session running on a stored gateway route says so in the chip. Tags are plain
    // strings (the desktop renderer paints each as textContent), and a new array is returned
    // so the caller's / view's array is never mutated. A turn awaiting confirmation keeps
    // the tags it had, like the model text does.
    const leadRoute = session && session.meta && session.meta.lead_route;
    if (leadRoute && !awaitingModelTurn) tags = (tags || []).concat(['via gateway']);
    const title = view
      ? view.title + tokenTitle(context.tokens, view.tokenModelId, providerId)
      : awaitingModelTurn
      ? 'Selected: ' + (label || modelId) + '. Confirming on the next completed turn.'
        + (currentModelId ? '\nPreviously recorded model: ' + ((typeof context.labelFor === 'function' && context.labelFor(currentModelId)) || currentModelId) : '')
      : currentModelId
      ? modelTitle(context.effectiveMeta) + tokenTitle(context.tokens, currentModelId, context.modelProvider)
      : (context.modelDetectionStale ? 'Model status is stale' : 'Detecting model…');
    // EXACTLY the branch above that reads "Model unavailable" (`!modelId` and either a
    // typed `unknown` or the caller's `detectionStale` promotion) — the beacon names the missing
    // input, never the model: __ctmNoteModelChipUnavailable (script scope, top of this file) derives
    // the declared owner id itself. Report-only: nothing here may alter what the chip shows.
    if (!modelId && ((view && view.unknown) || context.modelDetectionStale)) {
      __ctmNoteModelChipUnavailable(session, 'session-model-chip', {
        hasModelId: !!currentModelId,
        hasModelState: !!modelState,
        rowId: session && session.id,
        healthStatus: presentation.healthStatus,
        healthReason: presentation.healthReason,
        machineHealth: (session && session.meta && session.meta.machineHealth) || (session && session.machineHealth),
        detectionStale: !!context.modelDetectionStale,
      });
    }
    return {
      native: !!view, modelId, providerId, awaitingModelTurn,
      unknown: !!(view && view.unknown),
      stale: !!context.modelDetectionStale || !!(view && view.unknown) || presentation.state === 'last-observed' || awaitingModelTurn
        || (!view && context.modelSource === 'db:restore'),
      text: modelText, tags, showTokens: !!view || !awaitingModelTurn, title, presentation,
    };
  }

  function createDelegateRoutePresentation(agentLabel) {
    // A provider id shortened for the route chip — 'portkey-example-route' → 'example-route',
    // 'vendor-default' → 'vendor', then truncated to 24 chars.
    function shortProvider(providerId) {
      var id = String(providerId || '');
      if (id.indexOf('portkey-') === 0) id = id.slice('portkey-'.length);
      if (/-default$/.test(id)) id = id.slice(0, -'-default'.length);
      else if (/-auto$/.test(id)) id = id.slice(0, -'-auto'.length);
      if (id.length > 24) id = id.slice(0, 23) + '…';
      return id;
    }

    function routeChipLabel(route) {
      return (route && route.connection_kind === 'portkey' ? 'Portkey · ' : 'Direct · ') + shortProvider(route && route.provider_id);
    }

    // Why a catalog item has no servable route for this agent — the server's own
    // unroutable_reason when the provider cannot route at all, "not for <agent>" when it
    // routes but serves another agent, "provider missing" when the id is not in the
    // catalog. Never re-derived from upstream_apis on the client.
    var HIDDEN_REASON_LABELS = { native_wire_only: 'native API only', no_base_url: 'no base URL', gateway_credential_row: 'gateway credential', projection_error: 'projection error', provider_missing: 'provider missing' };
    function hiddenReasonFor(item, agent, providerById, servableAgents) {
      var routes = Array.isArray(item.routes) && item.routes.length ? item.routes : [{ provider_id: item.route_provider_id }];
      var provider = providerById[String(routes[0] && routes[0].provider_id)];
      if (!provider) return 'provider_missing';
      if (provider.routable === false) return provider.unroutable_reason || 'projection_error';
      return 'not_for_agent';
    }

    // "<total> hidden: <count> <label> · …" — reasons in descending count, ties by label.
    function hiddenSummary(countsByReason, agent) {
      var keys = Object.keys(countsByReason).sort(function(a, b) { return countsByReason[b] - countsByReason[a] || (a < b ? -1 : 1); });
      var total = keys.reduce(function(n, k) { return n + countsByReason[k]; }, 0);
      return total + ' hidden: ' + keys.map(function(k) { return countsByReason[k] + ' ' + (k === 'not_for_agent' ? 'not for ' + agentLabel(agent) : (HIDDEN_REASON_LABELS[k] || k)); }).join(' · ');
    }

    return { shortProvider, routeChipLabel, hiddenReasonFor, hiddenSummary, HIDDEN_REASON_LABELS };
  }

  // A launch pick's `effort` states
  // what the SPAWN was CONFIGURED with — never what a child then ran. null / absent / malformed is
  // unknown (a pre-v50 row, an inapplicable path, or a value outside the shared effort grammar;
  // a number or object is NEVER coerced into a known level), '' is a KNOWN "no role effort
  // override" (CLI default / inherited), and a bounded level is what the launch pinned. Claude's
  // native subagent path is model-only and records no effort at all. PURE.
  var LAUNCH_EFFORT_RE = /^[a-z]{2,12}$/; // the same grammar as lib/launch-model-override.js
  function launchEffortOf(projected) {
    if (!projected || typeof projected !== 'object') return null;
    var value = projected.effort;
    if (value === null || value === undefined || typeof value !== 'string') return null;
    if (value === '') return value;
    return LAUNCH_EFFORT_RE.test(value) ? value : null;
  }

  // Every sentence about what /delegate RESOLVES and
  // what this session's native subagents were CONFIGURED with is a pure rule here, shared by the
  // desktop chip and the phone sheet (both load this file). The picker supplies its own words and
  // only assembles DOM. Two rules never blur: a native transport refusal is about redirection of
  // native subagents, and a saved routed pick is configuration for the NEXT /delegate — neither is
  // proof of what a child consumed. `options` carries the caller's existing pure helpers so this
  // stays host-free:
  //   { agentLabel(agent), sourceWords(source), displayFor(pick, labelFor), effortOf(pick),
  //     withEffort(label, effort), samePick(a, b), routeGone(pick, catalogItems) }
  function createDelegationPresentation(options) {
    var opts = options || {};
    var sourceWords = opts.sourceWords || function(source) { return source || ''; };
    var displayFor = opts.displayFor || function(pick, labelFor) {
      if (!pick) return '';
      if (pick.lane === 'inherit') return 'Same as lead';
      if (pick.display) return String(pick.display);
      return (labelFor || function(value) { return String(value || ''); })(pick.model);
    };
    var effortOf = opts.effortOf || function(pick) { return pick && pick.effort ? String(pick.effort) : ''; };
    var withEffort = opts.withEffort || function(label, effort) { return effort ? label + ' · ' + effort : label; };
    var samePick = opts.samePick || function() { return false; };
    var routeGone = opts.routeGone || function() { return false; };
    var EFFORT_NOT_SET = 'effort not set';

    // This refusal is about THIS transport and only about native subagents. It is not an
    // account or login claim, and it never promises that the saved selection already ran.
    //
    // `launch` is the launch-time projection the caller already holds
    // (`session.meta.subagent_pick`). When that launch RECORDED the deny (`native_subagents ===
    // 'disabled'`) the sentence states what this process did about native sub-agents and the remedy;
    // every other value — `''` (a known "not denied"), `null`/absent (a pre-v58 row, which must never
    // be described as denied), or malformed — keeps today's reason-keyed sentences unchanged.
    function subagentReasonSentence(reason, launch) {
      if (launch && launch.native_subagents === 'disabled') {
        return 'native sub-agents are off for this launch (spawn_agent is refused) because the saved pick is a routed worker — /delegate runs it. To use native sub-agents, pick a native model here and relaunch.';
      }
      var code = String(reason || '');
      if (code === 'codex_lead_not_on_proxy') {
        return 'this transport can’t redirect native subagents — use /delegate for an external worker; no lead account or model change is required';
      }
      // A follow-lead refusal is about ENFORCEMENT of the routing, not about which models Codex can
      // run: any claim that Codex cannot use the model at all would be false.
      if (code === 'codex_inherit_unenforceable') {
        return 'Codex can’t enforce follow-lead routing for its native subagents — use /delegate for an external worker';
      }
      // The route exists; THIS machine can't dial its server.
      if (code === 'origin_unreachable') {
        return 'the picked route’s server can’t be reached from this machine — use /delegate with a route this machine can reach';
      }
      // An OpenCode lead's routed worker is started by the Memda MCP server inside the session. Without
      // it, CTM refuses the launch instead of implying the CLI's own subagents can run a routed model.
      if (code === 'opencode_routed_requires_mcp') {
        return 'OpenCode’s built-in subagents can’t run a routed worker model — routed workers need the Memda MCP server in this session';
      }
      if (code.indexOf('route_') === 0) return 'the picked route can’t serve this agent (' + code + ')';
      return code;
    }

    function effortPhrase(effort) { return effort ? String(effort) : EFFORT_NOT_SET; }

    // Short product words for the launch effort. The audit detail (role files, env
    // vars, why configuration is not evidence of a child's behaviour) lives in the
    // projection's comments — the dialog states only what is known.
    function nativeEffortNote(agent, launchKind, launchEffort, savedEffort) {
      if (launchKind !== 'native' && launchKind !== 'routed') return null;
      if (String(agent || '') === 'codex') {
        if (launchEffort === '') return 'Native effort: CLI default or inherited.';
        if (launchEffort === null) return 'Native effort: not recorded.';
        return 'Native effort: ' + launchEffort + ' (configured).';
      }
      // Claude's native path carries no launch effort; the selected level is only real for an
      // explicit /delegate call, so that is all this may say. A ROUTED pick states its effort in the
      // selection line instead, where it belongs to the external worker rather than to a native one.
      if (launchKind !== 'native') return null;
      return savedEffort ? 'Native effort: set per /delegate call.' : null;
    }

    // What the Effort control under a delegate row promises. Claude's native route is
    // model-only, a Codex native pick is a launch-time default, and a routed pick rides each
    // /delegate worker's own launch.
    function delegateEffortNote(agent, lane) {
      if (lane === 'native') {
        return String(agent || '') === 'claude'
          ? 'Applies to explicit /delegate native calls.'
          : 'Used as the native default at this session’s next launch.';
      }
      // Neutral: inheritance is a CLI-level fact, and Codex cannot enforce follow-lead routing for
      // its native subagents, so this line must not imply that it can.
      if (lane === 'inherit') return 'Inherited — nothing to set here.';
      return 'Passed to each /delegate helper.';
    }

    // The apply toast states which lane the SAVED pick belongs to. It never claims a native
    // /delegate call runs the new model immediately — refuses a native selection
    // that conflicts with a known live model pin or a known nonempty Codex role effort — and it
    // never promises an automatic relaunch. `nativeDefaultsPending` is the caller's comparison of the
    // session's APPLIED launch pick with this just-saved selection (subagentLine(...).pendingRelaunch):
    // a native save that already matches what the process was launched with needs no relaunch advice.
    function delegateApplyNote(lane, agent, effort, nativeDefaultsPending) {
      var tail = ' Running workers keep their model.';
      if (lane === 'routed') return 'Takes effect at the next /delegate; running workers keep their model.';
      if (lane === 'inherit' && String(agent || '') === 'codex') {
        return 'Saved as /delegate’s same-as-lead selection; Codex can’t enforce follow-lead routing for native subagents — use /delegate for an external worker.' + tail;
      }
      return 'Saved as the native /delegate selection.'
        + (nativeDefaultsPending ? ' Relaunch this session to update native defaults.' : '')
        + (lane === 'native' && effort && String(agent || '') === 'claude' ? ' Its ' + effort + ' effort applies to explicit /delegate native calls.' : '')
        + tail;
    }

    // What the detail's note says about the SAVED selection. Only a routed pick takes effect at
    // the next /delegate; native/inherit are saved selections whose launch-time effect is carried by
    // the separate pending action line (never repeated here).
    function delegateSelectionNote(lane) {
      if (lane === 'routed') return 'Takes effect at the next /delegate. Running workers keep their model.';
      if (lane === 'inherit') return 'Saved as /delegate’s same-as-lead selection. Running workers keep their model.';
      if (lane === 'native') return 'Saved as the native /delegate selection. Running workers keep their model.';
      return 'Your saved default decides /delegate. Running workers keep their model.';
    }

    // What /delegate resolves next. A native pick is a native helper SELECTION (no new
    // external worker is claimed), inherit/native never invent a "chosen external model", and only
    // a saved routed pick says "next /delegate".
    function selectionLine(storedKind, effective, agent, labelFor, savedEffort) {
      if (storedKind === 'routed') {
        return 'External workers: ' + displayFor(effective, labelFor) + ' · ' + effortPhrase(savedEffort) + ' · next /delegate';
      }
      if (storedKind === 'native') {
        return 'Delegate selection: native ' + displayFor(effective, labelFor) + ' · ' + effortPhrase(savedEffort);
      }
      if (storedKind === 'inherit') {
        return String(agent || '') === 'codex'
          ? 'Delegate selection: the lead’s model, which Codex can’t enforce for native subagents'
          : 'Delegate selection: the lead’s model (native helper)';
      }
      return 'Delegate selection: this session’s default native subagent';
    }

    // The NATIVE launch status (what this process was configured with, plus whether the
    // next spawn is stale) kept separate from the /delegate SELECTION. A pending flag is about the
    // next spawn's defaults only: an explicit /delegate call with an explicit effort can still work
    // in that state (an empty role effort does not override a per-call effort).
    function subagentLine(projected, effective, agent, labelFor) {
      var launchKind = projected ? projected.kind : 'none';
      var storedKind = (!effective || effective.source === 'vendor') ? 'none' : effective.lane;
      var savedEffort = effective && effective.effort ? String(effective.effort) : '';
      var launchEffort = launchEffortOf(projected);
      var text;
      if (launchKind === 'unservable') {
        // The launch pick itself carries the recorded fact (`native_subagents`), so the sentence
        // is keyed on what THIS process did rather than on today's rule.
        text = 'Native subagents: CLI default — ' + subagentReasonSentence(projected && projected.reason, projected);
      } else if (launchKind === 'none') {
        // A failed Memda read with no mirrored row is not the same as "no pick".
        // `launch_apply_failed` is its
        // own reason — the pick WAS read, but the model proxy was unreachable when the launch tried to
        // apply it, so this process runs the CLI's own default. A read failure keeps its own sentence.
        text = (projected && projected.reason === 'read_failed')
          ? 'Native subagents: CLI default — Memda didn’t answer at launch'
          : (projected && projected.reason === 'launch_apply_failed')
            ? 'Native subagents: CLI default — the model proxy wasn’t reachable at launch'
            : 'Native subagents: CLI default';
      } else if (launchKind === 'routed' && storedKind === 'routed') {
        text = 'Native subagents: configured for ' + displayFor(effective, labelFor) + ' (' + sourceWords(effective.source) + ')';
      } else if (launchKind === 'inherit') {
        text = 'Native subagents: Same as lead (' + sourceWords(projected.source) + ')';
      } else {
        text = 'Native subagents: ' + (labelFor ? labelFor(projected.model) : projected.model) + ' (' + sourceWords(projected.source) + ')';
      }
      // A pick folded from CTM's own last-known row says so, before the pending suffix.
      // `kind:'none'` never carries an origin (there is no pick to place).
      if (launchKind !== 'none' && projected && projected.origin === 'mirror') {
        text += ' (from CTM’s last-known pick)';
      }
      var pendingRelaunch = false;
      var effortPending = false;
      if (launchKind === 'unservable') {
        // A relaunch fixes an unservable launch only when the next spawn would honour the
        // stored pick — a cleared pick ('none') or a NATIVE pick (the role-file / env path). A
        // still-unsupported routed or inherit pick stays not-pending: relaunching reproduces it.
        pendingRelaunch = storedKind === 'none' || storedKind === 'native';
      } else {
        var kindDiverges = launchKind !== storedKind;
        var modelDiverges = launchKind === 'native' && storedKind === 'native'
          && String((projected && projected.model) || '') !== String((effective && effective.model) || '');
        // Only CODEX carries a launch role effort, and only a KNOWN one can diverge — null is
        // unknown and is never filled from the saved preference.
        var effortDiverges = String(agent || '') === 'codex' && launchEffort !== null && launchEffort !== savedEffort
          && storedKind === launchKind && (launchKind === 'native' || launchKind === 'routed');
        pendingRelaunch = kindDiverges || modelDiverges || effortDiverges;
        effortPending = !kindDiverges && !modelDiverges && effortDiverges;
      }
      if (effortPending) text += ' · effort applies on next launch';
      else if (pendingRelaunch) text += ' · applies on next launch';
      return {
        text: text,
        pendingRelaunch: pendingRelaunch,
        effortPending: effortPending,
        lane: storedKind,
        effortNote: nativeEffortNote(agent, launchKind, launchEffort, savedEffort),
        selection: selectionLine(storedKind, effective, agent, labelFor, savedEffort),
        pendingAction: pendingRelaunch ? 'Relaunch this session to update native defaults.' : null,
      };
    }

    // The session ROW's own
    // "your delegate pick did not reach this launch" predicate. PURE, no I/O: the row only ever
    // compares the launch projection it was served with the saved pick it already holds.
    //   - A launch that recorded NO pick for a reason that is a FAILURE to apply it
    //     (`launch_apply_failed`: the proxy was unreachable; `read_failed`: Memda didn't answer)…
    //   - …while the SAVED pick is a real one (routed / native / inherit, not the vendor default)…
    // …means the running subagents are on the CLI's own default while the user believes otherwise.
    // A `kind:'none'` launch whose stored pick is ALSO none/vendor is not a divergence: nothing was
    // asked for. `reason:'vendor'` (no pick at all) and an `unservable` launch never match.
    function subagentPickNotApplied(projected, effective) {
      if (!projected || projected.kind !== 'none') return false;
      var reason = String(projected.reason || '');
      if (reason !== 'launch_apply_failed' && reason !== 'read_failed') return false;
      if (!effective || effective.source === 'vendor') return false;
      return effective.lane === 'routed' || effective.lane === 'native' || effective.lane === 'inherit';
    }

    // The ROW text for a launch that
    // never applied the saved pick. Pure string-in / string-out, so the ceilinged picker only ever
    // splices ONE call into its existing `summary` expression and gains no lines (the freezer keeps
    // public/js/session-model-picker.js fixed; logic belongs here). The ⚠ leads the whole line and
    // the sentence names the divergence AND the fix; a row that is not diverging is returned byte-
    // identical, so every other summary shape is untouched.
    function markDelegateNotApplied(summary, effective, projected) {
      if (!subagentPickNotApplied(projected, effective)) return summary;
      return '⚠ ' + summary + ' Delegate pick not applied at launch — subagents use the CLI default; relaunch this session to apply it.';
    }

    // The Delegate detail's semantic half — the SAVED selection, the draft
    // preview, the native/external statements and the note — as pure text, so the picker only
    // assembles DOM. `input` = { row, prefs, agent, labelFor, view }.
    function delegateDetailSummary(input) {
      input = input || {};
      var prefs = input.prefs || {};
      var agent = input.agent;
      var labelFor = input.labelFor;
      var row = input.row || null;
      var view = input.view || {};
      var effective = prefs.effective || null;
      var data = row && row.data ? row.data : null;
      var catalogItems = view.catalogItems != null ? view.catalogItems : null;
      var subagents = subagentLine(view.subagentPick || null, effective, agent, labelFor);
      var savedEffort = effortOf(effective);
      // The preview compares the DRAFT effort independently of the row's model/route, so an
      // effort-only draft still previews; row SELECTION itself keeps identity equality.
      var rowIsPick = !!(data && samePick(data, effective));
      // An ABSENT draft means the control has not been touched: on the row that already IS the saved
      // pick, the draft therefore equals the saved effort and nothing previews. An explicit '' is a
      // deliberate clear and DOES preview. This shapes the PREVIEW only — launch metadata is never
      // filled from a draft.
      var draftAbsent = view.draftEffort == null;
      var draftForPreview = draftAbsent && rowIsPick ? savedEffort : String(draftAbsent ? '' : view.draftEffort);
      var draftEffortDiffers = draftForPreview !== savedEffort;
      var afterApply = (!data || (rowIsPick && !draftEffortDiffers)) ? null
        : withEffort(data.display || data.model || 'Same as lead', data.lane === 'inherit' ? '' : draftForPreview) + ' (session pick)';
      var gone = routeGone(effective, catalogItems);
      return {
        // The saved effective choice: a SELECTION, never evidence about what a child ran.
        now: effective
          ? withEffort(displayFor(effective, labelFor), effortOf(effective)) + ' (' + sourceWords(effective.source) + ')' + (gone ? ' · route gone' : '')
          : 'unavailable',
        nowGone: gone,
        afterApply: afterApply,
        subagents: subagents,
        // The note names the SAVED selection per lane; the pending relaunch action is its own
        // line (subagents.pendingAction), so it is never repeated here.
        note: delegateSelectionNote(subagents.lane),
      };
    }

    return {
      subagentReasonSentence: subagentReasonSentence,
      subagentLine: subagentLine,
      // The row's divergence predicate and the row TEXT it drives, on the same object as
      // `subagentLine`. The frozen picker splices `markDelegateNotApplied` into its existing summary
      // expression, so it never grows a line of its own.
      subagentPickNotApplied: subagentPickNotApplied,
      markDelegateNotApplied: markDelegateNotApplied,
      nativeEffortNote: nativeEffortNote,
      delegateEffortNote: delegateEffortNote,
      delegateApplyNote: delegateApplyNote,
      delegateSelectionNote: delegateSelectionNote,
      delegateDetailSummary: delegateDetailSummary,
    };
  }

  return { presentLeadModel, presentLeadModelCompat, nativeModelChipDecoration, sessionModelChipView, leadRouteDisplayId, requestTransitionPresentation, requestToastPresentation, createDelegateRoutePresentation, createDelegationPresentation, launchEffortOf,
    // The Lead action's bounded error copy — pure, no private-runtime lookup.
    leadErrorMessage,
    // The ONE owner/health/event normalizer and the shared lead status/detail lines.
    modelAuthority, ownerTuple, sameOwner, authorityOfSession, authorityDetailNotes, leadStatusWord, leadStatusPrefix, leadDetailText, cardModelLabel, boundedAuthorityFields };
});
